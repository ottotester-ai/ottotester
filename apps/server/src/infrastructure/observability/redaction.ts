/**
 * PII redaction — vendor-agnostic bearer-token registry and masking
 * helper. Lives outside `langfuse.ts` so Phoenix (and any future
 * observability backend) can reuse the same redaction set.
 *
 * The registry is a process-wide ref-counted set of strings that
 * appear in run-time credentials (login bearers, cookies, etc.). The
 * orchestrator calls `registerActiveBearers` at run start and disposes
 * at run end; while a bearer is in the set, any string field of any
 * payload passed to `maskRecursive` is rewritten to `[REDACTED]`.
 *
 * Ref-counting matters because two concurrent runs may share a bearer
 * (same Login.gov account across variants, etc.); the bearer stays
 * masked until every registering run has disposed.
 *
 * Strings shorter than 4 characters are skipped — too short to be a
 * real secret and too prone to false-positive matches.
 *
 * Usage:
 *   - Langfuse impl: passes `({ data }) => maskRecursive(data)` as the
 *     SDK's `mask` option, so every event payload is scrubbed before
 *     send.
 *   - Phoenix impl (Phase 1): registers an OTel `SpanProcessor` that
 *     calls `maskRecursive` on span attributes before export, since
 *     Phoenix has no SDK-level mask hook.
 */

import { sanitizeBearers } from '@server/infrastructure/crypto/sanitizeBearers.js'

const ACTIVE_BEARERS = new Map<string, number>()

/**
 * `text` with every secret of a running run masked as `***`, the run log's
 * own mask (`sanitizeBearers`). For text that is cut to a length before
 * the run log masks it, such as a test's error or a supplier's message:
 * masking first means a cut can never leave the start of a secret showing.
 * It masks every running run's secrets, not only the run the text came
 * from, which can only mask more. Secrets shorter than 4 characters are
 * not in the set (`registerActiveBearers`); the run log still masks them
 * after the cut.
 */
export function maskActiveSecrets(text: string): string {
  if (!text || ACTIVE_BEARERS.size === 0) return text
  return sanitizeBearers(text, [...ACTIVE_BEARERS.keys()])
}

/**
 * Add `bearers` to the active redaction set and return a disposer.
 * Strings shorter than 4 chars are skipped (high false-positive rate
 * with no real security benefit). The disposer is idempotent w.r.t.
 * the strings the caller originally registered — calling it twice
 * does not over-decrement.
 */
export function registerActiveBearers(
  bearers: readonly string[],
): () => void {
  const added: string[] = []
  for (const b of bearers) {
    if (typeof b !== 'string' || b.length < 4) continue
    ACTIVE_BEARERS.set(b, (ACTIVE_BEARERS.get(b) ?? 0) + 1)
    added.push(b)
  }
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    for (const b of added) {
      const next = (ACTIVE_BEARERS.get(b) ?? 0) - 1
      if (next <= 0) ACTIVE_BEARERS.delete(b)
      else ACTIVE_BEARERS.set(b, next)
    }
  }
}

/**
 * Run `work` with `values` registered for masking, and dispose them after,
 * whatever happens. For code that saves text outside a run, which has no
 * run to register its secrets: the repair script that audits unscored
 * scripts registers the variant's secret values this way, so the review it
 * saves is masked as an in-run one is.
 */
export async function withRegisteredSecrets<T>(values: readonly string[], work: () => Promise<T>): Promise<T> {
  const dispose = registerActiveBearers(values)
  try {
    return await work()
  } finally {
    dispose()
  }
}

/**
 * Recursively walk `value` and replace every occurrence of any
 * currently-registered bearer with `[REDACTED]`. Returns a new value
 * tree (does not mutate input).
 *
 * Non-string scalars pass through unchanged. Arrays and plain objects
 * are recursed into; class instances are treated as plain objects
 * (this is what observability backends end up serializing them as
 * anyway).
 */
export function maskRecursive(value: unknown): unknown {
  if (typeof value === 'string') {
    if (ACTIVE_BEARERS.size === 0) return value
    let result = value
    for (const b of ACTIVE_BEARERS.keys()) {
      if (result.includes(b)) result = result.split(b).join('[REDACTED]')
    }
    return result
  }
  if (Array.isArray(value)) return value.map(maskRecursive)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = maskRecursive(v)
    }
    return out
  }
  return value
}
