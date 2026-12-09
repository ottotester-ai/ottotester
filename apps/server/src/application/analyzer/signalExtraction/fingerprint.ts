/**
 * Fingerprint composition for the 5F signal extractor.
 *
 * The fingerprint is the deduplication key — two failures
 * representing the same underlying pattern MUST produce the
 * same fingerprint, and two failures representing different
 * patterns MUST NOT. Stability across cosmetic wording drift is
 * the hardest property to guarantee, because real-world error
 * strings vary across server versions, locales, and clients
 * even when the root cause is identical.
 *
 * ## Pieces of the fingerprint
 *
 *   `hash(variantId, entity, state, failureType, normalizedError, targetAction)`
 *
 * - `variantId` — scope is always per-variant; cross-variant
 *   matching is explicitly out of scope for v1.
 * - `entity`, `state`, `targetAction` — structured triage axes.
 *   When present, they bind the fingerprint to a specific app
 *   concern (`order:paid:checkout`); when absent, they degrade
 *   gracefully (empty strings hashed alongside the rest).
 * - `failureType` — a coarse bucket derived from `errorText`
 *   (`duplicate-key`, `unique-conflict`, `auth-rejected`,
 *   `validation`, `generic`). Captures "what KIND of failure
 *   this is" so 409s on different endpoints don't collapse
 *   into one fingerprint.
 * - `normalizedError` — the error text reduced to its
 *   identifier-stripped, lowercased, whitespace-normalized
 *   skeleton. The hardest part to get right; see
 *   `normalizeError` below.
 *
 * ## Stability vs precision tradeoff
 *
 * Aggressive normalization → high stability (same pattern across
 * wording variants) but risks collapsing distinct bugs.
 * Conservative normalization → high precision (one fingerprint
 * per distinct error) but misses related failures.
 *
 * The chosen balance: drop variable identifiers (UUIDs, hex
 * tokens, decimal numbers, timestamps), collapse whitespace,
 * lowercase, then truncate to the first 240 chars. That keeps
 * the boilerplate ("expected to be visible", "received 409")
 * intact while eliminating instance-specific noise.
 */

import { createHash } from 'crypto'
import { logRunLine, type RunLog } from '@server/application/pipeline/runLogLines.js'

/** Coarse failure-type bucket for the fingerprint. Computed
 * from regex sniffing of the error text. Keep the buckets
 * deliberately few — too granular and the fingerprint becomes
 * brittle. */
export type FailureType =
  | 'duplicate-key'
  | 'unique-conflict'
  | 'auth-rejected'
  | 'validation'
  | 'rate-limited'
  | 'not-found'
  | 'server-error'
  | 'generic'

interface FailureTypeRule {
  type: FailureType
  patterns: RegExp[]
}

/** The wording a site shows a person when it rate-limits them, such as
 * USPTO's "There are too many requests in your user session". Named so
 * the page-snapshot check below reads the same words the `rate-limited`
 * bucket does. */
const TOO_MANY_REQUESTS = /\bToo Many Requests\b/i

/** Ordered list — first match wins. Order matters: place
 * more specific buckets above general ones. */
const FAILURE_TYPE_RULES: FailureTypeRule[] = [
  {
    type: 'duplicate-key',
    patterns: [
      /\bE11000\b/,
      /violates?\s+unique\s+constraint/i,
      /\bduplicate\s+(key|entry|email|username|record)\b/i,
    ],
  },
  {
    type: 'unique-conflict',
    patterns: [
      /\balready\s+(exists?|subscribed|registered|taken|in\s+use)\b/i,
      /\b(username|email|name|code|handle|alias|address)\s+(?:is\s+)?(?:already\s+)?taken\b/i,
      /\b409\b/,
      /\bConflict\b/i,
    ],
  },
  {
    type: 'auth-rejected',
    patterns: [
      /\b401\b/,
      /\b403\b/,
      /\bUnauthorized\b/i,
      /\bForbidden\b/i,
      /invalid\s+(credentials|password|token)/i,
    ],
  },
  {
    type: 'rate-limited',
    patterns: [
      /\b429\b/,
      TOO_MANY_REQUESTS,
      /\brate[- ]limit/i,
    ],
  },
  {
    type: 'not-found',
    patterns: [
      /\b404\b/,
      /\bNot Found\b/i,
    ],
  },
  {
    type: 'validation',
    patterns: [
      /\b422\b/,
      /\bUnprocessable\b/i,
      /validation\s+(failed|error)/i,
      /invalid\s+(input|value|format)/i,
    ],
  },
  {
    type: 'server-error',
    patterns: [
      /\b5\d{2}\b/, // 500/502/503/504
      /Internal\s+Server\s+Error/i,
    ],
  },
]

/** Classify an error text into a `FailureType`. Order-sensitive —
 * the first matching rule wins, so most-specific patterns come
 * first in `FAILURE_TYPE_RULES`. Returns `'generic'` when nothing
 * matches; that's the catch-all bucket. */
export function classifyFailureType(errorText: string): FailureType {
  for (const rule of FAILURE_TYPE_RULES) {
    if (rule.patterns.some(p => p.test(errorText))) {
      return rule.type
    }
  }
  return 'generic'
}

/** What a failed test carries that can show the site rate-limited it.
 * Structural, so the hint path's failure items fit without this module
 * knowing their type. */
export interface RateLimitEvidence {
  error: string
  context?: string
  pageSnapshot?: string
  networkLog?: { entries: ReadonlyArray<{ status?: number }> }
}

const RATE_LIMIT_PATTERNS = FAILURE_TYPE_RULES.find((r) => r.type === 'rate-limited')!.patterns

/** Whether a failed test was the site under test rate-limiting the run,
 * rather than anything about the app or the test.
 *
 * - The error and its context are read against the `rate-limited`
 *   bucket's own patterns. Not through `classifyFailureType`: that
 *   returns the first bucket that matches, so an error that also says
 *   "403" would read as `auth-rejected`.
 * - The page snapshot counts only the "too many requests" wording. It is
 *   the whole page, so a bare 429 can be part of a number on it (a
 *   patent number, a count), and "rate limit" can be page content.
 * - The network log counts a response with status 429.
 *
 * Read after the failure's evidence is loaded, since the snapshot and
 * the network log arrive with it. */
export function isRateLimitedFailure(failure: RateLimitEvidence): boolean {
  const text = `${failure.error}\n${failure.context ?? ''}`
  if (RATE_LIMIT_PATTERNS.some((p) => p.test(text))) return true
  if (failure.pageSnapshot && TOO_MANY_REQUESTS.test(failure.pageSnapshot)) return true
  return (failure.networkLog?.entries ?? []).some((e) => e.status === 429)
}

/** The failures the hint extractor should learn from: every one except
 * those where the site rate-limited the run. A rate limit is about the
 * run's pacing, not about how to write the test, and a hint learned from
 * one would tell every later run to check for an alert that isn't there.
 * Each test skipped is named once in the run log, with the setting that
 * fixes it. */
export function dropRateLimitedFailures<T extends RateLimitEvidence & { testName?: string }>(
  failures: T[],
  log: RunLog,
  stage: 'write' | 'finish',
): T[] {
  const named = new Set<string>()
  const kept: T[] = []
  for (const failure of failures) {
    if (!isRateLimitedFailure(failure)) {
      kept.push(failure)
      continue
    }
    const test = failure.testName ?? ''
    if (named.has(test)) continue
    named.add(test)
    logRunLine(log, 'warn', {
      stage, result: 'skipped', ...(test ? { test } : {}),
      said: ['the site answered "too many requests" during it, so no Agent Memory note was saved from it', 'if this keeps happening, raise "Pause between test steps" in the run settings'],
    })
  }
  return kept
}

/** Strip instance-specific noise from an error message so two
 * failures of the same pattern produce the same normalized
 * string. Steps applied in order:
 *
 *   1. Lowercase — case differences are noise.
 *   2. Strip UUIDs (8-4-4-4-12 hex).
 *   3. Strip long hex tokens (≥16 hex chars — covers session ids,
 *      api keys, etc.) and shorter hex tokens that look
 *      identifier-shaped (8+ chars, alphanumeric mix).
 *   4. Strip ISO-8601 timestamps.
 *   5. Strip decimal numbers >= 4 digits (preserves "404" /
 *      "409" status codes, strips "1700000000000" timestamps and
 *      "1234567" ids). Short numbers stay because they often
 *      carry signal — "expected length 5".
 *   6. Strip URL paths after the host (path-specific values like
 *      `/orders/123` would otherwise differ run to run).
 *   7. Collapse whitespace runs to single space.
 *   8. Trim and truncate to 240 chars (covers most error
 *      boilerplate without retaining a stack trace's variation).
 *
 * The order matters — lowercasing first means later regex
 * patterns can use case-insensitive matching without flag
 * overhead. */
export function normalizeError(errorText: string): string {
  let s = errorText.toLowerCase()
  // 1. UUIDs
  s = s.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, '<uuid>')
  // 2. Long hex tokens (16+) — session ids, api keys, tx hashes.
  s = s.replace(/\b[0-9a-f]{16,}\b/g, '<hextoken>')
  // 3. Identifier-shaped alphanumeric mix (8+ chars, has digit AND
  //    letter). Excludes common English words by requiring at least
  //    one digit.
  s = s.replace(/\b(?=[a-z0-9]*\d)(?=[a-z0-9]*[a-z])[a-z0-9]{8,}\b/g, '<id>')
  // 4. ISO-8601 timestamps
  s = s.replace(/\b\d{4}-\d{2}-\d{2}t\d{2}:\d{2}:\d{2}(\.\d+)?(z|[+-]\d{2}:?\d{2})?\b/g, '<ts>')
  // 5. Large decimal numbers (4+ digits). Short numbers (HTTP
  //    status codes, small counts) preserved.
  s = s.replace(/\b\d{4,}\b/g, '<num>')
  // 6. URL paths after host. Match http(s)://host/<path>
  s = s.replace(/(https?:\/\/[^/\s]+)\/\S*/g, '$1/<path>')
  // 7. Whitespace collapse
  s = s.replace(/\s+/g, ' ').trim()
  // 8. Truncate
  if (s.length > 240) s = s.slice(0, 240)
  return s
}

/** Compose the fingerprint hash. SHA-256 truncated to 16 hex
 * chars — that's 64 bits of entropy, ample for the dedup-key
 * role at our scale and short enough to read in logs. */
export function computeFingerprint(input: {
  variantId: string
  entity?: string
  state?: string
  targetAction?: string
  errorText: string
}): string {
  const failureType = classifyFailureType(input.errorText)
  const normalizedError = normalizeError(input.errorText)
  // Join with a delimiter that can't appear in any of the parts
  // (newline + null byte). Keeps the hash stable against parts
  // that happen to contain colons or pipes.
  const SEP = '\n\0'
  const payload = [
    input.variantId,
    input.entity ?? '',
    input.state ?? '',
    failureType,
    normalizedError,
    input.targetAction ?? '',
  ].join(SEP)
  return createHash('sha256').update(payload).digest('hex').slice(0, 16)
}

/** Compose just the normalized error — exported separately
 * because the StateSignal carries it for Stage 2's prompt, and
 * tests need to assert normalization independent of the hash. */
export function fingerprintComponents(input: {
  variantId: string
  entity?: string
  state?: string
  targetAction?: string
  errorText: string
}): {
  fingerprint: string
  failureType: FailureType
  normalizedError: string
} {
  return {
    fingerprint: computeFingerprint(input),
    failureType: classifyFailureType(input.errorText),
    normalizedError: normalizeError(input.errorText),
  }
}
