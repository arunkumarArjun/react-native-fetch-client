/**
 * Native AI & Server-Sent Events (SSE) Streaming.
 *
 * Implements the WHATWG EventSource line-parsing specification using
 * standard `ReadableStream<Uint8Array>` and `TextDecoder`.
 *
 * Works in:
 * - Browsers
 * - Node.js 18+
 * - Cloudflare Workers
 * - Deno / Bun
 *
 * @module stream
 */

import type { StreamEvent, StreamOptions } from './types.js';

function parseFieldLine(line: string): [field: string, value: string] {
  const colonIdx = line.indexOf(':');
  if (colonIdx === -1) {
    return [line, ''];
  }
  const field = line.substring(0, colonIdx);
  const value = line.substring(colonIdx + 1);
  return [field, value.startsWith(' ') ? value.substring(1) : value];
}

/**
 * Parses a WHATWG ReadableStream into an AsyncGenerator of StreamEvent objects.
 * Follows the W3C / WHATWG Server-Sent Events line format:
 * - `event: <name>`
 * - `data: <content>` (multiline supported via consecutive data lines)
 * - `id: <id>`
 * - `retry: <ms>`
 * - Blank line (`\n\n` or `\r\n\r\n`) dispatches the event.
 *
 * @param stream The response body ReadableStream to consume.
 * @param options Streaming configuration options (e.g. rawLines).
 * @returns An AsyncGenerator yielding parsed StreamEvent items.
 *
 * @example
 * ```ts
 * for await (const chunk of parseSseStream(response.body)) {
 *   console.log('SSE Event:', chunk.event, chunk.data);
 * }
 * ```
 */
export async function* parseSseStream(
  stream: ReadableStream<Uint8Array>,
  options?: StreamOptions,
): AsyncGenerator<StreamEvent, void, unknown> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  let currentEvent: string | undefined;
  let currentData: string[] = [];
  let currentId: string | undefined;
  let currentRetry: number | undefined;

  const rawLines = options?.rawLines ?? false;
  const signal = options?.signal;
  let onAbort: (() => void) | undefined;
  if (signal) {
    if (signal.aborted) {
      void reader.cancel(signal.reason);
      return;
    }
    onAbort = () => {
      void reader.cancel(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  }

  const processLine = (line: string): StreamEvent | undefined => {
    if (rawLines) {
      return line.trim().length > 0 ? { data: line } : undefined;
    }

    // Blank line indicates the end of an SSE message block -> dispatch
    if (line.trim() === '') {
      if (currentData.length > 0 || currentEvent !== undefined || currentId !== undefined) {
        const eventPayload: StreamEvent = {
          data: currentData.join('\n'),
        };
        if (currentEvent !== undefined) {
          eventPayload.event = currentEvent;
        }
        if (currentId !== undefined) {
          eventPayload.id = currentId;
        }
        if (currentRetry !== undefined) {
          eventPayload.retry = currentRetry;
        }

        // Reset state for next event
        currentEvent = undefined;
        currentData = [];
        currentId = undefined;
        currentRetry = undefined;

        return eventPayload;
      }
      return undefined;
    }

    // Lines starting with colon are comments; ignore per SSE spec
    if (line.startsWith(':')) {
      return undefined;
    }

    // Parse field and value
    const [field, valueStr] = parseFieldLine(line);

    switch (field) {
      case 'event':
        currentEvent = valueStr;
        break;
      case 'data':
        currentData.push(valueStr);
        break;
      case 'id':
        currentId = valueStr;
        break;
      case 'retry': {
        const parsed = parseInt(valueStr, 10);
        if (!Number.isNaN(parsed)) {
          currentRetry = parsed;
        }
        break;
      }
    }

    return undefined;
  };

  function* drainLines(isEof: boolean): Generator<StreamEvent, void, unknown> {
    let start = 0;
    let i = 0;
    while (i < buffer.length) {
      const ch = buffer.charCodeAt(i);
      if (ch === 13 /* '\r' */) {
        // If '\r' is the final character of a non-EOF chunk, wait for the next chunk
        // so a split '\r\n' is not misread as a standalone '\r' followed by a blank '\n' line.
        if (!isEof && i + 1 >= buffer.length) {
          break;
        }
        const line = buffer.slice(start, i);
        i += i + 1 < buffer.length && buffer.charCodeAt(i + 1) === 10 /* '\n' */ ? 2 : 1;
        start = i;
        const ev = processLine(line);
        if (ev) yield ev;
      } else if (ch === 10 /* '\n' */) {
        const line = buffer.slice(start, i);
        i += 1;
        start = i;
        const ev = processLine(line);
        if (ev) yield ev;
      } else {
        i += 1;
      }
    }
    buffer = start < buffer.length ? buffer.slice(start) : '';
  }

  try {
    while (true) {
      if (signal?.aborted) break;
      const { done, value } = await reader.read();
      if (done) {
        break;
      }

      buffer += decoder.decode(value, { stream: true });
      yield* drainLines(false);
    }

    // Flush any remaining multi-byte decoder state and trailing '\r'-terminated lines at EOF
    buffer += decoder.decode();
    yield* drainLines(true);

    // Flush any remaining buffered message if there's no trailing newline
    if (buffer.trim().length > 0) {
      const line = buffer;
      if (rawLines) {
        yield { data: line };
      } else if (!line.startsWith(':')) {
        const [field, valueStr] = parseFieldLine(line);
        if (field === 'data') {
          currentData.push(valueStr);
        } else if (field === 'event') {
          currentEvent = valueStr;
        } else if (field === 'id') {
          currentId = valueStr;
        } else if (field === 'retry') {
          const parsed = parseInt(valueStr, 10);
          if (!Number.isNaN(parsed)) {
            currentRetry = parsed;
          }
        }
      }
    }

    // Final dispatch if data remained in buffer
    if (!rawLines && (currentData.length > 0 || currentEvent !== undefined)) {
      const finalPayload: StreamEvent = {
        data: currentData.join('\n'),
      };
      if (currentEvent !== undefined) {
        finalPayload.event = currentEvent;
      }
      if (currentId !== undefined) {
        finalPayload.id = currentId;
      }
      if (currentRetry !== undefined) {
        finalPayload.retry = currentRetry;
      }
      yield finalPayload;
    }
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
    try {
      reader.releaseLock();
    } catch {
      // Safe no-op
    }
  }
}
