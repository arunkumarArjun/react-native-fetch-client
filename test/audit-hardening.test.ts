import { describe, it, expect, vi } from 'vitest';
import { createClient, CacheManager, cloneData, parseSseStream } from '../src/index.js';
import { isDedupEligible } from '../src/dedup.js';
import { createOfflineQueue, MemoryStorageAdapter } from '../src/offline/index.js';
import type { OfflineStorageAdapter } from '../src/offline/index.js';
import type { HttpMethod } from '../src/types.js';

describe('Audit Hardening & Optimization Regressions', () => {
  it('normalizes lowercase HTTP methods in isDedupEligible', () => {
    expect(isDedupEligible('get', true)).toBe(true);
    expect(isDedupEligible('head', { enabled: true })).toBe(true);
    expect(isDedupEligible('post', true)).toBe(false);
    expect(isDedupEligible('post', { enabled: true, methods: ['POST'] })).toBe(true);
  });

  it('removes cancelPrevious abort listener from reused caller signal on completion', async () => {
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, 'removeEventListener');

    const client = createClient({
      fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 })),
    });

    await client.get('http://api.local/search', {
      cancelPrevious: 'search',
      signal: controller.signal,
    });

    expect(removeSpy).toHaveBeenCalled();
    removeSpy.mockRestore();
  });

  it('preserves remaining timeout budget across 401 token refresh replay', async () => {
    let callCount = 0;
    const client = createClient({
      auth: {
        getToken: () => 'tok',
        refreshToken: async () => {
          await new Promise((r) => setTimeout(r, 60));
          return 'new-tok';
        },
      },
      fetchImpl: (_req, init) => {
        callCount++;
        if (callCount === 1) {
          return Promise.resolve(new Response('Unauthorized', { status: 401 }));
        }
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
          }, 120);
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            const reason: unknown = init.signal?.reason;
            reject(reason instanceof Error ? reason : new Error('Aborted'));
          });
        });
      },
    });

    await expect(client.get('http://api.local/protected', { timeout: 100 })).rejects.toThrow(
      /timed out/i,
    );
  });

  it('does not mutate caller FormData in upload() when extraFields is provided', async () => {
    let capturedFormData: FormData | undefined;
    const client = createClient({
      fetchImpl: (_req, init) => {
        capturedFormData = init?.body as FormData | undefined;
        return Promise.resolve(new Response(JSON.stringify({ uploaded: true }), { status: 200 }));
      },
    });

    const originalFormData = new FormData();
    originalFormData.append('doc', 'value');

    await client.upload('http://api.local/upload', originalFormData, {
      extraFields: { folder: 'avatars' },
    });

    expect(originalFormData.has('folder')).toBe(false);
    expect(capturedFormData).toBeInstanceOf(FormData);
    expect(capturedFormData).not.toBe(originalFormData);
    expect(capturedFormData?.get('doc')).toBe('value');
    expect(capturedFormData?.get('folder')).toBe('avatars');
  });

  it('treats 408 as transient and preserves JSON primitive bodies in offline queue', async () => {
    const storage = new MemoryStorageAdapter();
    let attempts = 0;
    const replayedBodies: unknown[] = [];

    const mockClient = {
      request: async <T = unknown>(cfg: { body?: unknown; method: HttpMethod; url: string }) => {
        attempts++;
        if (attempts === 1) {
          const { HttpError } = await import('../src/errors.js');
          throw new HttpError('Request Timeout', {
            status: 408,
            statusText: 'Request Timeout',
            data: null,
            headers: {},
            response: new Response(null, { status: 408 }),
          });
        }
        replayedBodies.push(cfg.body);
        return {
          data: { ok: true } as T,
          status: 200,
          statusText: 'OK',
          headers: {},
          config: {
            url: cfg.url,
            method: cfg.method,
            headers: {},
            timeout: 0,
            responseType: 'json' as const,
            retry: {
              attempts: 0,
              backoff: 'exponential' as const,
              delay: 0,
              maxDelay: 0,
              jitter: false,
              retryOn: [],
              safeMethods: [],
              respectRetryAfter: false,
            },
          },
          cached: false,
          fromDedup: false,
          request: new Request('http://api.local/item'),
        };
      },
    };

    const queue = createOfflineQueue({ client: mockClient, storage });
    await queue.enqueue({
      url: 'http://api.local/num',
      method: 'POST',
      body: 42 as unknown as Record<string, unknown>,
    });

    const firstPass = await queue.process();
    expect(firstPass.failedTransient).toBe(1);
    expect(firstPass.remaining).toBe(1);

    const secondPass = await queue.process();
    expect(secondPass.succeeded).toBe(1);
    expect(secondPass.remaining).toBe(0);
    expect(replayedBodies).toEqual([42]);
  });

  it('coalesces overlapping async CacheManager.persist() writes', async () => {
    let writeCount = 0;
    let stored = '';
    const asyncStorage: OfflineStorageAdapter = {
      getItem: () => null,
      setItem: async (_k, v) => {
        writeCount++;
        await new Promise((r) => setTimeout(r, 20));
        stored = v;
      },
      removeItem: async () => {},
    };

    const cache = new CacheManager({
      enabled: true,
      storage: asyncStorage,
      storageKey: 'coalesce_test',
    });
    await cache.ready();

    const makeRes = (n: number) => ({
      data: { n },
      status: 200,
      statusText: 'OK',
      headers: {},
      config: {
        url: `http://api.local/item/${n}`,
        method: 'GET' as const,
        headers: {},
        timeout: 0,
        responseType: 'json' as const,
        retry: {
          attempts: 0,
          backoff: 'exponential' as const,
          delay: 0,
          maxDelay: 0,
          jitter: false,
          retryOn: [],
          safeMethods: [],
          respectRetryAfter: false,
        },
      },
      cached: false,
      fromDedup: false,
      request: new Request('http://api.local/item'),
    });

    cache.set('GET:http://api.local/item/1', makeRes(1));
    cache.set('GET:http://api.local/item/2', makeRes(2));
    cache.set('GET:http://api.local/item/3', makeRes(3));

    await new Promise((r) => setTimeout(r, 70));
    expect(writeCount).toBe(2); // 1st immediate write + 1 coalesced trailing write
    expect(stored).toContain('/item/3');
  });

  it('preserves ArrayBuffer in cloneData even when structuredClone is unavailable', () => {
    const origStructuredClone = globalThis.structuredClone;
    // @ts-expect-error testing Hermes-like environment without structuredClone
    globalThis.structuredClone = undefined;
    try {
      const buf = new Uint8Array([1, 2, 3]).buffer;
      const cloned = cloneData(buf);
      expect(cloned).toBeInstanceOf(ArrayBuffer);
      expect(cloned.byteLength).toBe(3);
    } finally {
      globalThis.structuredClone = origStructuredClone;
    }
  });

  it('parses retry field in parseSseStream EOF trailing buffer', async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: hello\nretry: 2500'));
        controller.close();
      },
    });

    const events = [];
    for await (const ev of parseSseStream(stream)) {
      events.push(ev);
    }
    expect(events).toEqual([{ data: 'hello', retry: 2500 }]);
  });
});
