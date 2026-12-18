import type {
  CacheConfig,
  CacheStorageAdapter,
  HttpMethod,
  HttpResponse,
  RequestCacheConfig,
  ResolvedRequestConfig,
  ResponseCache,
} from './types.js';
import { sortQueryString } from './url.js';
import { hashAuthHeader } from './hash.js';
import { DEFAULT_RETRY_POLICY } from './retry.js';

const DUMMY_HYDRATE_CONFIG: ResolvedRequestConfig = {
  url: '',
  method: 'GET',
  headers: {},
  timeout: 0,
  responseType: 'json',
  retry: DEFAULT_RETRY_POLICY,
};

/** Internal cache entry storing the cloned response and expiration timestamp. */
export interface CacheEntry<T = unknown> {
  response: HttpResponse<T>;
  expiresAt: number;
  etag?: string;
  lastModified?: string;
  /** Pre-extracted URL pathname for fast exact-path invalidation without per-key URL parsing. */
  pathname?: string;
}

/** Serialized cache entry format sanitized for persistent storage. */
export interface SerializedCacheEntry {
  data: unknown;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  expiresAt: number;
  etag?: string;
  lastModified?: string;
}

const DEFAULT_TTL_MS = 60_000;
const DEFAULT_MAX_SIZE = 100;
const SAFE_CACHE_METHODS: ReadonlySet<HttpMethod> = new Set(['GET', 'HEAD']);
const DEFAULT_CACHE_METHODS: ReadonlyArray<HttpMethod> = ['GET', 'HEAD'];

function extractPathname(url: string): string | undefined {
  if (!url) return undefined;
  if (url.charCodeAt(0) === 47 /* '/' */ && url.charCodeAt(1) !== 47) {
    const qIdx = url.indexOf('?');
    const hIdx = url.indexOf('#');
    const end = qIdx === -1 ? hIdx : hIdx === -1 ? qIdx : Math.min(qIdx, hIdx);
    const path = end === -1 ? url : url.slice(0, end);
    if (!path.includes('/.')) return path;
  } else {
    const schemeIdx = url.indexOf('://');
    if (schemeIdx !== -1) {
      const slashIdx = url.indexOf('/', schemeIdx + 3);
      if (slashIdx === -1) return '/';
      const qIdx = url.indexOf('?', slashIdx);
      const hIdx = url.indexOf('#', slashIdx);
      const end = qIdx === -1 ? hIdx : hIdx === -1 ? qIdx : Math.min(qIdx, hIdx);
      const path = end === -1 ? url.slice(slashIdx) : url.slice(slashIdx, end);
      if (!path.includes('/.')) return path;
    }
  }
  try {
    return new URL(url, 'http://localhost').pathname;
  } catch {
    return undefined;
  }
}

/**
 * Deep clones data to prevent consumer mutation of cached objects or
 * mutation of returned responses corrupting cache storage.
 */
export function cloneData<T>(data: T): T {
  if (data === null || typeof data !== 'object') {
    return data;
  }
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(data);
    } catch {
      // Fallback for non-cloneable objects
    }
  }
  // Avoid JSON.stringify corrupting binary types (ArrayBuffer, TypedArray, Blob) into '{}' on Hermes
  if (
    data instanceof ArrayBuffer ||
    ArrayBuffer.isView(data) ||
    (typeof Blob !== 'undefined' && data instanceof Blob)
  ) {
    return data;
  }
  try {
    return JSON.parse(JSON.stringify(data)) as T;
  } catch {
    return data;
  }
}

/**
 * Generates a cache key for a request.
 * Normalizes URL and includes authorization header hash if authenticated caching is allowed,
 * response type representation, and tenant/custom isolation headers (x-*).
 */
export function generateCacheKey(
  method: string,
  url: string,
  headers?: Record<string, string>,
  allowAuthenticated = false,
  responseType?: string,
): string {
  const normMethod = method.toUpperCase();

  const sortedUrl = sortQueryString(url);

  const resType = responseType || 'json';
  const typePart = resType !== 'json' ? `|type:${resType}` : '';

  let authPart = '';
  const headerParts: string[] = [];

  if (headers) {
    const keys = Object.keys(headers).sort();
    for (const key of keys) {
      const lk = key.toLowerCase();
      const val = headers[key] ?? '';
      if (lk === 'authorization') {
        if (allowAuthenticated && val) {
          authPart = `|auth:${hashAuthHeader(val)}`;
        }
      } else if (lk === 'accept') {
        headerParts.push(`${lk}=${val}`);
      } else if (lk.startsWith('x-')) {
        headerParts.push(`${lk}=${val}`);
      }
    }
  }

  const customHeadersPart = headerParts.length > 0 ? `|headers:${headerParts.join('&')}` : '';

  return `${normMethod}:${sortedUrl}${typePart}${authPart}${customHeadersPart}`;
}

/**
 * Checks if a request method and headers are eligible for caching.
 * Unsafe methods (POST, PUT, PATCH, DELETE) are never eligible.
 */
export function isCacheEligible(
  method: string,
  headers: Record<string, string> | undefined,
  requestCache: RequestCacheConfig | boolean | undefined,
  clientCache: CacheConfig | undefined,
): boolean {
  const normMethod = method.toUpperCase() as HttpMethod;

  // Unsafe methods are strictly never cacheable
  if (!SAFE_CACHE_METHODS.has(normMethod)) {
    return false;
  }

  // Request-level explicit skip
  if (requestCache === false) {
    return false;
  }
  if (typeof requestCache === 'object' && requestCache.skip === true) {
    return false;
  }

  const enabled =
    (typeof requestCache === 'object' && !requestCache.skip) ||
    requestCache === true ||
    (clientCache?.enabled ?? false);

  if (!enabled) {
    return false;
  }

  // Check allowed methods configured in clientCache
  const allowedMethods = clientCache?.methods ?? DEFAULT_CACHE_METHODS;
  if (!allowedMethods.includes(normMethod)) {
    return false;
  }

  // Check authenticated isolation rule:
  // If request contains authorization header and allowAuthenticated is false (or not set), do not cache.
  const authHeader = headers ? (headers['authorization'] ?? headers['Authorization']) : undefined;
  if (authHeader && !(clientCache?.allowAuthenticated ?? false)) {
    return false;
  }

  return true;
}

/**
 * LRU cache manager supporting in-memory and persistent storage adapters (MMKV / AsyncStorage)
 * with RFC 7234 conditional validation and Stale-While-Revalidate (SWR) support.
 */
export class CacheManager implements ResponseCache {
  private readonly store = new Map<string, CacheEntry<unknown>>();
  private readonly defaultTtl: number;
  private readonly maxSize: number;
  public readonly storage?: CacheStorageAdapter;
  public readonly storageKey: string;
  public readonly defaultStrategy: 'cache-first' | 'stale-while-revalidate';
  public readonly clone: boolean;
  private hydrationPromise: Promise<void> | null = null;
  private isPersisting = false;
  private persistPending = false;

  constructor(config?: CacheConfig) {
    this.defaultTtl = config?.defaultTtl ?? config?.ttl ?? DEFAULT_TTL_MS;
    this.maxSize = config?.maxSize ?? DEFAULT_MAX_SIZE;
    if (config?.storage !== undefined) {
      this.storage = config.storage;
    }
    this.storageKey = config?.storageKey ?? 'rnfc_http_cache';
    this.defaultStrategy = config?.strategy ?? config?.defaultStrategy ?? 'cache-first';
    this.clone = config?.clone !== false;

    // Auto-hydrate if persistent storage is provided
    if (this.storage) {
      this.hydrationPromise = this.hydrate();
    } else {
      this.hydrationPromise = Promise.resolve();
    }
  }

  /**
   * Returns a promise that resolves when initial cache hydration has completed.
   */
  public ready(): Promise<void> {
    return this.hydrationPromise ?? Promise.resolve();
  }

  /**
   * Hydrates cached entries from persistent storage into memory.
   */
  public async hydrate(): Promise<void> {
    if (!this.storage) return;
    try {
      const raw = await this.storage.getItem(this.storageKey);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Array<[string, SerializedCacheEntry | CacheEntry<unknown>]>;
      const now = Date.now();
      if (Array.isArray(parsed)) {
        for (const [key, rawEntry] of parsed) {
          if (rawEntry && typeof rawEntry === 'object' && rawEntry.expiresAt > now) {
            let entry: CacheEntry<unknown>;
            if ('response' in rawEntry) {
              entry = rawEntry;
            } else {
              const hydratedEntry: CacheEntry<unknown> = {
                response: {
                  data: rawEntry.data,
                  status: rawEntry.status,
                  statusText: rawEntry.statusText,
                  headers: rawEntry.headers,
                  config: DUMMY_HYDRATE_CONFIG,
                  cached: true,
                  fromDedup: false,
                  request: (typeof Request !== 'undefined'
                    ? new Request('http://localhost')
                    : null) as unknown as Request,
                },
                expiresAt: rawEntry.expiresAt,
              };
              if (rawEntry.etag !== undefined) hydratedEntry.etag = rawEntry.etag;
              if (rawEntry.lastModified !== undefined)
                hydratedEntry.lastModified = rawEntry.lastModified;
              entry = hydratedEntry;
            }
            this.store.set(key, entry);
          }
        }
      }
    } catch {
      // Ignore hydration parse errors
    }
  }

  /**
   * Persists active (non-expired) cache entries to storage adapter.
   * Whitelists only safe HTTP response fields, omitting outbound request headers
   * and raw request objects to prevent credential leaks to unencrypted storage.
   */
  public async persist(): Promise<void> {
    if (!this.storage) return;
    // Coalesce overlapping async persistence writes while keeping the first write immediate
    if (this.isPersisting) {
      this.persistPending = true;
      return;
    }
    this.isPersisting = true;
    try {
      const now = Date.now();
      const entries: Array<[string, SerializedCacheEntry]> = [];
      for (const [key, entry] of this.store.entries()) {
        if (entry.expiresAt > now) {
          const sanitizedHeaders: Record<string, string> = {};
          const rawHeaders = entry.response.headers;
          if (rawHeaders) {
            for (const hKey in rawHeaders) {
              if (!Object.prototype.hasOwnProperty.call(rawHeaders, hKey)) continue;
              const lk = hKey.toLowerCase();
              if (lk !== 'set-cookie' && lk !== 'set-cookie2' && lk !== 'authorization') {
                const hVal = rawHeaders[hKey];
                if (hVal !== undefined) {
                  sanitizedHeaders[lk] = hVal;
                }
              }
            }
          }

          const serialized: SerializedCacheEntry = {
            data: entry.response.data,
            status: entry.response.status,
            statusText: entry.response.statusText,
            headers: sanitizedHeaders,
            expiresAt: entry.expiresAt,
          };
          if (entry.etag !== undefined) serialized.etag = entry.etag;
          if (entry.lastModified !== undefined) serialized.lastModified = entry.lastModified;
          entries.push([key, serialized]);
        }
      }
      await this.storage.setItem(this.storageKey, JSON.stringify(entries));
    } catch {
      // Ignore persistence errors
    } finally {
      this.isPersisting = false;
      if (this.persistPending) {
        this.persistPending = false;
        void this.persist();
      }
    }
  }

  /**
   * Retrieves a cached response by key.
   * If expired and allowStale is false, evicts the entry and returns undefined.
   */
  public get<T = unknown>(
    key: string,
    options?: { allowStale?: boolean | undefined; clone?: boolean | undefined },
  ): HttpResponse<T> | undefined {
    const entry = this.store.get(key) as CacheEntry<T> | undefined;
    if (!entry) {
      return undefined;
    }

    const isExpired = Date.now() > entry.expiresAt;
    if (isExpired && !options?.allowStale) {
      this.store.delete(key);
      if (this.storage) void this.persist();
      return undefined;
    }

    // LRU touch: delete and re-insert so it becomes most recently used
    this.store.delete(key);
    this.store.set(key, entry);

    const shouldClone = options?.clone !== undefined ? options.clone : this.clone;

    // Return response with cached: true and stale indicator
    const res: HttpResponse<T> = {
      ...entry.response,
      data: shouldClone ? cloneData(entry.response.data) : entry.response.data,
      cached: true,
    };
    if (isExpired) {
      res.stale = true;
    }
    return res;
  }

  /**
   * Checks if an entry exists and is expired (stale).
   * @internal Not part of the ResponseCache public interface.
   */
  public isStale(key: string): boolean {
    const entry = this.store.get(key);
    if (!entry) return false;
    return Date.now() > entry.expiresAt;
  }

  /**
   * Retrieves the raw cache entry (including expired entries) for conditional revalidation.
   */
  public getEntry<T = unknown>(key: string): CacheEntry<T> | undefined {
    return this.store.get(key) as CacheEntry<T> | undefined;
  }

  /**
   * Revalidates an existing cache entry on receiving an HTTP 304 Not Modified response.
   * Updates headers, extends TTL, and returns the response with fresh cached data.
   */
  public updateFrom304<T = unknown>(
    key: string,
    newHeaders: Record<string, string>,
    ttlMs?: number,
  ): HttpResponse<T> | undefined {
    const entry = this.store.get(key) as CacheEntry<T> | undefined;
    if (!entry) return undefined;

    const ttl = ttlMs !== undefined && ttlMs >= 0 ? ttlMs : this.defaultTtl;
    entry.expiresAt = Date.now() + ttl;

    const mergedHeaders = { ...entry.response.headers, ...newHeaders };
    entry.response = {
      ...entry.response,
      headers: mergedHeaders,
    };
    if (newHeaders['etag'] !== undefined) {
      entry.etag = newHeaders['etag'];
    }
    if (newHeaders['last-modified'] !== undefined) {
      entry.lastModified = newHeaders['last-modified'];
    }

    // LRU touch
    this.store.delete(key);
    this.store.set(key, entry);

    if (this.storage) void this.persist();

    const shouldClone = this.clone;

    return {
      ...entry.response,
      data: shouldClone ? cloneData(entry.response.data) : entry.response.data,
      cached: true,
      stale: false,
    };
  }

  public set<T = unknown>(
    key: string,
    response: HttpResponse<T>,
    ttlMs?: number,
    options?: { clone?: boolean | undefined },
  ): void {
    const ttl = ttlMs !== undefined && ttlMs >= 0 ? ttlMs : this.defaultTtl;
    const expiresAt = Date.now() + ttl;

    const etag = response.headers['etag'];
    const lastModified = response.headers['last-modified'];

    const shouldClone = options?.clone !== undefined ? options.clone : this.clone;

    // Deep clone data to store immutable snapshot if cloning is enabled
    const entry: CacheEntry<T> = {
      response: {
        ...response,
        data: shouldClone ? cloneData(response.data) : response.data,
        cached: true,
      },
      expiresAt,
    };
    if (etag !== undefined) {
      entry.etag = etag;
    }
    if (lastModified !== undefined) {
      entry.lastModified = lastModified;
    }
    if (response.config?.url) {
      const pathname = extractPathname(response.config.url);
      if (pathname !== undefined) {
        entry.pathname = pathname;
      }
    }

    // If key exists, delete it first to update LRU order
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxSize) {
      // Evict least recently used (first item in Map iteration)
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
      }
    }

    this.store.set(key, entry);

    if (this.storage) void this.persist();
  }

  public has(key: string): boolean {
    const entry = this.store.get(key);
    if (!entry) return false;
    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      if (this.storage) void this.persist();
      return false;
    }
    return true;
  }

  public delete(key: string): boolean {
    const deleted = this.store.delete(key);
    if (deleted && this.storage) void this.persist();
    return deleted;
  }

  public deletePattern(pattern: string | RegExp): number {
    let deletedCount = 0;
    const keysToDelete: string[] = [];

    for (const key of this.store.keys()) {
      if (typeof pattern === 'string') {
        if (key.includes(pattern)) {
          keysToDelete.push(key);
        }
      } else if (pattern.test(key)) {
        keysToDelete.push(key);
      }
    }

    for (const key of keysToDelete) {
      if (this.store.delete(key)) {
        deletedCount++;
      }
    }

    if (deletedCount > 0 && this.storage) void this.persist();

    return deletedCount;
  }

  /**
   * Deletes all cached entries whose pathname exactly matches the given path,
   * regardless of query parameters or authorization partitions.
   * Prevents over-eager invalidation of sibling or prefix endpoints.
   *
   * @param pathname The target URL pathname (e.g. '/users' or '/items/123').
   * @returns The number of entries evicted.
   */
  public deleteExactPath(pathname: string): number {
    let deletedCount = 0;
    const keysToDelete: string[] = [];

    const targetPath =
      pathname.startsWith('http://') || pathname.startsWith('https://')
        ? new URL(pathname).pathname
        : pathname;

    for (const [key, entry] of this.store.entries()) {
      let keyPath = entry.pathname;
      if (keyPath === undefined) {
        // Key format: `${METHOD}:${pathnameOrFullUrl}${search}${authPart}`
        const colonIdx = key.indexOf(':');
        if (colonIdx === -1) continue;
        const keyUrlPart = key.slice(colonIdx + 1);
        const cleanUrlPart = keyUrlPart.split('|')[0] ?? '';
        try {
          keyPath = new URL(cleanUrlPart, 'http://localhost').pathname;
        } catch {
          keyPath = cleanUrlPart.split('?')[0] ?? '';
        }
      }

      if (keyPath === targetPath) {
        keysToDelete.push(key);
      }
    }

    for (const key of keysToDelete) {
      if (this.store.delete(key)) {
        deletedCount++;
      }
    }

    if (deletedCount > 0 && this.storage) void this.persist();

    return deletedCount;
  }

  public clear(): void {
    this.store.clear();
    if (this.storage) void this.storage.removeItem(this.storageKey);
  }

  public get size(): number {
    // Purge expired entries when inspecting size for accurate count
    const now = Date.now();
    for (const [key, entry] of this.store.entries()) {
      if (now > entry.expiresAt) {
        this.store.delete(key);
      }
    }
    return this.store.size;
  }
}
