/**
 * OpenRouter model-pricing refresh.
 *
 * Fetches OpenRouter's `GET /api/v1/models` payload, runs the pure
 * `convertAggregatorToRows` converter, and upserts each row into
 * `bi.modelPricing` via the race-safe `refreshModelPricingFromUpstream`
 * repository method with `_source: 'openrouter'`.
 *
 * This is the OpenRouter sibling of `upstreamPricing.ts`. The two
 * sources are non-overlapping: OpenRouter was dropped from the LiteLLM
 * converter, so `openrouter:*` rows are owned solely here. The
 * `_source` gate on the upsert means an OpenRouter refresh only ever
 * updates `_source: 'openrouter'` rows — operator overrides and
 * discovery placeholders are preserved exactly as with LiteLLM.
 *
 * No swing guard. OpenRouter publishes current pricing for its
 * own catalog; whatever it reports today IS the price. The 10x guard
 * the LiteLLM source uses correctly catches third-party decimal-slip
 * regressions in a derived dataset, but applied here it blocks
 * legitimate provider price cuts on the authoritative source and skips
 * every row because of one or two outliers. (In the case that prompted
 * this, `gryphe/mythomax-l2-13b` legitimately dropped 31x and the whole
 * 333-row refresh skipped.)
 *
 * Vendor name (`OpenRouter`) appears here at the SDK boundary: the
 * endpoint URL constant and the `'openrouter'` `_source` string.
 *
 * Failure posture: fetch failure, parse failure, or zero converted rows
 * leaves the existing Mongo rates untouched and logs loudly. A refresh
 * must never break boot or the pipeline.
 */
import {
  type RefreshLog,
  type RefreshOutcome,
} from './rateCard.js'
import type { RetirementOutcome } from './rateCard.js'
import {
  convertAggregatorToRows,
  type AggregatorCatalogResponse,
} from './aggregatorConverter.js'
import { getMetricsRepository } from '../mongoMetricsRepository.js'

/** OpenRouter's public models endpoint. Lists the full catalog with
 * per-token prices; no auth required for the read. */
export const CATALOG_URL = 'https://openrouter.ai/api/v1/models'

/**
 * The embedding catalog, which the general listing does not contain.
 *
 * Two endpoints, not one, because embeddings are simply absent from
 * `/models`: it returns just under 400 entries and not one of them
 * embeds, while this returns the 33 that do, including the
 * `openai/text-embedding-*` family this engine defaults to. We priced
 * none of them until now, so an embedding bought through the aggregator
 * showed as an unknown model.
 *
 * Same row shape as the general listing, so the same converter reads it
 * with no changes. Embedding rows quote a prompt price and a completion
 * price of `"0"`, which converts to 0 rather than null and therefore
 * survives the both-rates-required check.
 */
export const EMBEDDING_CATALOG_URL =
  'https://openrouter.ai/api/v1/embeddings/models'

/** Provenance string this source stamps on every row it owns. */


const noopLog: RefreshLog = () => {}

/** Wall-clock cap on the upstream fetch — same rationale as the LiteLLM
 * source: a stalled TCP connection must not hang the scheduled job with
 * its `running` guard set, blocking every later refresh. */
const FETCH_TIMEOUT_MS = 20_000

/**
 * Fetch + parse OpenRouter's models payload. Throws on any failure
 * (network error, fetch timeout, non-2xx, malformed JSON, non-object
 * root) — the caller wraps this in the fail-safe warn-and-skip path.
 */
export async function fetchAggregatorPage(
  url: string = CATALOG_URL,
): Promise<AggregatorCatalogResponse> {
  let res: Response
  try {
    res = await fetch(url, {
      headers: { 'User-Agent': 'ottotester-refresh-model-pricing/1.0' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
  } catch (err) {
    // Prefix the network/timeout error here so every throw from this
    // function is already self-describing — the caller then uses the
    // message verbatim, with no second "OpenRouter fetch failed:" prefix.
    throw new Error(`OpenRouter fetch failed: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (!res.ok) {
    throw new Error(`OpenRouter fetch failed: HTTP ${res.status} ${res.statusText}`)
  }
  const body = await res.text()
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch (err) {
    throw new Error(
      `OpenRouter JSON parse failed: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('OpenRouter JSON root is not an object')
  }
  return parsed as AggregatorCatalogResponse
}

/**
 * Fetch both catalogs and hand back one payload.
 *
 * **Two addresses, one payload.** Embeddings are simply absent from the
 * general listing: it returns just under 400 entries and not one of them
 * embeds, while the embedding endpoint returns the 33 that do, including
 * the `openai/text-embedding-*` family this engine defaults to.
 * They merge here because retirement treats a model absent from the
 * payload as delisted, so fetching only the general listing would retire
 * every embedding model on the next pass.
 *
 * **A partial payload is the hazard.** If the general listing arrives and
 * the embedding one does not, merging produces a catalog with no embedding
 * models in it, which retirement reads as a mass delisting. Throwing leaves
 * every existing rate untouched, which is what the runner's fail-safe
 * wrapper is for.
 *
 * Empty counts as missing, for the same reason arriving through the likelier
 * door: a well-formed `{ "data": [] }` passes an array check and then merges
 * into a catalog with no embedding models in it. The endpoint lists 33 today,
 * and an empty list is indistinguishable from a truncated one. If the
 * aggregator genuinely stopped selling embeddings, that is not something a
 * refresh should act on quietly.
 *
 * A payload with no list at all is deliberately NOT handled here. That is
 * schema drift, it already has tested behavior one layer on (skip with a
 * zero-rows reason, rates preserved), and pre-empting it would swap a clear
 * diagnosis for a vaguer one.
 */
export async function fetchAggregatorCatalog(
  log: RefreshLog = noopLog,
): Promise<AggregatorCatalogResponse> {
  log('info', `fetching OpenRouter models from ${CATALOG_URL}`)
  const [general, embeddings] = await Promise.all([
    fetchAggregatorPage(CATALOG_URL),
    fetchAggregatorPage(EMBEDDING_CATALOG_URL),
  ])
  if (
    Array.isArray(general.data) &&
    (!Array.isArray(embeddings.data) || embeddings.data.length === 0)
  ) {
    throw new Error('OpenRouter embedding catalog missing or empty; refusing a partial payload')
  }
  return Array.isArray(general.data) && Array.isArray(embeddings.data)
    ? { ...general, data: [...general.data, ...embeddings.data] }
    : general
}

/** How many of the OpenRouter rows one pass may newly retire before the whole
 * retirement step is abandoned. A truncated-but-parseable upstream response is
 * indistinguishable from a mass delisting, and the existing fail-safe only
 * catches a response with ZERO rows. */
const MAX_RETIRE_FRACTION = 0.10

/** Retirements always permitted, however small the catalog.
 *
 * Without a floor the breaker is `floor(n * 0.10)`, which is ZERO for any
 * catalog under ten rows — so a small or freshly-seeded deployment could never
 * retire anything at all, and the two frozen router rows this issue exists to
 * clear would sit there forever. A handful is never a mass delisting, which is
 * the only thing the breaker is protecting against. */
const MIN_RETIRE_ALLOWANCE = 5

/** How many ids to name in the log when a pass is aborted. The set is model
 * ids rather than secrets, but a truncated response can produce hundreds and
 * the count is the actionable part. */
const ABORT_LOG_SAMPLE = 10

/** Consecutive complete refreshes a model must be absent from before it
 * retires. Two, not one, so a single bad page cannot empty the catalog. */
const MISSES_BEFORE_RETIREMENT = 2

/**
 * Decide what retires, what comes back, and what is merely missing — then
 * write it.
 *
 * Ownership is the `openrouter:` NAME PREFIX, not `_source: 'openrouter'`.
 * The reason has outlived the thing that caused it: hand-pricing a row used
 * to re-tag it `_source: 'override'`, so keying on source would have exempted
 * exactly the rows the rule says to include. Hand-pricing has since been
 * removed and those rows migrated back, but the prefix stays the key — it is
 * the durable statement of who owns a model, and it does not care what a row's source
 * happens to say today.
 */
export async function reconcileRetirement(ctx: {
  listedIds: readonly string[]
  noFixedPrice: readonly string[]
  /** The name prefix this source owns, from its entry in `./sources.ts`.
   * Passed in rather than read from a constant here so the reconcile is a
   * step the runner can offer any source, not one supplier's private
   * routine. */
  ownedPrefix: string
  repo: ReturnType<typeof getMetricsRepository>
  log: RefreshLog
}): Promise<RetirementOutcome> {
  const { listedIds, noFixedPrice, ownedPrefix, repo, log } = ctx
  const when = new Date()

  const all = await ctx.repo.listModelPricing()
  const ours = all.filter(r => r.namePattern.startsWith(ownedPrefix))
  const listed = new Set(listedIds)
  const unpriceable = new Set(noFixedPrice)

  const present: string[] = []
  const missed: Array<{ namePattern: string; missedRefreshes: number }> = []
  const toRetire: Array<{ namePattern: string; reason: 'delisted' | 'noFixedPrice' }> = []
  const toRestore: string[] = []

  for (const row of ours) {
    const name = row.namePattern
    const isRetired = row._retiredAt !== undefined

    if (unpriceable.has(name)) {
      // Listed, but upstream can no longer quote it. Retire on sight — there
      // is no "maybe it comes back next pass" here, the price is gone now and
      // the stored one is a stale number that costs real calls at $0.
      present.push(name)
      if (!isRetired) toRetire.push({ namePattern: name, reason: 'noFixedPrice' })
      continue
    }

    if (listed.has(name)) {
      present.push(name)
      // Back with a usable price — un-retire, whichever reason it left for.
      if (isRetired) toRestore.push(name)
      continue
    }

    // Absent from a complete payload.
    const misses = (row._missedRefreshes ?? 0) + 1
    missed.push({ namePattern: name, missedRefreshes: misses })
    if (!isRetired && misses >= MISSES_BEFORE_RETIREMENT) {
      toRetire.push({ namePattern: name, reason: 'delisted' })
    }
  }

  // The breaker. Checked BEFORE any write, and it abandons the sighting
  // bookkeeping too — leaving the counters untouched. Advancing them on a bad
  // page would let the next pass retire on it, which defeats the point.
  // Measured against the LIVE rows, not every row we own. Already-retired rows
  // cannot be retired again — `toRetire` excludes them — so counting them in
  // the denominator would inflate the allowance as retirements accumulate, and
  // the breaker would protect the live catalog less and less over time.
  const liveCount = ours.filter(r => r._retiredAt === undefined).length
  const limit = Math.max(MIN_RETIRE_ALLOWANCE, Math.floor(liveCount * MAX_RETIRE_FRACTION))
  if (toRetire.length > limit) {
    const sample = toRetire.slice(0, ABORT_LOG_SAMPLE).map(r => r.namePattern).join(', ')
    log(
      'warn',
      `retirement aborted: would have retired ${toRetire.length} of ${liveCount} live ` +
      `OpenRouter rows, over this pass's limit of ${limit}. ` +
      `Prices were still updated; no row was retired and no miss counter advanced. ` +
      `First ${Math.min(ABORT_LOG_SAMPLE, toRetire.length)}: ${sample}`,
    )
    return { status: 'aborted', wouldRetire: toRetire.length, retired: 0, restored: 0 }
  }

  await repo.recordModelPricingSightings({ present, missed, when })
  const { retired, restored } = await repo.applyModelPricingRetirement({
    retire: toRetire, restore: toRestore, when,
  })

  if (retired > 0 || restored > 0) {
    log('info', `retirement: ${retired} retired, ${restored} restored`)
  }
  return { status: 'reconciled', wouldRetire: toRetire.length, retired, restored }
}
