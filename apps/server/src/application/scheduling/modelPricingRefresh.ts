/**
 * Model-pricing refresh task.
 *
 * Replaces the `Refresh model pricing seed` GitHub Actions workflow
 * with a per-environment, in-process scheduled job. On each tick it
 * fetches the upstream LiteLLM rate card, runs the converter, and
 * upserts each row into *this environment's* `bi.modelPricing` via the
 * race-safe `refreshModelPricingFromUpstream` method — preserving
 * discovery placeholders. The refresh self-
 * protects with a >10x swing guard (no human reviewer is in the loop).
 *
 * Why model-pricing refresh lives in `application/scheduling/`:
 * it is a recurring, self-protecting maintenance task — the same shape
 * as `hardDeleteSweep`. It orchestrates an `infrastructure/bi` use
 * case (`refreshModelPricingFromUpstreamSource`) on a timer; it is not
 * itself a `bi` primitive. The fetch + convert + upsert logic lives in
 * `infrastructure/bi/upstreamPricing.ts`; this file owns only the
 * schedule, the env knobs, and the boot wiring. Layering holds:
 * `application/` → `infrastructure/`.
 *
 * Schedule: a `cron`-library `CronJob` (the same library
 * `scheduling/service.ts` uses for scheduled test runs). Default
 * cadence is daily at 06:00 UTC — well after upstream's typical update
 * window. Operators tune cadence + enable/disable via env.
 *
 * Failure posture: `refreshModelPricingFromUpstreamSource` is fail-
 * safe and never throws — a bad fetch, zero rows, or a tripped swing
 * guard leaves the existing rates intact. This task additionally wraps
 * the call so an unexpected throw can never poison the scheduler.
 */
import { CronJob } from 'cron'
import { triggerRunNow } from './jobRunner.js'
import { supplierHasListing } from '@server/application/modelVerification/availability.js'
import { reloadAvailabilityAndAlert } from '@server/application/modelVerification/unavailableAlerts.js'
import { findByJobId as findScheduledJob, hasRunWithOutcome } from '@server/domain/scheduledJobs/index.js'
import {
  CATALOG_SOURCES,
  refreshCatalogSource,
  refreshCommunityDetails,
  refreshSupplierListing,
  supplierListingEnabled,
  type CatalogSourceId,
} from '@server/infrastructure/bi/index.js'
import { knownSuppliers, supplierModelList, type SupplierId } from '@server/infrastructure/llm/modelClients.js'
import { configuredSuppliers } from '@server/infrastructure/llm/supplierSettings.js'
import { invalidateModelCapabilitiesCache } from '@server/application/agents/getModelCapabilities.js'

/** Default cadence — daily at 06:00 UTC. Matches the cron the retired
 * GitHub Actions workflow used; well after LiteLLM's typical daily
 * update window. */
const DEFAULT_CRON = '0 6 * * *'

let job: CronJob | null = null

/**
 * Which sources have a pass in flight, keyed by source id.
 *
 * A map rather than one flag. Each catalog had its own module-level flag
 * before this, so a slow rate-card pass never blocked the aggregator, and
 * one wrapper serving both must keep that. The two catalogs have no reason
 * to wait for each other.
 */
const running = new Set<CatalogSourceId>()

type RefreshLog = (level: 'info' | 'warn', msg: string) => void

const defaultLog: RefreshLog = (lvl, msg) => console.log(`[modelPricingRefresh] ${lvl}: ${msg}`)

/** Resolve the cron expression from `MODEL_PRICING_REFRESH_CRON`.
 * Falls back to the daily default when unset; an invalid expression
 * also falls back rather than crashing the scheduler (a typo in an env
 * var must not break boot). Exported for unit coverage. */
export function resolveRefreshCron(log: RefreshLog = defaultLog): string {
  const raw = process.env.MODEL_PRICING_REFRESH_CRON
  if (!raw || !raw.trim()) return DEFAULT_CRON
  const expr = raw.trim()
  try {
    // Construct a stopped CronJob purely to validate the expression —
    // `cron` throws on a malformed pattern.
    new CronJob(expr, () => {}, null, false, 'UTC')
    return expr
  } catch {
    log('warn', `invalid MODEL_PRICING_REFRESH_CRON '${expr}' — falling back to default '${DEFAULT_CRON}'`)
    return DEFAULT_CRON
  }
}

/** Outcome of one `runModelPricingRefresh` invocation.
 *
 * This function used to return `void` and discard the
 * upstream `RefreshOutcome` — a tripped swing-guard looked identical
 * to a clean refresh. Now that the refresh runs through the
 * scheduled-jobs catalog, the job definition surfaces a skip in the
 * run metrics so an operator can tell "the guard held the line" from
 * "all good." The three states:
 *   - `'ok'`      — rows were upserted.
 *   - `'skipped'` — the sanity guard tripped (or fetch/convert failed,
 *     or a refresh was already running); the existing rates stand.
 *   - `'failed'`  — an UNEXPECTED throw was swallowed. The function is
 *     still fail-safe (never throws); the job definition maps this to
 *     a failed run row so the durable failure record exists. */
export interface ModelPricingRefreshResult {
  /** `not-applicable` is a fourth state, not a flavor of the other
   * three. This source does not apply to this install, so
   * nothing was attempted: `failed` and `skipped` would both raise an
   * alarm about a thing that was never wrong, and `ok` would claim a
   * refresh happened and make the job's own metrics report a healthy
   * source that fetched nothing. */
  status: 'ok' | 'partial' | 'skipped' | 'failed' | 'not-applicable'
  /** Human-readable reason for a `partial`, `skipped`, `failed` or
   * `not-applicable` outcome. */
  reason?: string
  /** Rows changed, for a pass that reports it (the community details). */
  changed?: number
}

/** Run the refresh once. Idempotent and safe to call manually (e.g.
 * from a test or an admin trigger). The `running` mutex guards against
 * a slow refresh overlapping the next tick. Never throws — returns a
 * status the caller (the scheduled-job wrapper) adapts. */
export async function runModelPricingRefresh(
  log: RefreshLog = defaultLog,
  sourceId: CatalogSourceId = 'litellm',
): Promise<ModelPricingRefreshResult> {
  if (running.has(sourceId)) {
    log('warn', 'refresh already running — skipping overlapping invocation')
    return { status: 'skipped', reason: 'A refresh was already running.' }
  }
  running.add(sourceId)
  try {
    // The runner is itself fail-safe and returns a RefreshOutcome rather
    // than throwing; the try/catch is belt-and-suspenders so an unexpected
    // throw can't poison the job.
    const outcome = await refreshCatalogSource(sourceId, log)
    // Not applicable is reported at info and as its own status.
    // Carried through here rather than folded into `skipped`, because the
    // wrapper is where the job's own record of the run is made: an
    // install with no OttoCloud account would otherwise log a warning
    // every day about a source that was never meant to run on it, which
    // is how operators learn to ignore warnings.
    if (outcome.status === 'not-applicable') {
      const reason = outcome.reason ?? 'not configured on this install'
      log('info', `refresh not applicable: ${reason}`)
      return { status: 'not-applicable', reason }
    }
    if (outcome.status === 'skipped') {
      const reason = outcome.reason ?? 'unknown reason'
      log('warn', `refresh skipped: ${reason} — existing rates stand`)
      return { status: 'skipped', reason }
    }
    // Could not fetch at all. Existing rates stand, and the run is failed
    // so the jobs list shows it instead of a quiet success.
    if (outcome.status === 'failed') {
      const reason = outcome.reason ?? 'the catalog could not be fetched'
      log('warn', `refresh failed: ${reason} — existing rates stand`)
      return { status: 'failed', reason }
    }
    // A pass that wrote most rows but failed some is `partial`, not `ok`.
    // The writes that landed stay, but a model whose row failed is still
    // unpriced, and the boot catch-up only stops retrying after an `ok`
    // run. Calling this `ok` would leave that model unpriced until the
    // next daily run, which is the gap the catch-up exists to close.
    if (outcome.status === 'applied' && outcome.failed > 0) {
      invalidateModelCapabilitiesCache()
      const reason = `${outcome.failed} price row(s) could not be written`
      log('warn', `refresh partly applied: ${reason}`)
      return { status: 'partial', reason }
    }
    // Bust the in-process capability cache after a successful pass.
    // Until this, only the admin pricing PUT invalidated, so a nightly sync
    // updated Mongo while a running process served the stale cached value
    // until restart. Tolerable when the only capability was an advisory
    // image gate; not now that a missing capability blocks a run.
    invalidateModelCapabilitiesCache()
    return { status: 'ok' }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    log('warn', `refresh threw unexpectedly: ${reason} — existing rates stand`)
    return { status: 'failed', reason }
  } finally {
    running.delete(sourceId)
    // A pass may have changed which models are listed, found a key rejected,
    // or given a model its first price. Read again so the picker and runs see
    // it now. Every source, because a price-only source can do the last one.
    // An agent whose model this makes unusable is announced to admins.
    await reloadAvailabilityAndAlert(log)
  }
}

let communityRunning = false

/** The community details job's persisted id. Data, and must not change once
 * shipped, for the same reason as the catalog job ids. */
export const COMMUNITY_DETAILS_JOB_ID = 'communityModelDetailsRefresh'

/** Fill the community details once. Never throws; a failed pass comes back
 * as `failed` for the job wrapper to record, and changes nothing. */
export async function runCommunityDetailsRefresh(
  log: RefreshLog = defaultLog,
): Promise<ModelPricingRefreshResult> {
  if (communityRunning) {
    return { status: 'skipped', reason: 'A refresh was already running.' }
  }
  communityRunning = true
  try {
    const outcome = await refreshCommunityDetails(log)
    if (outcome.status === 'failed') {
      return { status: 'failed', reason: outcome.reason ?? 'The model details list could not be read' }
    }
    // Runs read capabilities through a cache, and every catalog write must
    // drop it, or a running process keeps the old details until restart.
    invalidateModelCapabilitiesCache()
    return { status: 'ok', changed: outcome.changed }
  } catch {
    return { status: 'failed', reason: 'The model details refresh stopped unexpectedly' }
  } finally {
    communityRunning = false
  }
}

/** Suppliers that list their own models, one listing job each. */
export function listingSuppliers(): SupplierId[] {
  return knownSuppliers().filter(s => supplierModelList(s) !== undefined)
}

const listingRunning = new Set<SupplierId>()

/** Read one supplier's model list once. Never throws; a failed listing
 * comes back as `failed` for the job wrapper to record. */
export async function runSupplierListing(
  supplier: SupplierId,
  log: RefreshLog = defaultLog,
): Promise<ModelPricingRefreshResult> {
  if (listingRunning.has(supplier)) {
    return { status: 'skipped', reason: 'A listing was already running.' }
  }
  listingRunning.add(supplier)
  try {
    const outcome = await refreshSupplierListing(supplier, log)
    if (outcome.status === 'applied') return { status: 'ok' }
    return { status: outcome.status, ...(outcome.reason ? { reason: outcome.reason } : {}) }
  } catch (err) {
    return { status: 'failed', reason: err instanceof Error ? err.message : String(err) }
  } finally {
    listingRunning.delete(supplier)
    await reloadAvailabilityAndAlert(log)
  }
}

/**
 * The listing jobs to run at boot: one per set-up supplier with no listing
 * record, so a fresh install knows what it can call without waiting for the
 * next daily run.
 *
 * Read from the supplier's listing record, not from the per-model dates: a
 * listing that succeeded with nothing in it (a fresh OttoCloud account)
 * leaves no date anywhere, and must not run again on every restart. Not from
 * the job's last result either: a price job that succeeded before listings
 * were recorded has never listed. A job the operator paused is left alone.
 * Run now bypasses a pause on purpose; a restart is not an operator asking.
 *
 * Covers both kinds of listing: a supplier's own listing job, and a price
 * catalog that is also a supplier's list. Returns job ids; the caller runs
 * them through the jobs runner so each gets a run row like any other run.
 */
export async function neverListedJobIds(): Promise<string[]> {
  const setUp = new Set<string>(configuredSuppliers())
  const candidates: Array<{ jobId: string; supplier: string; applies: boolean }> = [
    ...listingSuppliers().map(s => ({
      jobId: listingJobId(s),
      supplier: s as string,
      applies: supplierListingEnabled(s),
    })),
    ...CATALOG_SOURCES.filter(src => src.listing).map(src => ({
      jobId: src.jobId,
      supplier: src.listing!.prefix.slice(0, -1),
      applies: setUp.has(src.listing!.prefix.slice(0, -1)) && (src.enabled ? src.enabled() : true),
    })),
  ]
  const out: string[] = []
  for (const c of candidates) {
    if (!c.applies || supplierHasListing(c.supplier)) continue
    const row = await findScheduledJob(c.jobId)
    if (row && row.status === 'active') out.push(c.jobId)
  }
  return out
}

/**
 * The price-only catalog jobs to run at boot: each one that applies to this
 * install, is active, and has never applied prices. Today that is the rate
 * card, where direct-key models (OpenAI, Anthropic, Google) get their prices.
 *
 * "Never applied" means no run that succeeded with outcome `ok`. The prices
 * seeded from the shipped file at first boot don't count, and neither do a
 * skip, a source that didn't apply, or a failure, so an install whose first
 * attempt failed tries again at its next start. Once one pass has applied,
 * boot leaves it to the daily run. Without this, a fresh install had no price
 * for any direct-key model newer than the shipped file until the next daily
 * run, and the server refuses to run an unpriced model.
 *
 * A paused job is left alone, as for listings: a restart is not an operator
 * asking.
 */
export async function neverAppliedPriceJobIds(): Promise<string[]> {
  const out: string[] = []
  for (const src of CATALOG_SOURCES.filter(c => !c.listing)) {
    if (src.enabled && !src.enabled()) continue
    const row = await findScheduledJob(src.jobId)
    if (!row || row.status !== 'active') continue
    if (await hasRunWithOutcome(src.jobId, 'ok')) continue
    out.push(src.jobId)
  }
  return out
}

/**
 * Catch up at boot on what a fresh install needs before its first daily run:
 * the listing job for every set-up supplier never listed, and every price job
 * that has never applied prices (see `neverAppliedPriceJobIds`).
 *
 * Through the jobs runner, not directly, so each run gets a run row and
 * cannot overlap a scheduled run of the same job. A job that cannot start
 * is logged and skipped: the daily run will do it anyway.
 */
export async function catchUpAtBoot(log: RefreshLog = defaultLog): Promise<void> {
  if (process.env.MODEL_PRICING_REFRESH_ENABLED === 'false') return
  const listings = await neverListedJobIds()
  const prices = await neverAppliedPriceJobIds()
  for (const jobId of [...listings, ...prices]) {
    try {
      await triggerRunNow(jobId)
      log('info', listings.includes(jobId) ? `listing models at boot: ${jobId}` : `refreshing prices at boot: ${jobId}`)
    } catch (err) {
      log('warn', `could not start ${jobId} at boot: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}

/** The job that lists a supplier's models, of either kind, or undefined
 * for a supplier nothing lists. For the Models screen's List now. */
export function listingJobIdFor(supplier: SupplierId): string | undefined {
  if (supplierModelList(supplier)) return listingJobId(supplier)
  return CATALOG_SOURCES.find(src => src.listing?.prefix === `${supplier}:`)?.jobId
}

/** A supplier listing job's persisted id. Data, and must not change once
 * shipped, for the same reason as the catalog job ids. */
export function listingJobId(supplier: SupplierId): string {
  return `${supplier}ModelList`
}

/**
 * Start the recurring refresh job. Idempotent — calling twice is a
 * no-op. Disabled via `MODEL_PRICING_REFRESH_ENABLED=false` (the job
 * simply isn't scheduled; `runModelPricingRefresh` can still be driven
 * directly by tests). Positive-default naming per the repo's env-flag
 * convention.
 */
export function startModelPricingRefresh(log: RefreshLog = defaultLog): void {
  if (job) return
  if (process.env.MODEL_PRICING_REFRESH_ENABLED === 'false') {
    log('info', 'disabled via MODEL_PRICING_REFRESH_ENABLED=false — not scheduled')
    return
  }
  const cronExpression = resolveRefreshCron(log)
  // `cron` interprets the expression in UTC here (5th constructor arg).
  // No boot-time catch-up: a missed day is self-correcting — the next
  // tick fetches the latest upstream snapshot regardless.
  job = new CronJob(
    cronExpression,
    () => { void runModelPricingRefresh(log) },
    null,
    true, // start the scheduler (first run is the next cron tick, not on boot)
    'UTC',
  )
  log('info', `started; refreshing bi.modelPricing on cron '${cronExpression}' (UTC)`)
}

/** Test-only: stop the job so a test process exits cleanly. */
export function stopModelPricingRefresh(): void {
  if (job) {
    job.stop()
    job = null
  }
}
