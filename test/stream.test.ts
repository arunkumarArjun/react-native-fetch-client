import { describe, it, expect, vi } from 'vitest';
import { parseSseStream, createClient, type StreamEvent } from '../src/index.js';

describe('Native AI & SSE Streaming', () => {
  it('parses Server-Sent Events stream correctly', async () => {
    const ssePayload = [
      'event: message\n',
      'id: 101\n',
      'data: Hello World\n\n',
      ': comment line should be ignored\n',
      'event: delta\n',
      'data: line 1\n',
      'data: line 2\n\n',
      'retry: 5000\n',
      'data: Final message\n\n',
    ].join('');

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(ssePayload));
        controller.close();
      },
    });

    const events: StreamEvent[] = [];
    for await (const event of parseSseStream(stream)) {
      events.push(event);
    }

    expect(events).toHaveLength(3);
    expect(events[0]).toEqual({
      event: 'message',
      id: '101',
      data: 'Hello World',
    });
    expect(events[1]).toEqual({
      event: 'delta',
      data: 'line 1\nline 2',
    });
    expect(events[2]).toEqual({
      data: 'Final message',
      retry: 5000,
    });
  });

  it('supports rawLines streaming mode', async () => {
    const rawContent = 'line 1\nline 2\nline 3\n';
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(rawContent));
        controller.close();
      },
    });

    const lines: string[] = [];
    for await (const chunk of parseSseStream(stream, { rawLines: true })) {
      lines.push(chunk.data);
    }

    expect(lines).toEqual(['line 1', 'line 2', 'line 3']);
  });

  it('integrates with client.stream() method', async () => {
    const sseBody =
      'event: update\ndata: {"progress":50}\n\nevent: done\ndata: {"progress":100}\n\n';

    const mockFetch = vi.fn().mockImplementation(() => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(sseBody));
          controller.close();
        },
      });

      return Promise.resolve(
        new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
      );
    });

    const client = createClient({ fetchImpl: mockFetch });

    const collected: StreamEvent[] = [];
    for await (const chunk of client.stream('https://api.test/stream')) {
      collected.push(chunk);
    }

    expect(collected).toHaveLength(2);
    expect(collected[0]?.event).toBe('update');
    expect(collected[0]?.data).toBe('{"progress":50}');
    expect(collected[1]?.event).toBe('done');
    expect(collected[1]?.data).toBe('{"progress":100}');
  });

  describe('GitHub Issue #46: CRLF & chunk boundary handling', () => {
    const streamFromChunks = (chunks: Array<string | Uint8Array>): ReadableStream<Uint8Array> => {
      const encoder = new TextEncoder();
      return new ReadableStream<Uint8Array>({
        start(controller) {
          for (const c of chunks) {
            controller.enqueue(typeof c === 'string' ? encoder.encode(c) : c);
          }
          controller.close();
        },
      });
    };

    const collect = async (chunks: Array<string | Uint8Array>): Promise<StreamEvent[]> => {
      const events: StreamEvent[] = [];
      for await (const ev of parseSseStream(streamFromChunks(chunks))) {
        events.push(ev);
      }
      return events;
    };

    it('reproduces Issue #46: CRLF split between \\r and \\n does not prematurely dispatch', async () => {
      const events = await collect(['data: hello\r', '\ndata: world\n\n']);
      expect(events).toEqual([{ data: 'hello\nworld' }]);
    });

    it('parses CRLF entirely inside one chunk', async () => {
      const events = await collect(['event: msg\r\nid: 1\r\ndata: line1\r\ndata: line2\r\n\r\n']);
      expect(events).toEqual([{ event: 'msg', id: '1', data: 'line1\nline2' }]);
    });

    it('parses CRLF split across multiple chunks including event, id, data, and blank line', async () => {
      const events = await collect([
        'event: update\r',
        '\nid: 42\r',
        '\ndata: part1\r',
        '\ndata: part2\r',
        '\n\r',
        '\n',
      ]);
      expect(events).toEqual([{ event: 'update', id: '42', data: 'part1\npart2' }]);
    });

    it('preserves id and data fields split mid-value across chunk boundaries', async () => {
      const events = await collect(['id: abc', '-123\r', '\nda', 'ta: pay', 'load\r\n\r\n']);
      expect(events).toEqual([{ id: 'abc-123', data: 'payload' }]);
    });

    it('handles LF-only streams', async () => {
      const events = await collect(['data: a\n', 'data: b\n\n']);
      expect(events).toEqual([{ data: 'a\nb' }]);
    });

    it('handles CR-only streams across chunk boundaries and at EOF', async () => {
      const events = await collect(['data: first\r', 'data: second\r\r', 'data: third\r']);
      expect(events).toEqual([{ data: 'first\nsecond' }, { data: 'third' }]);
    });

    it('ignores empty events and comment lines', async () => {
      const events = await collect([
        '\r\n\r\n: keep-alive\r',
        '\n\r\n',
        ': another comment\n',
        'data: actual\r\n\r\n\r\n',
      ]);
      expect(events).toEqual([{ data: 'actual' }]);
    });

    it('parses multiple events in a single chunk', async () => {
      const events = await collect(['data: one\r\n\r\ndata: two\r\n\r\n']);
      expect(events).toEqual([{ data: 'one' }, { data: 'two' }]);
    });

    it('flushes stream ending with an incomplete line without trailing newline', async () => {
      const events = await collect(['event: partial\r\ndata: tail']);
      expect(events).toEqual([{ event: 'partial', data: 'tail' }]);
    });

    it('returns no events for an empty stream', async () => {
      const events = await collect([]);
      expect(events).toEqual([]);
    });

    it('preserves multi-byte Unicode characters split across byte chunks', async () => {
      const full = new TextEncoder().encode('data: hello 🚀 world\r\n\r\n');
      const rocketIndex = full.indexOf(0xf0); // Start of 4-byte UTF-8 sequence for 🚀
      const chunk1 = full.slice(0, rocketIndex + 2);
      const chunk2 = full.slice(rocketIndex + 2);

      const events = await collect([chunk1, chunk2]);
      expect(events).toEqual([{ data: 'hello 🚀 world' }]);
    });

    it('handles split CRLF chunks through public client.stream() API', async () => {
      const mockFetch = vi.fn().mockImplementation(() => {
        const stream = streamFromChunks([
          'event: token\r',
          '\ndata: hello\r',
          '\ndata: world\r',
          '\n\r',
          '\n',
        ]);
        return Promise.resolve(
          new Response(stream, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          }),
        );
      });

      const client = createClient({ fetchImpl: mockFetch });
      const collected: StreamEvent[] = [];
      for await (const ev of client.stream('https://api.test/sse')) {
        collected.push(ev);
      }

      expect(collected).toEqual([{ event: 'token', data: 'hello\nworld' }]);
    });
  });
});
