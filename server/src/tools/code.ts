import { registerTool } from './registry.js';
import { logger } from '../lib/logger.js';

const MEMORY_LIMIT = 64 * 1024 * 1024; // 64MB
const TIME_LIMIT_MS = 10_000;

/**
 * Server-side JS execution via quickjs-emscripten (no network, time and
 * memory limited). QuickJS has no fetch / no Node API, matching the
 * sandbox semantics for code_run.
 */
registerTool({
  name: 'code_run',
  description:
    'Execute JavaScript server-side in a sandboxed QuickJS runtime (no network, 64MB memory, 10s). Use for calculations, data transformation, and generating figures/JSON. For full Node/Python needs, request an environment.',
  schema: {
    type: 'object',
    properties: {
      language: { type: 'string', enum: ['javascript'], description: 'only javascript runs server-side' },
      code: { type: 'string' },
    },
    required: ['code'],
  },
  permission: 'safe',
  async run(input) {
    const code = String(input.code);
    const language = String(input.language ?? 'javascript');
    if (language !== 'javascript') {
      return { ok: false, content: `Server-side code_run supports only javascript. language=${language}. Python runs in-browser via Pyodide.`, isError: true };
    }
    let runtime: any;
    let ctx: any;
    try {
      // Loaded lazily: the WASM build is large and some runtimes (Cloudflare
      // Workers) forbid compiling WASM at runtime — the tool then reports that
      // instead of breaking the whole worker at startup.
      const { getQuickJS } = await import('quickjs-emscripten');
      const QuickJS = await getQuickJS();
      runtime = QuickJS.newRuntime();
      runtime.setMemoryLimit(MEMORY_LIMIT);
      runtime.setMaxStackSize(1024 * 1024);
      const startTs = Date.now();
      runtime.setInterruptHandler(() => Date.now() - startTs > TIME_LIMIT_MS);
      ctx = runtime.newContext();

      // Console + result capture lives entirely inside the sandbox so we only
      // hold one external LiftedValue handle (__result / __logs) that we dispose
      // before freeing the runtime. This avoids the QuickJS "Assertion failed:
      // list_empty(gc_obj_list) at JS_FreeRuntime" crash that occurred when
      // external console/log objects leaked across dispose().
      //
      // The user code is executed exactly once (single eval). We capture both
      // console output and the value of the last expression in one pass.
      const source = [
        'var __logs = [];',
        'globalThis.console = {',
        '  log: function(){ __logs.push(Array.prototype.map.call(arguments, function(a){ return typeof a === "string" ? a : JSON.stringify(a); }).join(" ")); },',
        '  error: function(){ __logs.push(Array.prototype.map.call(arguments, function(a){ return typeof a === "string" ? a : JSON.stringify(a); }).join(" ")); }',
        '};',
        'try { globalThis.__result = eval(' + JSON.stringify(code) + '); }',
        'catch(__e) { globalThis.__result = {__error: String(__e && __e.message ? __e.message : __e)}; }',
      ].join('\n');

      const result = ctx.evalCode(source, 'code_run.js');
      if (result.error) {
        const errHandle = result.error;
        // Extract a readable message from a JS Error object if possible.
        let msg: string;
        const msgHandle = ctx.getProp(errHandle, 'message');
        try {
          const m = ctx.dump(msgHandle);
          msg = typeof m === 'string' && m ? m : '';
        } finally {
          msgHandle.dispose();
        }
        if (!msg) msg = ctx.dump(errHandle);
        errHandle.dispose();
        return { ok: false, content: `QuickJS error: ${msg}`, isError: true };
      }
      result.value.dispose();

      const resHandle = ctx.getProp(ctx.global, '__result');
      const dumped = ctx.dump(resHandle);
      resHandle.dispose();

      const logsHandle = ctx.getProp(ctx.global, '__logs');
      const logsDumped = ctx.dump(logsHandle);
      logsHandle.dispose();

      const output = Array.isArray(logsDumped) ? logsDumped.join('\n') : '';
      const resultText: string = typeof dumped === 'object' && dumped !== null && '__error' in dumped
        ? `Error: ${dumped.__error}`
        : `Result: ${typeof dumped === 'string' ? dumped : JSON.stringify(dumped)}`;
      return { ok: true, content: output ? `${output}\n${resultText}` : resultText, data: { result: dumped } };
    } catch (e) {
      logger.warn({ err: e }, 'code_run failed');
      return { ok: false, content: `code_run error: ${(e as Error).message}`, isError: true };
    } finally {
      // Context before runtime; both exactly once.
      try { if (ctx?.alive) ctx.dispose(); } catch { /* ignore */ }
      try { if (runtime?.alive) runtime.dispose(); } catch { /* ignore */ }
    }
  },
});
