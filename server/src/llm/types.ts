export type LlmRole = 'system' | 'user' | 'assistant' | 'tool';

export interface LlmToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LlmMessage {
  role: LlmRole;
  content: string;
  name?: string;
  reasoning?: string;
  toolCallId?: string;
  toolCalls?: LlmToolCall[];
  /** images sent with a user message (base64, no data: prefix) */
  images?: { mime: string; data: string }[];
}

export interface LlmToolCall {
  id: string;
  name: string;
  /** JSON-encoded arguments. */
  arguments: string;
  /** Provider-specific opaque signature that must be echoed back (Gemini thoughtSignature). */
  signature?: string;
}

export interface LlmOptions {
  model: string;
  provider?: string;
  apiKey?: string;
  baseUrl?: string;
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  system?: string;
  tools?: LlmToolDef[];
  toolChoice?: 'auto' | 'none' | 'required';
  signal?: AbortSignal;
}

export type LlmEvent =
  | { type: 'delta'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool_call'; id: string; name: string; arguments: string; signature?: string }
  | { type: 'tool_result'; id: string; name: string; content: string; isError?: boolean }
  | { type: 'usage'; promptTokens: number; completionTokens: number }
  | { type: 'stop'; reason: string }
  | { type: 'done' }
  | { type: 'error'; message: string };

export interface LlmAdapter {
  id: string;
  displayName: string;
  stream(messages: LlmMessage[], opts: LlmOptions): AsyncIterable<LlmEvent>;
  defaultModels: string[];
}

export interface ProviderRuntime {
  adapter: LlmAdapter;
  apiKey: string;
  baseUrl: string;
}
