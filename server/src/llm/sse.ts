/**
 * Server-Sent Events reader. Yields one string per event: the event's data
 * lines joined with "\n" (per the SSE spec), so multi-line data is preserved.
 */
export async function* readSse(stream: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let data: string[] = [];
  const flush = function* () {
    if (data.length) {
      yield data.join('\n');
      data = [];
    }
  };
  try {
    for (;;) {
      if (signal?.aborted) break;
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        if (line === '') {
          yield* flush();
          continue;
        }
        if (line.startsWith(':')) continue; // comment / keep-alive
        if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      }
    }
    const rest = buffer.replace(/\r$/, '');
    if (rest.startsWith('data:')) data.push(rest.slice(5).replace(/^ /, ''));
    yield* flush();
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}
