import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { LlmMessage } from './types.js';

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
  it('streams text and tool calls, embeds key in URL', async () => {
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
    expect(String(url)).toContain('key=gk');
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
