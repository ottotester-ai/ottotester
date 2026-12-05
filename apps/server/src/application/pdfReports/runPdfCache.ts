/**
 * In-process PDF render cache, keyed by `(runId, kind)`.
 *
 * Use case: the notification dispatcher fans out `run.completed`
 * to N workspace recipients; without a cache, each per-recipient
 * email dispatch would re-render the same PDF from scratch
 * (Chromium launch + snapshot fetch + render ~ 3–10s per run).
 * With the cache: ONE render per (runId, kind); the other N-1
 * dispatches reuse the buffer.
 *
 * ── Scope: single-process, not Redis-backed ────────────────────────
 *
 * Today the dispatcher is a single in-process polling loop, so an
 * in-memory `Map` is the right granularity. If we ever shard the
 * dispatcher across multiple processes / hosts, two dispatchers
 * could claim sibling rows from the same run and each render
 * independently. The waste would be bounded (one render per
 * process), and a shared Redis / Mongo cache could replace this
 * module without touching its public surface.
 *
 * ── TTL ────────────────────────────────────────────────────────────
 *
 * Entries expire 1 HOUR after insertion. The notification outbox
 * backoff schedule is ~3h total across 5 retries; 1h covers the
 * common case (first 2-3 retries on the same row + the initial
 * fan-out for a multi-recipient event) without holding stale bytes
 * indefinitely. A get-after-expiry is a cache miss → fresh render
 * → fresh insert (with a new TTL).
 *
 * ── Memory cap ─────────────────────────────────────────────────────
 *
 * Soft cap: `MAX_ENTRIES` = 50 entries. When the cache is full and
 * a new insert would exceed it, the OLDEST entry by insertion order
 * is evicted (Map iteration is insertion-ordered in JS). 50 ×
 * average ~500KB PDF = 25MB worst case in memory. Acceptable for a
 * dispatcher process; raise if needed once profiled.
 */

import type { Buffer } from 'node:buffer'

const TTL_MS = 60 * 60 * 1000 // 1 hour
const MAX_ENTRIES = 50

/** Distinct kinds of PDF the cache holds — the same runId can
 * cache both the summary and the detailed PDF concurrently
 * (different recipients can have different preferences). */
export type CachedPdfKind = 'summary' | 'detailed'

interface CacheEntry {
  buffer: Buffer
  insertedAt: number
}

/** Composite cache key — `runId:kind` keeps the same runId's
 * summary and detailed PDFs distinct so a mixed-preference
 * fan-out gets cache hits on each. */
function key(runId: string, kind: CachedPdfKind): string {
  return `${runId}:${kind}`
}

const cache = new Map<string, CacheEntry>()

/**
 * Read-through cache helper. If a fresh entry exists for
 * `(runId, kind)`, returns its buffer immediately. Otherwise
 * calls `render()`, stores the result, and returns it.
 *
 * Concurrent calls for the same key under load are NOT
 * deduplicated — two concurrent misses each call `render()` and
 * the second store wins. The cost is bounded (each miss re-renders
 * once) and the dispatcher's per-tick claim batch is small enough
 * (50 rows / 5s) that the same-key concurrent-miss window is
 * tight. A real promise-singleflight could land later if measured
 * wasteful.
 */
export async function getOrRender(
  runId: string,
  kind: CachedPdfKind,
  render: () => Promise<Buffer>,
): Promise<Buffer> {
  const k = key(runId, kind)
  const hit = cache.get(k)
  if (hit && Date.now() - hit.insertedAt < TTL_MS) {
    return hit.buffer
  }
  // Miss (or stale) — render fresh and store. The render call can
  // take seconds; capture `insertedAt` AFTER it completes so the
  // TTL clock starts when the buffer is actually usable (not when
  // the request was made). The earlier draft set it before
  // awaiting, which shortened the effective TTL by the render
  // duration.
  const buffer = await render()
  // Only evict if we're actually growing the cache (a refresh of
  // an existing key replaces in-place via `Map.set` and doesn't
  // need to drop an unrelated entry). Replacing also rewinds the
  // key's insertion-order position, which would otherwise let a
  // hot key keep itself young at others' expense.
  if (!cache.has(k)) evictIfFull()
  cache.set(k, { buffer, insertedAt: Date.now() })
  return buffer
}

/** Drop the oldest entry when the cache is at the cap. Map
 * iteration is insertion-ordered, so the first key out of
 * `.keys()` is the oldest survivor. Called only when adding a
 * NEW key would push past the cap — refreshes of existing keys
 * don't trigger eviction. */
function evictIfFull(): void {
  if (cache.size < MAX_ENTRIES) return
  const oldest = cache.keys().next().value
  if (oldest) cache.delete(oldest)
}

/** Test-only: clear the cache so tests don't leak state across
 * each other. NOT for production code paths. */
export function _clearCacheForTests(): void {
  cache.clear()
}

/** Test-only: get cache size for assertions. */
export function _sizeForTests(): number {
  return cache.size
}
