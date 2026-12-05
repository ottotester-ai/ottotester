/**
 * Per-token requests-per-minute rate limiter — Express middleware.
 *
 * Layer: infrastructure/. Pure mechanical primitive — any HTTP surface
 * could mount this with no project-specific dependency; the only
 * project-aware bit is the `req._apiKeyId` field the auth middleware
 * populates (see `infrastructure/auth/middleware.ts`). The shape
 * mirrors other horizontal primitives in `infrastructure/` (auth,
 * crypto, observability).
 *
 * Why a fresh layer
 * ─────────────────
 * A search of the codebase found that it has NO existing rate
 * limiter — the Better-Auth apiKey plugin's built-in rate limiter is
 * disabled (`rateLimit: { enabled: false }` in `betterAuth.ts`). The
 * public Pipeline Integration endpoint is the first surface that
 * actually needs one, so this slice ships it.
 *
 * Algorithm — fixed window
 * ────────────────────────
 * Per (tokenId, window) counter; window is the floor-divided wall-clock
 * minute. Increment on every request; return 429 when the counter
 * exceeds `limit`. Trivially correct, cheap, no external storage.
 *
 * Sliding window would smooth burst-at-boundary unfairness but adds
 * memory cost (queue of timestamps per token) and code surface for
 * marginal benefit — operators tune by an order of magnitude (30/min
 * vs. 300/min), not by ±10% fairness around minute boundaries. The
 * fixed-window choice is locked deliberately.
 *
 * Process-local. A multi-replica deploy would let a token burst up to
 * N × limit. Acceptable for the threat model — the limit is a runaway-
 * protection guard rail, not a billing meter. A future shared-state
 * iteration (Redis-backed) would land here as a swap of the `Map` for
 * a redis client without changing the middleware shape.
 *
 * Memory hygiene
 * ──────────────
 * Lazy eviction on insert: when the map exceeds 10,000 entries, scan
 * and drop expired counters (window < current). Amortized O(1) over
 * normal traffic, bounded by N tokens × 1 minute of churn.
 *
 * Anonymous traffic
 * ─────────────────
 * A request that reaches the middleware without `req._apiKeyId` is
 * either cookie-authed or unauthenticated. Cookie-authed traffic
 * shouldn't hit the public API surface in practice (the route mounts
 * `requireSession` upstream which accepts both, but the Pipeline
 * Integration endpoint targets CI callers who use PATs). The
 * middleware is permissive here — no token id, no rate limit —
 * because the alternative (rate-limit-by-IP) crosses into a different
 * threat model and risks rate-limiting legitimate web sessions
 * sharing an egress IP.
 */
import type { Request, Response, NextFunction } from 'express'

/**
 * Build a per-token RPM rate limit middleware.
 *
 * @param limit — max requests per token per minute. A non-positive
 *   value disables the limiter (every request passes). Use this
 *   shape to honor an env var that has been intentionally turned
 *   off, rather than crashing the server with a misconfiguration.
 * @param now — clock injection for tests. Defaults to `Date.now`.
 */
export function buildPerTokenRpmLimiter(
  limit: number,
  now: () => number = Date.now,
): (req: Request, res: Response, next: NextFunction) => void {
  // Disabled mode — return a no-op middleware. Cheaper than running
  // the increment + compare on every request when the operator has
  // turned the limiter off via `MAX_PIPELINE_API_RPM=0`.
  if (!Number.isFinite(limit) || limit <= 0) {
    return (_req, _res, next) => next()
  }

  // counters[`${tokenId}:${windowEpochMinute}`] → count so far in
  // that window. Fixed-window semantics; see file header.
  const counters = new Map<string, number>()
  const WINDOW_MS = 60_000

  function maybeEvict(currentWindow: number): void {
    if (counters.size <= 10_000) return
    // Drop every entry whose window is older than the current one.
    // The key encodes the window, so we can compare cheaply without
    // a parallel timestamp map.
    for (const key of counters.keys()) {
      // Key shape is `${tokenId}:${windowEpochMinute}`; pull the
      // window off the end. `lastIndexOf(':')` is robust to token ids
      // that contain colons.
      const sep = key.lastIndexOf(':')
      if (sep < 0) continue
      const w = Number(key.slice(sep + 1))
      if (Number.isFinite(w) && w < currentWindow) counters.delete(key)
    }
  }

  return function perTokenRpmLimiter(
    req: Request,
    res: Response,
    next: NextFunction,
  ): void {
    const tokenId = req._apiKeyId
    if (!tokenId) {
      // No token id → permissive. See "Anonymous traffic" in the
      // file header for the rationale.
      next()
      return
    }

    const nowMs = now()
    const windowEpochMinute = Math.floor(nowMs / WINDOW_MS)
    const key = `${tokenId}:${windowEpochMinute}`
    const current = (counters.get(key) ?? 0) + 1
    counters.set(key, current)
    maybeEvict(windowEpochMinute)

    if (current > limit) {
      // Seconds until the window resets. Clients honoring
      // `Retry-After` will back off; clients that don't will burn
      // 429s until the next minute boundary.
      const resetMs = (windowEpochMinute + 1) * WINDOW_MS - nowMs
      const retryAfterSec = Math.max(1, Math.ceil(resetMs / 1000))
      res.setHeader('Retry-After', String(retryAfterSec))
      res.status(429).json({
        error: 'Rate limit exceeded',
        limit,
        windowSeconds: 60,
        retryAfterSeconds: retryAfterSec,
      })
      return
    }
    next()
  }
}

/**
 * Read the `MAX_PIPELINE_API_RPM` env var (default 30). Non-numeric or
 * negative values fall back to the default with a stderr warning so
 * boot doesn't silently expose an un-rate-limited endpoint. Operators
 * who want the limiter OFF set the var to `0` — which the builder
 * above honors by returning a no-op middleware.
 *
 * Documented in `.env.example` (see `MAX_PIPELINE_API_RPM`). Our hosted
 * servers' settings are copied from `.env.example` by hand, so a knob
 * missing from it is one nobody carries across.
 */
export const DEFAULT_PIPELINE_API_RPM = 30

export function readPipelineApiRpm(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MAX_PIPELINE_API_RPM
  if (raw === undefined || raw === '') return DEFAULT_PIPELINE_API_RPM
  // Allow explicit `0` (disabled). Reject NaN / negative; treat both
  // as "operator typo" and fall back to default.
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) {
    console.warn(
      `[perTokenRpmLimiter] MAX_PIPELINE_API_RPM='${raw}' is not a non-negative number — ` +
      `falling back to default ${DEFAULT_PIPELINE_API_RPM}`,
    )
    return DEFAULT_PIPELINE_API_RPM
  }
  return n
}
