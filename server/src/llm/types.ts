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
  toolCalls?: {
    id: string;
    name: string;
    arguments: string;
  }[];
}

export interface LlmOptions {
  model: string;
  provider?: string;
  apiKey?: string;
  baseUrl?: string;
  temperature?: number;
  maxTokens?: number;
  system?: string;
  tools?: LlmToolDef[];
  toolChoice?: 'auto' | 'none' | 'required';
  signal?: AbortSignal;
}

export type LlmEvent =
  | { type: 'delta'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool_call'; id: string; name: string; arguments: string }
  | { type: 'tool_result'; id: string; name: string; content: string; isError?: boolean }
  | { type: 'usage'; promptTokens: number; completionTokens: number }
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
