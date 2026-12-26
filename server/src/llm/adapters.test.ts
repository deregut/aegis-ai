import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { LlmMessage } from './types.js';

// No database in unit tests: the vault never has a fallback key here.
vi.mock('../vault/vault.js', () => ({ resolveSecretForHost: vi.fn(async () => null) }));

/**
 * Cross-platform streaming adapter tests. Each adapter is driven with a mocked
 * `fetch` that returns a synthetic SSE body, and we assert both the request
 * shape (URL / headers / payload) and that the event stream is parsed into the
 * shared LlmEvent vocabulary (delta / reasoning / tool_call / usage / done).
 */

const encoder = new TextEncoder();

function sseResponse(lines: unknown[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const l of lines) {
        controller.enqueue(encoder.encode(`data: ${typeof l === 'string' ? l : JSON.stringify(l)}\n\n`));
      }
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

async function collect(iter: AsyncIterable<any>): Promise<any[]> {
  const out: any[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  // @ts-expect-error we replace global fetch for the test
  globalThis.fetch = fetchMock;
});

afterEach(() => {
  // @ts-expect-error restore
  delete globalThis.fetch;
  vi.restoreAllMocks();
});

describe('openaiAdapter', () => {
  it('streams chat completions: reasoning, delta, tool_call, usage, done', async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        { choices: [{ delta: { reasoning_content: 'Let me think about ' } }] },
        { choices: [{ delta: { content: 'Hi there' } }] },
        { choices: [{ delta: { tool_calls: [{ id: 't1', function: { name: 'web_fetch', arguments: '{"url":"https://a.com"}' } }] } }] },
        { usage: { prompt_tokens: 10, completion_tokens: 5 } },
      ]),
    );

    const { openaiAdapter } = await import('./openai.js');
    const msgs: LlmMessage[] = [{ role: 'user', content: 'hi' }];
    const events = await collect(openaiAdapter.stream(msgs, { model: 'gpt-5.1', apiKey: 'k' }));

    expect(events.some((e) => e.type === 'reasoning' && e.text.includes('think'))).toBe(true);
    expect(events.some((e) => e.type === 'delta' && e.text === 'Hi there')).toBe(true);
    expect(events.some((e) => e.type === 'usage' && e.promptTokens === 10 && e.completionTokens === 5)).toBe(true);
    const tc = events.find((e) => e.type === 'tool_call');
    expect(tc).toMatchObject({ name: 'web_fetch', id: 't1' });
    expect(events[events.length - 1]).toEqual({ type: 'done' });

    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://api.openai.com/v1/chat/completions');
    expect(init.headers.Authorization).toBe('Bearer k');
    const body = JSON.parse(init.body);
    expect(body.model).toBe('gpt-5.1');
    expect(body.stream).toBe(true);
    expect(body.messages).toEqual([{ role: 'user', content: 'hi' }]);
    expect(body.stream_options).toEqual({ include_usage: true });
  });

  it('custom OpenAI-compatible: system is folded into messages, no stream_options', async () => {
    fetchMock.mockResolvedValue(sseResponse([{ choices: [{ delta: { content: 'ok' } }] }]));
    const { openaiAdapter } = await import('./openai.js');
    const events = await collect(
      openaiAdapter.stream([{ role: 'user', content: 'q' }], {
        model: 'my-model',
        provider: 'custom',
        baseUrl: 'https://llm.example.com/v1/chat/completions',
        apiKey: 'k',
        system: 'be brief',
      }),
    );
    expect(events.some((e) => e.type === 'delta' && e.text === 'ok')).toBe(true);
    const [, init] = fetchMock.mock.calls[0];
    const body = JSON.parse(init.body);
    expect(body.messages[0]).toEqual({ role: 'system', content: 'be brief' });
    expect(body.stream_options).toBeUndefined();
  });

  it('yields error when no key and official endpoint', async () => {
    const { openaiAdapter } = await import('./openai.js');
    const events = await collect(openaiAdapter.stream([{ role: 'user', content: 'x' }], { model: 'gpt-5.1', apiKey: undefined }));
    expect(events[0].type).toBe('error');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('anthropicAdapter', () => {
  it('parses thinking_delta, text_delta, tool_use block and usage', async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hmm ' } },
        { type: 'content_block_start', content_block: { type: 'tool_use', id: 'cu1', name: 'kb_search', input: { query: 'x' } } },
        { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Answer.' } },
        { type: 'message_delta', usage: { input_tokens: 20, output_tokens: 7 } },
      ]),
    );
    const { anthropicAdapter } = await import('./anthropic.js');
    const events = await collect(anthropicAdapter.stream([{ role: 'user', content: 'q' }], { model: 'claude-sonnet-4.5', apiKey: 'k' }));

    expect(events.some((e) => e.type === 'reasoning' && e.text.includes('hmm'))).toBe(true);
    expect(events.some((e) => e.type === 'delta' && e.text === 'Answer.')).toBe(true);
    const tc = events.find((e) => e.type === 'tool_call');
    expect(tc).toMatchObject({ id: 'cu1', name: 'kb_search' });
    expect(events.some((e) => e.type === 'usage' && e.promptTokens === 20 && e.completionTokens === 7)).toBe(true);
    expect(events[events.length - 1]).toEqual({ type: 'done' });

    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://api.anthropic.com/v1/messages');
    expect(init.headers['x-api-key']).toBe('k');
    expect(init.headers['anthropic-version']).toBe('2023-06-01');
    const body = JSON.parse(init.body);
    expect(body.messages).toEqual([{ role: 'user', content: 'q' }]);
    expect(body.max_tokens).toBeDefined();
  });

  it('maps assistant tool_calls and tool results to anthropic shapes', async () => {
    fetchMock.mockResolvedValue(sseResponse([{ type: 'content_block_delta', delta: { type: 'text_delta', text: 'done' } }]));
    const { anthropicAdapter } = await import('./anthropic.js');
    const msgs: LlmMessage[] = [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'a1', name: 'kb_search', arguments: '{"query":"x"}' }] },
      { role: 'tool', content: 'results', toolCallId: 'a1' },
    ];
    await collect(anthropicAdapter.stream(msgs, { model: 'claude-sonnet-4.5', apiKey: 'k' }));
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    const asst = body.messages.find((m: any) => m.role === 'assistant');
    expect(asst.content.some((c: any) => c.type === 'tool_use' && c.id === 'a1')).toBe(true);
    const toolMsg = body.messages.find((m: any) => m.content?.some?.((c: any) => c.type === 'tool_result'));
    expect(toolMsg.content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'a1' });
  });

  it('yields error when no key', async () => {
    const { anthropicAdapter } = await import('./anthropic.js');
    const events = await collect(anthropicAdapter.stream([{ role: 'user', content: 'x' }], { model: 'claude-sonnet-4.5' }));
    expect(events[0].type).toBe('error');
  });
});

describe('geminiAdapter', () => {
  it('streams text and tool calls, sends the key in a header (never the URL)', async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        { candidates: [{ content: { parts: [{ thought: 'wonder ' }] } }] },
        { candidates: [{ content: { parts: [{ text: 'Hello' }] } }] },
        { candidates: [{ content: { parts: [{ functionCall: { name: 'file_list', args: { path: '/' } } }] } }] },
        { usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3 } },
      ]),
    );
    const { geminiAdapter } = await import('./gemini.js');
    const events = await collect(geminiAdapter.stream([{ role: 'user', content: 'q' }], { model: 'gemini-2.5-flash', apiKey: 'gk' }));

    expect(events.some((e) => e.type === 'reasoning' && e.text.includes('wonder'))).toBe(true);
    expect(events.some((e) => e.type === 'delta' && e.text === 'Hello')).toBe(true);
    const tc = events.find((e) => e.type === 'tool_call');
    expect(tc).toMatchObject({ name: 'file_list' });
    expect(events.some((e) => e.type === 'usage' && e.promptTokens === 5 && e.completionTokens === 3)).toBe(true);
    expect(events[events.length - 1]).toEqual({ type: 'done' });

    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('models/gemini-2.5-flash:streamGenerateContent');
    expect(String(url)).not.toContain('gk');
    expect(init.headers['x-goog-api-key']).toBe('gk');
    const body = JSON.parse(init.body);
    expect(body.contents[0]).toEqual({ role: 'user', parts: [{ text: 'q' }] });
  });

  it('maps assistant tool_calls and tool responses into functionCall/functionResponse parts', async () => {
    fetchMock.mockResolvedValue(sseResponse([{ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }]));
    const { geminiAdapter } = await import('./gemini.js');
    const msgs: LlmMessage[] = [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'g1', name: 'file_list', arguments: '{}' }] },
      { role: 'tool', content: '[]', name: 'file_list', toolCallId: 'g1' },
    ];
    await collect(geminiAdapter.stream(msgs, { model: 'gemini-2.5-flash', apiKey: 'gk' }));
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    const modelMsg = body.contents.find((m: any) => m.role === 'model');
    expect(modelMsg.parts.some((p: any) => p.functionCall?.name === 'file_list')).toBe(true);
    const respMsg = body.contents.find((m: any) => m.parts?.some?.((p: any) => p.functionResponse));
    expect(respMsg.parts[0].functionResponse).toMatchObject({ name: 'file_list' });
  });
});

describe('readSse', () => {
  it('parses multiline SSE payloads', async () => {
    const { readSse } = await import('./openai.js');
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoder.encode('data: {"a":1}\n\n'));
        c.enqueue(encoder.encode('data: {"b":2}\n\n'));
        c.close();
      },
    });
    const lines: string[] = [];
    for await (const l of readSse(body)) lines.push(l);
    expect(lines).toEqual(['{"a":1}', '{"b":2}']);
  });
});

describe('regressions: streamed tool-call arguments', () => {
  it('OpenAI: accumulates tool_call fragments by index (id only in the first chunk)', async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'web_fetch', arguments: '' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"url":' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 1, id: 'call_b', function: { name: 'kb_search', arguments: '{"query":"x"}' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"https://a.com"}' } }] } }] },
        { choices: [{ finish_reason: 'tool_calls', delta: {} }] },
        '[DONE]',
      ]),
    );
    const { openaiAdapter } = await import('./openai.js');
    const events = await collect(openaiAdapter.stream([{ role: 'user', content: 'q' }], { model: 'gpt-5.1', apiKey: 'k' }));
    const calls = events.filter((e) => e.type === 'tool_call');
    expect(calls).toEqual([
      { type: 'tool_call', id: 'call_a', name: 'web_fetch', arguments: '{"url":"https://a.com"}' },
      { type: 'tool_call', id: 'call_b', name: 'kb_search', arguments: '{"query":"x"}' },
    ]);
  });

  it('OpenAI official: system goes into messages and max_completion_tokens (not max_tokens/instructions)', async () => {
    fetchMock.mockResolvedValue(sseResponse([{ choices: [{ delta: { content: 'ok' } }] }]));
    const { openaiAdapter } = await import('./openai.js');
    await collect(openaiAdapter.stream([{ role: 'user', content: 'q' }], { model: 'gpt-5.1', apiKey: 'k', system: 'sys', maxTokens: 100 }));
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.instructions).toBeUndefined();
    expect(body.messages[0]).toEqual({ role: 'system', content: 'sys' });
    expect(body.max_completion_tokens).toBe(100);
    expect(body.max_tokens).toBeUndefined();
  });

  it('OpenAI: a custom base URL without key does not fall back to the official key', async () => {
    fetchMock.mockResolvedValue(sseResponse([{ choices: [{ delta: { content: 'ok' } }] }]));
    const { openaiAdapter } = await import('./openai.js');
    await collect(openaiAdapter.stream([{ role: 'user', content: 'q' }], { model: 'm', baseUrl: 'https://relay.example.com/v1', provider: 'custom' }));
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://relay.example.com/v1/chat/completions');
    expect(init.headers.Authorization).toBeUndefined();
  });

  it('Anthropic: assembles input_json_delta into the tool arguments', async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        { type: 'message_start', message: { usage: { input_tokens: 42, output_tokens: 1 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu1', name: 'web_fetch', input: {} } },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"url": "https:' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '//a.com"}' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } },
      ]),
    );
    const { anthropicAdapter } = await import('./anthropic.js');
    const events = await collect(anthropicAdapter.stream([{ role: 'user', content: 'q' }], { model: 'claude-sonnet-4-5', apiKey: 'k' }));
    const tc = events.find((e) => e.type === 'tool_call');
    expect(JSON.parse(tc.arguments)).toEqual({ url: 'https://a.com' });
    expect(events.find((e) => e.type === 'usage')).toEqual({ type: 'usage', promptTokens: 42, completionTokens: 9 });
  });

  it('Anthropic: system messages in history are lifted into `system`; tool results merged into one user turn', async () => {
    fetchMock.mockResolvedValue(sseResponse([{ type: 'content_block_delta', delta: { type: 'text_delta', text: 'ok' } }]));
    const { anthropicAdapter } = await import('./anthropic.js');
    const msgs: LlmMessage[] = [
      { role: 'system', content: '[Summary] earlier' },
      { role: 'user', content: 'q' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 't', arguments: '{}' }, { id: 'b', name: 't', arguments: '{}' }] },
      { role: 'tool', content: 'r1', toolCallId: 'a' },
      { role: 'tool', content: 'r2', toolCallId: 'b' },
    ];
    await collect(anthropicAdapter.stream(msgs, { model: 'claude-sonnet-4-5', apiKey: 'k', system: 'base' }));
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.system).toContain('base');
    expect(body.system).toContain('[Summary] earlier');
    expect(body.messages.map((m: any) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(body.messages[2].content).toHaveLength(2);
  });

  it('Gemini: functionResponse carries the tool name and thoughtSignature is echoed back', async () => {
    fetchMock.mockResolvedValue(
      sseResponse([{ candidates: [{ content: { parts: [{ functionCall: { name: 'file_list', args: {} }, thoughtSignature: 'SIG' }] } }] }]),
    );
    const { geminiAdapter } = await import('./gemini.js');
    const ev = (await collect(geminiAdapter.stream([{ role: 'user', content: 'q' }], { model: 'gemini-3-pro-preview', apiKey: 'gk' }))).find((e) => e.type === 'tool_call');
    expect(ev.signature).toBe('SIG');

    fetchMock.mockResolvedValue(sseResponse([{ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }]));
    const msgs: LlmMessage[] = [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: '', toolCalls: [{ id: ev.id, name: 'file_list', arguments: '{}', signature: 'SIG' }] },
      { role: 'tool', content: '[]', toolCallId: ev.id }, // no name: resolved from the call
    ];
    await collect(geminiAdapter.stream(msgs, { model: 'gemini-3-pro-preview', apiKey: 'gk' }));
    const body = JSON.parse(fetchMock.mock.calls[1][1].body);
    const model = body.contents.find((m: any) => m.role === 'model');
    expect(model.parts[0].thoughtSignature).toBe('SIG');
    const resp = body.contents.find((m: any) => m.parts?.some?.((p: any) => p.functionResponse));
    expect(resp.parts[0].functionResponse.name).toBe('file_list');
  });

  it('Gemini: thought parts are reasoning, not answer text', async () => {
    fetchMock.mockResolvedValue(sseResponse([{ candidates: [{ content: { parts: [{ text: 'thinking...', thought: true }, { text: 'answer' }] } }] }]));
    const { geminiAdapter } = await import('./gemini.js');
    const events = await collect(geminiAdapter.stream([{ role: 'user', content: 'q' }], { model: 'gemini-2.5-pro', apiKey: 'gk' }));
    expect(events.filter((e) => e.type === 'delta').map((e) => e.text)).toEqual(['answer']);
    expect(events.some((e) => e.type === 'reasoning' && e.text === 'thinking...')).toBe(true);
  });

  it('readSse joins multi-line data fields', async () => {
    const { readSse } = await import('./sse.js');
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoder.encode('data: {"a":\ndata: 1}\n\n: keepalive\n\n'));
        c.close();
      },
    });
    const out: string[] = [];
    for await (const l of readSse(body)) out.push(l);
    expect(out).toEqual(['{"a":\n1}']);
  });
});

