/**
 * One pass over one model catalog.
 *
 * **What this replaces.** This sequence existed twice, once per source,
 * about a hundred lines each and identical in the middle: fetch, convert,
 * bail if the converter produced nothing, loop the rows into the repository
 * counting outcomes, stamp everything the pass saw as checked, log a
 * summary. The two copies drifted where it mattered, which is the story in
 * `./pricingRow.ts`.
 *
 * **The two steps that are not shared** are declared on the source entry,
 * not branched on here by name. A source either has a swing guard or does
 * not; it either retires absent models or does not. See `./sources.ts` for
 * why each source answers as it does.
 *
 * **Fail-safe throughout.** Every failure path leaves the existing rates
 * untouched and returns an outcome rather than throwing: `failed` when the
 * catalog could not be fetched, `skipped` when it was fetched but could not
 * be used. A rate refresh must never break boot or a pipeline run, so the
 * only thing a bad upstream day costs is fresh prices.
 *
 * **Listing.** A source that is also a supplier's own model list records
 * which models it listed (`listedBySupplierAt`) after a complete pass, and
 * `refreshSupplierListing` does the same for a supplier with no price list.
 * Neither ever touches a price.
 *
 * **Community details.** `refreshCommunityDetails` fills the `*Community`
 * fields from the community model list. It is not a `CatalogSource` run,
 * because that runner writes rows the source owns, and this list owns none.
 */
import {
  COMMUNITY_DETAIL_FIELDS,
  getMetricsRepository,
  type ModelPricingCommunityWrite,
} from '../mongoMetricsRepository.js'
import { prefixResellsOtherMakers, supplierDisplayName, type SupplierId } from '@server/infrastructure/llm/modelClients.js'
import { modelKeyOf } from '@server/infrastructure/llm/modelSpec.js'
import {
  CommunityCatalogError,
  fetchCommunityCatalog,
  readCommunityCatalog,
  type CommunityCatalog,
} from './communityCatalog.js'
import { fetchSupplierModelIds, supplierListingEnabled } from './supplierLists.js'
import {
  KeyRejectedError,
  detectExtremeSwings,
  type PricingSwing,
  type RefreshLog,
  type RefreshOutcome,
} from './rateCard.js'
import { toPricingRow } from './pricingRow.js'
import {
  catalogSource,
  reconcileRetirement,
  type CatalogSource,
  type ConvertedCatalog,
  type CatalogSourceId,
} from './sources.js'

const noopLog: RefreshLog = () => {}

/**
 * Whether a payload is an explicitly empty list.
 *
 * `{data: []}` is a gateway saying "no models yet", which a fresh account
 * legitimately gets. A payload with no `data`, or a `data` that is not an
 * array, is a payload we did not understand, and calling that "no models
 * yet" would report a broken upstream as a healthy one.
 *
 * Only consulted for a source that says an empty list is normal for it.
 */
function isExplicitlyEmptyList(payload: unknown): boolean {
  if (typeof payload !== 'object' || payload === null) return false
  const data = (payload as { data?: unknown }).data
  return Array.isArray(data) && data.length === 0
}


/** Counts on an outcome that never reached the write loop. */
const zeroCounts = { inserted: 0, updated: 0, preserved: 0, failed: 0, pending: 0 }

/**
 * Fetch one catalog, convert it, and write what it produced.
 *
 * Returns an outcome rather than throwing. `'skipped'` means the fetch,
 * the parse or the converter came up empty and today's rates stand;
 * `'applied'` means rows were written, some possibly stashed for review.
 */
export async function refreshCatalogSource(
  id: CatalogSourceId,
  log: RefreshLog = noopLog,
): Promise<RefreshOutcome> {
  const source = catalogSource(id)

  // Not applicable is not a failure, and it is not a success either.
  // A source with no `enabled` predicate always applies, which
  // is true of every public catalog. One that answers false is skipped
  // before anything is fetched, and says so in its own words so the daily
  // job on an install with no account stays quiet.
  if (source.enabled && !source.enabled()) {
    const reason = `${source.label} is not configured on this install`
    log('info', `${reason} — nothing to refresh`)
    return { status: 'not-applicable', reason, ...zeroCounts, swings: [] }
  }

  let payload: unknown
  try {
    payload = await source.fetch(log)
  } catch (err) {
    // Each source's fetch already self-describes its failures, so the
    // message is used verbatim; re-wrapping would double the prefix.
    const reason = err instanceof Error ? err.message : String(err)
    log('warn', `${reason} — keeping existing rates`)
    if (source.listing) {
      // The dates stay as they were; only the supplier's own record says the
      // listing failed, and whether its key was the reason.
      await getMetricsRepository().recordSupplierListing({
        supplier: source.listing.prefix.slice(0, -1),
        outcome: err instanceof KeyRejectedError ? 'keyRejected' : 'failed',
        at: new Date(),
      })
    }
    return { status: 'failed', reason, ...zeroCounts, swings: [] }
  }

  // Converting is inside the fail-safe too, which it once was not.
  // Both converters are defensive about shape, but "defensive" is a habit
  // rather than a guarantee: a payload shaped unexpectedly enough to throw
  // would have escaped this function, and the callers all assume it never
  // throws. Schema drift is exactly what the zero-rows guard below exists
  // for, and a converter that dies on the same drift deserves the same
  // answer rather than a different one.
  let converted: ConvertedCatalog
  try {
    converted = source.convert(payload)
  } catch (err) {
    const reason =
      `${source.label} converter failed: ${err instanceof Error ? err.message : String(err)}`
    log('warn', `${reason} — keeping existing rates`)
    return { status: 'skipped', reason, ...zeroCounts, swings: [] }
  }
  const { rows, listedIds, noFixedPrice, upstreamCount } = converted
  log('info', `converter produced ${rows.length} row(s) from ${upstreamCount} ${source.label} entries`)
  if (rows.length === 0) {
    // Zero rows means one of three different things, and reporting them
    // alike is how a broken payload comes to look healthy.
    //
    // A payload that genuinely listed nothing is the ordinary state of a
    // fresh account: no models enabled yet. Nothing is wrong and nothing
    // is stale, because there is nothing to be stale about.
    //
    // A payload that listed models we could not price is a real problem,
    // even though the count is the same. So is one whose shape we could
    // not read at all: `upstreamCount` is zero there too, which is why it
    // alone cannot separate the cases, and `listedIds` can. An empty list
    // lists nothing AND yields nothing; a broken payload yields nothing
    // while claiming entries, or fails the converter's own shape guard.
    const listedNothing = upstreamCount === 0 && listedIds.length === 0
    if (source.emptyListIsNormal && listedNothing && isExplicitlyEmptyList(payload)) {
      const reason = `${source.label} lists no models yet`
      log('info', `${reason} — nothing to write`)
      // Still a complete listing: whatever was listed before is not now.
      await recordListing(source, [], [], log)
      return { status: 'applied', ...zeroCounts, swings: [] }
    }
    // A list that names models but prices none of them is still a list:
    // a fresh account can be offered models before any has a price. The
    // price pass still skips below, and those models get placeholders. A
    // payload we could not read lists nothing, so it never gets here.
    if (listedIds.length > 0) await recordListing(source, listedIds, noFixedPrice, log)
    // The message is unchanged for every source, including the case
    // where entries were listed but none could be priced. That case is
    // already distinguished where it matters, by still being a skip, and
    // rewording it would change what the two existing catalogs report,
    // which must stay exactly as it was.
    const reason = `converter produced zero rows — ${source.label} schema may have changed`
    log('warn', `${reason} — keeping existing rates`)
    return { status: 'skipped', reason, ...zeroCounts, swings: [] }
  }

  const repo = getMetricsRepository()
  const swings = await detectSwings(source, rows, log)
  const swingPatterns = new Set(swings.map(s => s.namePattern))

  let inserted = 0
  let updated = 0
  let preserved = 0
  let failed = 0
  let pending = 0
  for (const row of rows) {
    const entry = toPricingRow(row, {
      source: source.id,
      authoritativeCapabilities: source.authoritativeCapabilities,
    })
    try {
      if (swingPatterns.has(row.namePattern)) {
        // Stashed for admin review rather than applied, and the rest of the
        // batch still lands on this same tick.
        const outcome = await repo.setModelPricingPendingSwing(entry)
        if (outcome === 'stashed') pending++
        else preserved++
      } else {
        const outcome = await repo.refreshModelPricingFromUpstream(entry)
        if (outcome === 'inserted') inserted++
        else if (outcome === 'updated') updated++
        else preserved++
      }
    } catch (err) {
      failed++
      log(
        'warn',
        `failed to upsert pricing row '${row.namePattern}': ` +
        `${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  // Stamp the whole pass at once, after the writes and however they went. A
  // row whose rate did not move was still checked, and so was one the
  // upstream listed with no price at all; neither reaches the per-write
  // stamp inside the upsert. Scoped to this source, so one catalog's pass
  // never claims to have checked another's rows.
  const checked = await repo.recordModelPricingChecked({
    namePatterns: listedIds,
    source: source.id,
    when: new Date(),
  })

  log(
    'info',
    `${source.label} refresh applied: ${inserted} inserted, ${updated} updated, ` +
    `${preserved} preserved (discovery / other source), ${failed} failed, ` +
    `${pending} pending admin review, ${checked} stamped as checked`,
  )
  if (pending > 0) {
    log(
      'warn',
      `${pending} pricing row(s) await admin review on the admin pricing page — ` +
      `live rates were not changed on those rows`,
    )
  }

  // Reconcile runs only after a COMPLETE payload — the two guards above
  // returned early on a failed fetch or parse and on a converter that
  // produced nothing. Per-row upsert failures deliberately do not block it:
  // the payload was still complete, so a model missing from it is still
  // missing.
  const retirement = source.retirement
    ? await reconcileRetirement({
      listedIds,
      noFixedPrice,
      ownedPrefix: source.retirement.ownedPrefix,
      repo,
      log,
    })
    : undefined

  // After a complete payload, for the same reason as retirement above.
  await recordListing(source, listedIds, noFixedPrice, log)

  return {
    status: 'applied',
    inserted, updated, preserved, failed, pending,
    swings,
    ...(retirement ? { retirement } : {}),
  }
}

/** Record a complete listing for a source that is a supplier's own list.
 * A no-op for one that is not. */
async function recordListing(
  source: CatalogSource,
  listedIds: readonly string[],
  noFixedPrice: readonly string[],
  log: RefreshLog,
): Promise<void> {
  if (!source.listing) return
  const when = new Date()
  const repo = getMetricsRepository()
  const listed = await repo.recordModelPricingListed({
    prefix: source.listing.prefix,
    namePatterns: listedIds,
    noFixedPrice,
    when,
  })
  await repo.recordSupplierListing({
    supplier: source.listing.prefix.slice(0, -1),
    outcome: 'listed',
    ids: listedIds,
    at: when,
  })
  log('info', `${source.label} lists ${listedIds.length} model(s); ${listed} have a price row`)
}

/** What one supplier listing did. */
export interface ListingOutcome {
  status: 'applied' | 'failed' | 'not-applicable'
  reason?: string
  /** How many models the supplier listed. */
  listed: number
}

/**
 * Read one supplier's own model list and record it in `listedBySupplierAt`.
 *
 * For a supplier with no price list of its own (the direct providers).
 * Fail-safe like the price pass: a failed listing returns `failed` and
 * leaves every date as it was, because clearing them on a bad day would
 * mark every model unavailable.
 */
export async function refreshSupplierListing(
  supplier: SupplierId,
  log: RefreshLog = noopLog,
): Promise<ListingOutcome> {
  if (!supplierListingEnabled(supplier)) {
    const reason = `${supplierDisplayName(supplier)} has no key on this install`
    log('info', `${reason} — nothing to list`)
    return { status: 'not-applicable', reason, listed: 0 }
  }
  const repo = getMetricsRepository()
  let ids: string[]
  let noFixedPrice: string[]
  try {
    ;({ ids, noFixedPrice } = await fetchSupplierModelIds(supplier, log))
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    log('warn', `${reason} — keeping the previous model list`)
    await repo.recordSupplierListing({
      supplier,
      outcome: err instanceof KeyRejectedError ? 'keyRejected' : 'failed',
      at: new Date(),
    })
    return { status: 'failed', reason, listed: 0 }
  }
  const when = new Date()
  const priced = await repo.recordModelPricingListed({
    prefix: `${supplier}:`,
    namePatterns: ids,
    noFixedPrice,
    when,
  })
  await repo.recordSupplierListing({ supplier, outcome: 'listed', ids, at: when })
  log('info', `${ids.length} model(s) listed; ${priced} have a price row`)
  return { status: 'applied', listed: ids.length }
}

/** What one community details pass did. */
export interface CommunityDetailsOutcome {
  status: 'applied' | 'failed'
  /** A fixed sentence on failure. Never the response or a raw value. */
  reason?: string
  /** Rows whose community details changed, cleared ones included. */
  changed: number
  /** Rows the list had details for. */
  matched: number
  /** List entries under suppliers we do not read. */
  skipped: number
}

/**
 * Fill every row's community details from the community model list.
 *
 * Each good payload replaces the four fields in full on every row: a value
 * that changed is updated, and one the list no longer gives is cleared, so
 * stale details never decide what a model can do. A failed fetch or a
 * payload that fails its check changes nothing.
 *
 * Rows are matched by `modelKeyOf` key, the same key siblings use, so every
 * row of one model gets the same details. Never creates a row and never
 * writes a price or an owner. Returns an outcome rather than throwing.
 */
export async function refreshCommunityDetails(log: RefreshLog = noopLog): Promise<CommunityDetailsOutcome> {
  const none = { changed: 0, matched: 0, skipped: 0 }
  let catalog: CommunityCatalog
  try {
    catalog = readCommunityCatalog(await fetchCommunityCatalog(log))
  } catch (err) {
    // Only the reader's own fixed sentences are passed on. Anything else
    // could carry upstream text, so it gets a fixed sentence too.
    const reason = err instanceof CommunityCatalogError
      ? err.message
      : 'The model details list could not be read'
    log('warn', `${reason} — keeping existing details`)
    return { status: 'failed', reason, ...none }
  }

  const repo = getMetricsRepository()
  const writes: ModelPricingCommunityWrite[] = []
  let matched = 0
  for (const row of await repo.listModelPricing()) {
    // The same key `modelKeyOfRow` gives in `application/agents/`, which
    // this layer cannot import.
    const found = catalog.byKey.get(modelKeyOf(row.namePattern, prefixResellsOtherMakers))
    if (found) matched++
    const next: ModelPricingCommunityWrite = {
      id: String(row._id),
      ...(found?.toolCalling !== undefined ? { toolCallingCommunity: found.toolCalling } : {}),
      ...(found?.reasoning !== undefined ? { reasoningCommunity: found.reasoning } : {}),
      ...(found?.imageInput !== undefined ? { imageInputCommunity: found.imageInput } : {}),
      ...(found?.maxInputTokens !== undefined ? { maxInputTokensCommunity: found.maxInputTokens } : {}),
    }
    // Only rows that would change are written, so the count is honest and
    // an unchanged list costs no writes.
    if (COMMUNITY_DETAIL_FIELDS.some(f => row[f] !== next[f])) writes.push(next)
  }
  const changed = await repo.writeModelPricingCommunityDetails(writes)
  log(
    'info',
    `model details applied: ${catalog.read} entries read, ${catalog.skipped} skipped ` +
    `(supplier not read), ${matched} row(s) matched, ${changed} row(s) changed`,
  )
  return { status: 'applied', changed, matched, skipped: catalog.skipped }
}

/**
 * Which rows this pass will stash instead of applying.
 *
 * Empty for a source without a guard, which costs it the `listModelPricing`
 * read as well — the detector is the only thing that needs the current
 * rates, so a source that does not use it should not pay for them.
 *
 * A row is identified by its `namePattern`: the detector flags input and
 * output independently, but the unit of action is the row.
 */
async function detectSwings(
  source: CatalogSource,
  rows: Parameters<typeof detectExtremeSwings>[0],
  log: RefreshLog,
): Promise<PricingSwing[]> {
  if (!source.swingGuard) return []
  const current = await getMetricsRepository().listModelPricing()
  const swings = detectExtremeSwings(rows, current, source.swingGuard.multiplier)
  for (const s of swings) {
    log(
      'warn',
      `extreme rate swing on '${s.namePattern}' (${s.field}): ` +
      `${s.current} → ${s.proposed} cents/1M (${s.ratio}x) — stashed for admin review`,
    )
  }
  return swings
}
