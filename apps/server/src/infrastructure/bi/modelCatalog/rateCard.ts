/**
 * Upstream model-pricing refresh.
 *
 * Fetches the upstream LiteLLM rate-card JSON and holds the swing guard
 * that decides whether a proposed rate is a real price move or a dropped
 * decimal. The sequence around it — convert, write, stamp — belongs to the
 * shared runner in `./refresh.ts`; this file is one source's half
 * of it, reached through its entry in `./sources.ts`.
 *
 * Two consumers:
 *   - The in-app scheduled task (`application/scheduling/
 *     modelPricingRefresh.ts`) calls `refreshModelPricingFromUpstreamSource`
 *     on a daily tick. It writes straight to *this environment's* Mongo
 *     — no GitHub Actions, no seed-file PR.
 *   - The manual bootstrap-refresh script
 *     (`scripts/refreshPricingSeedFile.ts`) calls
 *     `fetchUpstreamRateCard` to regenerate the vendored seed file that
 *     the cold-start boot seeder reads. The seed file is no longer
 *     daily-refreshed; it is the cold-start bootstrap only.
 *
 * Vendor name (`LiteLLM`) appears here at the SDK boundary: the
 * upstream URL constant and the `litellm` `_source` string. Internal
 * abstractions stay vendor-neutral.
 *
 * Failure posture: every entry point is fail-safe. A fetch failure, a
 * parse failure, zero converted rows, or an extreme-swing detection
 * leaves the existing Mongo rates untouched and logs loudly. A refresh
 * must never break boot or the pipeline — same "warn + skip" posture
 * as the boot seeder.
 */
import type { ConvertedPricingRow, UpstreamPriceMap } from './rateCardConverter.js'

/** Upstream rate-card JSON URL. LiteLLM's community-maintained
 * `model_prices_and_context_window.json` updates ~daily and covers the
 * providers ottotester routes through (OpenAI, Anthropic, Google /
 * Vertex, OpenRouter). Pinned to `main`. */
export const UPSTREAM_URL =
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json'

/** Logger shape shared with the boot seeder and the hard-delete sweep
 * — a level + message sink the caller wires to `console` (or to a
 * spy in tests). */
export type RefreshLog = (level: 'info' | 'warn', msg: string) => void

const noopLog: RefreshLog = () => {}

/**
 * Multiplier above which a rate change is treated as structurally
 * suspect. A row whose new input/output rate is more than this many
 * times the current DB value (or less than 1/this) is the classic
 * LiteLLM unit-of-measurement regression (per-token vs per-1K, a
 * dropped exponent). 10x is wide enough that legitimate provider price
 * cuts/hikes — rarely more than ~3x — never trip it, but tight enough
 * to catch a decimal-point slip.
 */
export const EXTREME_SWING_MULTIPLIER = 10

/** One flagged extreme swing, surfaced for logging. */
export interface PricingSwing {
  namePattern: string
  /** Which rate field swung — input or output cost. */
  field: 'input' | 'output'
  /** Current value in `bi.modelPricing` (cents per 1M tokens). */
  current: number
  /** Proposed upstream value (cents per 1M tokens). */
  proposed: number
  /** `proposed / current`, rounded to 1 decimal for the log line. */
  ratio: number
}

/** Minimal current-rate shape the swing detector compares against —
 * just the identity + the two rate fields. Decouples the pure detector
 * from the full `IModelPricing` Mongoose document. */
export interface CurrentRate {
  namePattern: string
  provider: string | null
  inputCentsPer1M: number
  outputCentsPer1M: number
}

/**
 * Pure sanity guard — detect rates that swing more than
 * `EXTREME_SWING_MULTIPLIER`x versus the current DB value.
 *
 * For each proposed row that has a matching current row (same
 * `namePattern`, `provider: null` — the upstream rows are always
 * any-provider), compares both `inputCentsPer1M` and `outputCentsPer1M`.
 * A swing is flagged when `proposed / current` is `> multiplier` or
 * `< 1/multiplier`.
 *
 * Edge cases:
 *   - A proposed row with no current match is NOT a swing — it's a new
 *     model, and a brand-new row has nothing to swing against.
 *   - `current === 0` is excluded: any non-zero proposed value divided
 *     by zero is infinite, which would flag every newly-priced
 *     discovery placeholder. `0 → 0` is also not a swing.
 *   - `proposed === 0` against a non-zero current IS flagged — a model
 *     going free overnight is exactly the structural regression worth
 *     catching.
 *
 * Pure: no I/O, no DB. Unit-tested directly.
 */
export function detectExtremeSwings(
  proposed: readonly ConvertedPricingRow[],
  current: readonly CurrentRate[],
  multiplier: number = EXTREME_SWING_MULTIPLIER,
): PricingSwing[] {
  // Index current rows by namePattern for the any-provider (provider:
  // null) rows — the converter only ever emits any-provider rows, so
  // that is the only scope we compare against.
  const byPattern = new Map<string, CurrentRate>()
  for (const row of current) {
    if (row.provider === null) byPattern.set(row.namePattern, row)
  }

  const swings: PricingSwing[] = []
  const check = (
    namePattern: string,
    field: 'input' | 'output',
    currentValue: number,
    proposedValue: number,
  ): void => {
    // Nothing to compare against a zero baseline — see doc comment.
    if (currentValue <= 0) return
    const ratio = proposedValue / currentValue
    if (ratio > multiplier || ratio < 1 / multiplier) {
      swings.push({
        namePattern,
        field,
        current: currentValue,
        proposed: proposedValue,
        ratio: Math.round(ratio * 10) / 10,
      })
    }
  }

  for (const row of proposed) {
    const existing = byPattern.get(row.namePattern)
    if (!existing) continue
    check(row.namePattern, 'input', existing.inputCentsPer1M, row.inputCentsPer1M)
    check(row.namePattern, 'output', existing.outputCentsPer1M, row.outputCentsPer1M)
  }
  return swings
}

/** Wall-clock cap on the upstream fetch. Without it a stalled TCP
 * connection to GitHub raw would hang the scheduled job with its
 * `running` guard still set, blocking every later refresh until a
 * process restart. */
const UPSTREAM_FETCH_TIMEOUT_MS = 20_000

/**
 * Fetch + parse the upstream rate-card JSON. Throws on any failure
 * (network error, fetch timeout, non-2xx, malformed JSON, non-object
 * root) — the caller is responsible for the fail-safe warn-and-skip
 * wrapping.
 *
 * Extracted from the former CI refresh script so the scheduled task
 * and the manual seed-file script share one fetch path.
 */
export async function fetchUpstreamRateCard(): Promise<UpstreamPriceMap> {
  let res: Response
  try {
    res = await fetch(UPSTREAM_URL, {
      headers: { 'User-Agent': 'ottotester-refresh-model-pricing/1.0' },
      // Bounded timeout — `AbortSignal.timeout` aborts the fetch (and
      // rejects this promise) if upstream stalls; self-clearing, no
      // timer to tidy up.
      signal: AbortSignal.timeout(UPSTREAM_FETCH_TIMEOUT_MS),
    })
  } catch (err) {
    // Self-prefix the network / timeout failure, so every throw from this
    // function already says which fetch failed. The shared runner uses the
    // message verbatim; before it, the caller added this prefix,
    // which meant a raw network error reached the outcome unlabeled if
    // any other caller forgot.
    throw new Error(`upstream fetch failed: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (!res.ok) {
    throw new Error(`upstream fetch failed: HTTP ${res.status} ${res.statusText}`)
  }
  const body = await res.text()
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch (err) {
    throw new Error(
      `Upstream JSON parse failed: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Upstream JSON root is not an object')
  }
  return parsed as UpstreamPriceMap
}

/** Outcome of one `refreshModelPricingFromUpstreamSource` run. */
/**
 * What the retirement reconcile did, distinct from the price upsert.
 *
 * Separate from `RefreshOutcome.status` on purpose. A pass can apply every
 * price and still decline to retire anything, and the caller needs to tell
 * those apart: `'aborted'` means the circuit breaker fired and NO counter
 * advanced, which is a different operational signal from a quiet pass that
 * simply had nothing to retire.
 */
export interface RetirementOutcome {
  status: 'reconciled' | 'aborted'
  /** How many rows the pass identified as retirable — reported even when
   * aborted, since that number is the reason it aborted. */
  wouldRetire: number
  retired: number
  restored: number
}

/**
 * The supplier refused the install's key (401 or 403).
 *
 * Its own type because it means something different from a supplier that
 * could not be reached: a host that is down will answer tomorrow, a rejected
 * key will not until somebody changes it. The availability check treats the
 * supplier as not set up on this one, and only this one.
 */
export class KeyRejectedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'KeyRejectedError'
  }
}

export interface RefreshOutcome {
  /** `'applied'` — rows were upserted (some may have been stashed as
   * pending swings; the count is in `pending`). `'skipped'` — fetch
   * or convert failed and the existing rates stand. `'not-applicable'`
   * — this source does not apply to this install and nothing was
   * attempted.
   *
   * The third state exists because the first two cannot say it. An
   * install with no OttoCloud account is not failing, so `skipped` would
   * warn daily about a thing that was never wrong; and nothing was
   * fetched, so `applied` would claim a refresh that did not happen and
   * make the job metrics report a healthy source that read nothing.
   *
   * `'failed'` — the catalog could not be fetched at all: unreachable, a
   * rejected key, an error status. Existing rates stand, as on a skip, but
   * the run is recorded as failed so an operator sees it. Reported as a
   * skip it read as a healthy day for weeks on an install whose gateway
   * address pointed nowhere. */
  status: 'applied' | 'skipped' | 'not-applicable' | 'failed'
  /** Reason for a `'skipped'` or `'not-applicable'` outcome. Undefined
   * when `status === 'applied'`. */
  reason?: string
  /** Counts from the upsert pass — all zero on a skip. */
  inserted: number
  updated: number
  /** Rows the upsert path left alone: a discovery placeholder, or a row
   * belonging to the other source. */
  preserved: number
  failed: number
  /** What the retirement reconcile did. Absent on a skipped refresh
   * and on the LiteLLM path, which has no retirement step. */
  retirement?: RetirementOutcome
  /** Count of rows whose proposed rate swung beyond the guard threshold
   * and were stashed as pending for admin review. Live rates
   * for those rows were NOT changed by the refresh. */
  pending: number
  /** Extreme swings the guard detected this refresh. A non-empty list
   * used to imply a `'skipped'` outcome; now each swing is stashed as
   * pending and `status` stays `'applied'`. */
  swings: PricingSwing[]
}
