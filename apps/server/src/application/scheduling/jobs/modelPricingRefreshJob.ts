/**
 * One scheduled job per model catalog, registered from the source table.
 *
 * **Two rows, one file.** Each catalog gets its own catalog row so an
 * operator can pause or run one without touching the other, and so one
 * upstream being down does not stop the other refreshing. The rows used to
 * come from two hand-written job files that differed only in which refresh
 * they called, and a third supplier meant writing a third. Now they are
 * `CATALOG_SOURCES`.
 *
 * **The `jobId` values are unchanged and must stay that way.** Operators
 * have schedule edits attached to those keys, so renaming would orphan
 * them. They live on the source entry, which is data. `bootOrdering.test.ts`
 * asserts one of them is registered, and that test passing untouched is the
 * check on this.
 *
 * **Thin wrapper.** The fetch, convert, guard, write and stamp sequence
 * lives in `runModelPricingRefresh`, which delegates to the runner in
 * `infrastructure/bi/modelCatalog/`. This file owns only registration.
 *
 * **`code-owned-schedule`.** The daily cadence is coupled to each
 * upstream's publish window; operators should SEE it (last-run, next-run,
 * pause, run-now) but not retime it.
 *
 * **Env knobs become seeds.** `MODEL_PRICING_REFRESH_CRON` and
 * `MODEL_PRICING_REFRESH_ENABLED` seed both rows, exactly as before: the
 * cron via `resolveRefreshCron` (which falls back on a bad expression), and
 * `=false` seeding a disabled row. Both apply only when a row is first
 * created; once it exists the operator owns its status and a re-seed never
 * clobbers it.
 *
 * **Skip vs success.** `runModelPricingRefresh` returns a status, so a
 * tripped swing guard surfaces as a genuine skip in the run metrics rather
 * than a misleading success. An unexpected, swallowed failure is re-thrown
 * so the run row records `failed`.
 */
import { registerJob } from '../jobRegistry.js'
import { CATALOG_SOURCES, offUntilKey, supplierListingEnabled } from '@server/infrastructure/bi/index.js'
import {
  runModelPricingRefresh,
  runCommunityDetailsRefresh,
  COMMUNITY_DETAILS_JOB_ID,
  runSupplierListing,
  listingSuppliers,
  listingJobId,
  resolveRefreshCron,
} from '@server/application/scheduling/modelPricingRefresh.js'
import { supplierDisplayName } from '@server/infrastructure/llm/modelClients.js'

// Resolved once and shared. Both rows have always run on the same cadence
// from the same env var, and calling the resolver per row would repeat its
// invalid-expression warning once per catalog for a single typo.
const defaultCron = resolveRefreshCron()

for (const source of CATALOG_SOURCES) {
  registerJob({
    jobId: source.jobId,
    displayName: source.jobDisplayName,
    description: source.jobDescription,
    defaultCron,
    defaultTimezone: 'UTC',
    // Daily fetch plus a per-row upsert across the full catalog (~340 rows
    // on the larger one). 5 minutes is generous headroom for a slow
    // response.
    maxDurationSec: 300,
    editPolicy: 'code-owned-schedule',
    defaultStatus:
      process.env.MODEL_PRICING_REFRESH_ENABLED === 'false' ? 'disabled' : 'active',
    // Off while the source does not apply, in the source's own words. The
    // run's "not applicable" outcome below stays for a run already under way
    // when that changes.
    whenOff: () => (source.enabled && !source.enabled() ? (source.whenOff?.() ?? null) : null),
    run: async (ctx) => {
      const outcome = await runModelPricingRefresh(ctx.log, source.id)
      if (outcome.status === 'failed') {
        // The refresh is fail-safe (existing rates stand), but a swallowed
        // unexpected error still deserves a durable failed run row. Throw
        // so the runner records it and routes the failure alert.
        throw new Error(outcome.reason ?? `${source.jobDisplayName} failed unexpectedly.`)
      }
      return {
        metrics: {
          status: outcome.status,
          // A tripped swing guard is an explicit skip, not a silent
          // success.
          skipped: outcome.status === 'skipped',
          // A source that does not apply to this install is recorded
          // separately from a skip. Both did no work, and only
          // one of them is worth an operator's attention: a skip means
          // something went wrong today, this means the source was never
          // meant to run here. Folding them together would put a daily
          // "skipped" on every install without an OttoCloud account.
          notApplicable: outcome.status === 'not-applicable',
          ...(outcome.reason ? { reason: outcome.reason } : {}),
        },
      }
    },
  })
}

// One listing job per supplier that lists its own models (OpenAI,
// Anthropic, Google and OpenRouter today). These read which models this
// install's key can reach and never touch a price, so each is its own row:
// one supplier being down, or having no key, must not stop another's
// listing. A supplier with no key reads Off until its key is set.
for (const supplier of listingSuppliers()) {
  const name = supplierDisplayName(supplier)
  registerJob({
    jobId: listingJobId(supplier),
    displayName: `${name} model list`,
    description:
      `Checks which ${name} models this install's key can use, each day, so the model picker offers only those. Does nothing on an install with no ${name} key. Prices are not changed.`,
    defaultCron,
    defaultTimezone: 'UTC',
    maxDurationSec: 120,
    editPolicy: 'code-owned-schedule',
    defaultStatus:
      process.env.MODEL_PRICING_REFRESH_ENABLED === 'false' ? 'disabled' : 'active',
    whenOff: () => (supplierListingEnabled(supplier) ? null : offUntilKey([supplier])),
    run: async (ctx) => {
      const outcome = await runSupplierListing(supplier, ctx.log)
      if (outcome.status === 'failed') {
        throw new Error(outcome.reason ?? `${name} model list failed.`)
      }
      return {
        metrics: {
          status: outcome.status,
          notApplicable: outcome.status === 'not-applicable',
          ...(outcome.reason ? { reason: outcome.reason } : {}),
        },
      }
    },
  })
}

// The community details job. Its own row, because it owns no prices and a
// bad day at the community list must not hold up a price refresh.
registerJob({
  jobId: COMMUNITY_DETAILS_JOB_ID,
  displayName: 'Model details refresh',
  description:
    'Fills in what models can do (tool use, reasoning, reading images, context size) from the public models.dev list each day, where the price lists leave it unknown. Never changes a price or adds a model.',
  defaultCron,
  defaultTimezone: 'UTC',
  maxDurationSec: 300,
  editPolicy: 'code-owned-schedule',
  defaultStatus:
    process.env.MODEL_PRICING_REFRESH_ENABLED === 'false' ? 'disabled' : 'active',
  run: async (ctx) => {
    const outcome = await runCommunityDetailsRefresh(ctx.log)
    if (outcome.status === 'failed') {
      throw new Error(outcome.reason ?? 'Model details refresh failed.')
    }
    return {
      ...(outcome.changed !== undefined ? { rowsTouched: outcome.changed } : {}),
      metrics: {
        status: outcome.status,
        skipped: outcome.status === 'skipped',
        ...(outcome.changed !== undefined ? { changed: outcome.changed } : {}),
        ...(outcome.reason ? { reason: outcome.reason } : {}),
      },
    }
  },
})
