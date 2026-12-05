/**
 * Which models this install can pick: the one answer shared by the model
 * picker, the save check and the run check.
 *
 * **The rule.** A model is available when its supplier is set up, that
 * supplier's key was not rejected on its latest listing, and the supplier's
 * last successful listing included it. A supplier that has never been listed
 * is not filtered at all, so a fresh install is never refused before its
 * first listing finishes.
 *
 * **Why a snapshot.** `resolveAgentConfig` is synchronous from every one of
 * its call sites, and making it wait on a database read would push async
 * through every agent runner. So the listings are read once into memory: at
 * boot, before runs are accepted, and again after each listing job. Until the
 * first load is attempted, nothing is refused, which is also what keeps unit
 * tests that never load it unaffected. A load whose database read fails
 * still counts: the key checks apply, and only list membership is relaxed,
 * as for a supplier never listed.
 *
 * **No price, not offered.** A model whose price row is only a placeholder
 * (a supplier listed it but no price ever arrived) is unavailable too. A
 * call to it could only be recorded as free, and a made-up cost is worse
 * than not offering the model.
 *
 * **Why here.** `modelVerification` already answers "is this model working"
 * for the same screen. This answers the question before it, "can this model
 * be used at all", from the same settings. It reads the listings through the
 * analytics repository and the suppliers through the LLM settings, both one
 * layer down.
 */
import { getMetricsRepository } from '@server/infrastructure/bi/index.js'
import type { ISupplierListing } from '@server/db/biModels/SupplierListing.js'
import type { IModelPricing } from '@server/db/biModels/ModelPricing.js'
import { parseModelSpec } from '@server/infrastructure/llm/index.js'
import { knownSuppliers, supplierDisplayName, type SupplierId } from '@server/infrastructure/llm/modelClients.js'
import { configuredSuppliers, keySettingName } from '@server/infrastructure/llm/supplierSettings.js'

interface Snapshot {
  listings: Map<string, ISupplierListing>
  listedIds: Map<string, Set<string>>
  /** Specs whose only price row is a placeholder with no price. */
  unpriced: Set<string>
}

let snapshot: Snapshot | null = null
let backfilled = false

/** Read every supplier's latest listing into memory. Never throws: a failed
 * read keeps the previous snapshot, or starts an empty one, so the key
 * checks still apply.
 *
 * The first load in a process first carries over any listing an older
 * version recorded only as dates on price rows, so an upgraded install keeps
 * its list instead of reading every supplier as never listed. */
export async function loadAvailability(): Promise<void> {
  try {
    const repo = getMetricsRepository()
    if (!backfilled) {
      const made = await repo.backfillSupplierListingsFromDates()
      backfilled = true
      if (made > 0) console.log(`[modelAvailability] carried over ${made} supplier listing(s) from listing dates`)
    }
    const [rows, prices] = await Promise.all([repo.listSupplierListings(), repo.listModelPricing()])
    snapshot = {
      listings: new Map(rows.map(r => [r._id, r])),
      listedIds: new Map(rows.map(r => [r._id, new Set(r.ids ?? [])])),
      unpriced: unpricedSpecs(prices),
    }
  } catch (err) {
    console.warn(
      `[modelAvailability] could not read supplier listings: ${err instanceof Error ? err.message : String(err)}`,
    )
    snapshot ??= { listings: new Map(), listedIds: new Map(), unpriced: new Set() }
  }
}

/** Specs with a placeholder price row and no real one. A spec priced under
  * any row is priced. */
function unpricedSpecs(prices: readonly IModelPricing[]): Set<string> {
  const priced = new Set(prices.filter(r => r._unpriced !== true).map(r => r.namePattern))
  return new Set(prices.filter(r => r._unpriced === true && !priced.has(r.namePattern)).map(r => r.namePattern))
}

/** Test-only: forget the snapshot. */
export function __resetAvailability(): void {
  snapshot = null
  backfilled = false
}

/** Whether a supplier has a listing record of any outcome. False before the
 * first load, which is never during boot's listing step: boot loads first. */
export function supplierHasListing(supplier: string): boolean {
  return snapshot?.listings.has(supplier) ?? false
}

/** Test-only: load a snapshot from these listings without a database. */
export function __setAvailabilityForTests(
  rows: readonly ISupplierListing[],
  prices: readonly IModelPricing[] = [],
): void {
  snapshot = {
    listings: new Map(rows.map(r => [r._id, r])),
    listedIds: new Map(rows.map(r => [r._id, new Set(r.ids ?? [])])),
    unpriced: unpricedSpecs(prices),
  }
}

/** Why a model cannot be used. `unsupported`: the catalog prices it under
 * a prefix the engine has no supplier for (the rate card prices `mistral:`
 * and `qwen:` rows), so nothing could call it. `noPrice`: no price was ever
 * received for it. */
export type UnavailableReason = 'noKey' | 'keyRejected' | 'notListed' | 'unsupported' | 'noPrice'

export type ModelAvailability =
  | { available: true }
  | { available: false; reason: UnavailableReason; supplier: string }

/** Whether this install can use `spec`, and if not, why. */
export function modelAvailability(spec: string): ModelAvailability {
  if (!snapshot) return { available: true }
  let provider: SupplierId
  let model: string
  try {
    const parsed = parseModelSpec(spec)
    provider = parsed.provider
    model = parsed.model
  } catch {
    // No supplier to call it through. The resolver lets the parser's own
    // message stand for this case; the picker and the save refuse it here.
    return { available: false, reason: 'unsupported', supplier: spec.split(':')[0] ?? spec }
  }
  if (!configuredSuppliers().includes(provider)) {
    return { available: false, reason: 'noKey', supplier: provider }
  }
  if (snapshot.unpriced.has(`${provider}:${model}`)) {
    return { available: false, reason: 'noPrice', supplier: provider }
  }
  const listing = snapshot.listings.get(provider)
  if (listing?.outcome === 'keyRejected') {
    return { available: false, reason: 'keyRejected', supplier: provider }
  }
  // Never listed successfully: not filtered.
  if (!listing?.listedAt) return { available: true }
  if (snapshot.listedIds.get(provider)?.has(`${provider}:${model}`)) return { available: true }
  return { available: false, reason: 'notListed', supplier: provider }
}

/** Whether availability has been read at least once in this process.
 * Before that, `modelAvailability` calls every model available. */
export function availabilityLoaded(): boolean {
  return snapshot !== null
}

/** The plain reason, for the Models screen and the save refusal. */
export function unavailableReasonText(reason: UnavailableReason, supplier: string): string {
  if (reason === 'unsupported') return `OttoTester can't call ${supplier} models directly.`
  if (reason === 'noPrice') return "OttoTester has no price for this model, so it isn't offered."
  const name = supplierDisplayName(supplier as SupplierId)
  if (reason === 'noKey') return `${name} has no key on this install.`
  if (reason === 'keyRejected') return `${name} turned down this install's key.`
  return `${name} no longer lists this model for this install.`
}

/**
 * Thrown when an agent resolves to a model this install cannot use.
 *
 * Its own type, like the origin refusal, so a caller can tell a setup
 * problem from a model that failed. Thrown before any call is made.
 */
export class ModelUnavailableError extends Error {
  constructor(
    readonly agent: string,
    readonly modelSpec: string,
    readonly reason: UnavailableReason,
  ) {
    super(
      `The ${agent}'s model, ${modelSpec}, isn't available on this install. ` +
      'Pick another under Global Admin > AI Models > Assignments.',
    )
    this.name = 'ModelUnavailableError'
  }
}

/** Refuse a model this install cannot use. Silent when it can. */
export function assertModelAvailable(agent: string, spec: string): void {
  const result = modelAvailability(spec)
  // An unsupported spec fails at the parser with a message naming the bad
  // prefix, which says more than this one would.
  if (!result.available && result.reason !== 'unsupported') {
    throw new ModelUnavailableError(agent, spec, result.reason)
  }
}

/** One supplier as the Models screen shows it. */
export interface SupplierStatus {
  supplier: SupplierId
  name: string
  /** `ready`: listed. `notListedYet`: set up, no successful listing yet.
   * `failed`: the latest listing could not reach it; the last good list
   * still stands. */
  state: 'ready' | 'keyRejected' | 'noKey' | 'notListedYet' | 'failed'
  listedCount: number
  listedAt?: string
  /** The setting that holds this supplier's key, to name in "Set …". */
  keySetting: string
}

/** Every supplier the engine knows, in table order. */
export function supplierStatuses(): SupplierStatus[] {
  const setUp = new Set(configuredSuppliers())
  return knownSuppliers().map(supplier => {
    const listing = snapshot?.listings.get(supplier)
    let state: SupplierStatus['state']
    if (!setUp.has(supplier)) state = 'noKey'
    else if (listing?.outcome === 'keyRejected') state = 'keyRejected'
    else if (listing?.outcome === 'failed') state = 'failed'
    else if (listing?.listedAt) state = 'ready'
    else state = 'notListedYet'
    return {
      supplier,
      name: supplierDisplayName(supplier),
      state,
      listedCount: listing?.listedCount ?? 0,
      ...(listing?.listedAt ? { listedAt: new Date(listing.listedAt).toISOString() } : {}),
      keySetting: keySettingName(supplier),
    }
  })
}
