/**
 * Every model catalog we refresh, one entry each.
 *
 * **What this replaces.** Two refresh modules, each with its own address,
 * its own copy of the fetch-convert-write-stamp sequence, its own
 * hand-listed persist input, and its own scheduled job written by hand.
 * Adding a third supplier meant repeating all of it, plus editing a list in
 * the converter that left one supplier out by name.
 *
 * **What is per-supplier and what is not.** An entry says where its catalog
 * lives, how to read the response, which namespace it owns, and which of
 * the optional steps it takes. Everything else is the runner's. The two
 * sources genuinely differ in three ways and they are declared here rather
 * than branched on in the runner:
 *
 *  - **The swing guard.** The rate card is a derived, third-party dataset
 *    where a 10x move usually means a dropped decimal, so a suspect row is
 *    stashed for review. The aggregator is authoritative for its own
 *    catalog: whatever it says today IS the price. Applying the guard there
 *    once skipped a 333-row refresh because one model legitimately dropped
 *    31x.
 *  - **Retirement.** The aggregator publishes its whole catalog, so a model
 *    missing from a complete payload has been delisted. The rate card is a
 *    curated subset of many providers, where absence means nothing.
 *  - **Authoritative capabilities.** Only a source that publishes the full
 *    capability set may unset one it stopped publishing.
 *
 * **Where a supplier's name may still appear**: as the value of
 * a persisted id, and in text an operator reads. Both are in this file, and
 * both are data. Nothing else in this folder carries one.
 */
import type { RefreshLog } from './rateCard.js'
import type { ConvertedPricingRow } from './rateCardConverter.js'
import {
  UPSTREAM_URL,
  fetchUpstreamRateCard,
  EXTREME_SWING_MULTIPLIER,
} from './rateCard.js'
import {
  convertUpstreamToRows,
  listUpstreamNamePatterns,
  RATE_CARD_NAMESPACES,
  rateCardSuppliers,
} from './rateCardConverter.js'
import { fetchAggregatorCatalog, reconcileRetirement } from './aggregator.js'
import { convertAggregatorToRows } from './aggregatorConverter.js'
import { baseUrlFor, configuredSuppliers } from '@server/infrastructure/llm/supplierSettings.js'
import { hostedEmbeddingSupplier } from '@server/infrastructure/embed/index.js'
import {
  accountCatalogAddress,
  accountCatalogEnabled,
  accountCatalogWhenOff,
  fetchAccountCatalog,
} from './accountCatalog.js'
import type { CatalogSourceId } from '@server/db/biModels/ModelPricing.js'
import { knownSuppliers, supplierDisplayName, type SupplierId } from '@server/infrastructure/llm/modelClients.js'

/** Why a source's job does not apply here, in the Scheduled Jobs page's
 * words. The same shape as the scheduler's `JobOff`, kept here because this
 * layer cannot import that one. */
export interface OffWords {
  /** The sentence beside the Off pill. */
  reason: string
  /** What turns the job on, when something an operator adds would. */
  turnsOnWhen?: string
}

/** "a" or "an" before a supplier's name. Each starts with a letter said the
 * way it is written, so the first letter decides. */
function article(name: string): string {
  return /^[aeiou]/i.test(name) ? 'an' : 'a'
}

/** "OpenAI, Anthropic or Google". */
function joinOr(names: readonly string[]): string {
  if (names.length <= 1) return names.join('')
  return `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`
}

/**
 * What a job waiting on any one of these suppliers' keys says while off:
 * "Off until this install has an OpenAI, Anthropic or Google key." The
 * names come from the adapter table, so a supplier added there is named
 * here with no edit.
 */
export function offUntilKey(suppliers: readonly SupplierId[]): OffWords {
  const names = suppliers.map(s => supplierDisplayName(s))
  return {
    reason: `Off until this install has ${article(names[0] ?? '')} ${joinOr(names)} key.`,
    turnsOnWhen: 'It turns on by itself once the key is set and the server restarts.',
  }
}

/** What one source's converter hands back. The aggregator's catalog can
 * list a model with no fixed price, which retirement treats differently
 * from a delisting; a source without that concept returns an empty list. */
export interface ConvertedCatalog {
  rows: ConvertedPricingRow[]
  /** Every model the payload listed, priced or not. Taken before the price
   * gates so a model upstream listed without a usable rate still counts as
   * checked. */
  listedIds: readonly string[]
  /** Listed, but with no fixed price we can bill against. */
  noFixedPrice: readonly string[]
  /** How many entries the raw payload held, for the log line. */
  upstreamCount: number
}

export interface CatalogSource {
  /** Provenance stamped on every row this source owns, and the key the
   * repository's conditional update gates on. */
  readonly id: CatalogSourceId
  /** For the log lines. */
  readonly label: string
  /** Where the catalog lives, for the "fetching from …" line. */
  readonly address: string
  /**
   * The scheduled job's persisted id.
   *
   * Data, and it stays exactly as it is. Operators have schedule edits
   * attached to these keys, and renaming would orphan them for nothing.
   * `bootOrdering.test.ts` asserts one of them is registered, which is the
   * check on this decision.
   */
  readonly jobId: string
  /** What an operator reads in the jobs list. */
  readonly jobDisplayName: string
  readonly jobDescription: string
  /** Fetch and validate the payload. Throws on any failure; the runner
   * wraps it in the warn-and-keep-existing-rates path. */
  fetch(log: RefreshLog): Promise<unknown>
  /** Turn a fetched payload into rows. Pure. */
  convert(payload: unknown): ConvertedCatalog
  /** Stash a suspect rate for review instead of applying it. */
  readonly swingGuard: false | { multiplier: number }
  /** Retire models absent from a complete payload, keyed on the name
   * prefix this source owns. */
  readonly retirement: false | { ownedPrefix: string }
  /** May unset a capability the upstream stopped publishing. */
  readonly authoritativeCapabilities: boolean
  /**
   * Whether this source applies to this install at all.
   *
   * Absent means always. Every source declares one today: even the public
   * catalogs, which need no credential, are of no use to an install that
   * cannot call any model they price, so they skip themselves rather than
   * fetch for nothing. A source that answers
   * false is NOT failing. It is not applicable, and the runner reports
   * that as its own outcome so a daily job on an install without an
   * account does not warn about a thing that was never wrong.
   */
  readonly enabled?: () => boolean
  /**
   * What the Scheduled Jobs page says while `enabled()` is false: the
   * sentence beside the Off pill, and what turns the job on when something
   * an operator adds would. Beside `enabled` because the two describe one
   * rule, and every source that declares one declares the other.
   */
  readonly whenOff?: () => OffWords
  /**
   * Whether an explicitly empty list is a normal answer.
   *
   * True only for a per-account catalog, where a fresh account really
   * does have no models enabled yet. False for a public bulk catalog: an
   * empty rate card is an upstream that broke, never a rate card with
   * nothing in it, so treating empty as normal there would report a
   * broken fetch as a healthy one.
   *
   * Declared here rather than sniffed from the payload's shape in the
   * runner, per the rule at the top of this file: what differs between
   * sources belongs on the source.
   */
  readonly emptyListIsNormal: boolean
  /**
   * The name prefix of the supplier whose own model list this catalog is.
   *
   * Set on a source that is both a price list and the supplier's own list
   * of what this install can call, so a complete pass also records
   * `listedBySupplierAt`. Absent on the rate card, which describes many
   * suppliers and lists nothing on any one's behalf.
   */
  readonly listing?: { prefix: string }
}

/** Every supplier this install makes paid calls to: the set-up suppliers,
 * plus the one hosted embeddings go to, which can have its own key and so be
 * missing from the set-up list. What decides whether a public price list is
 * worth fetching. */
function suppliersNeedingPrices(): Set<string> {
  const out = new Set<string>(configuredSuppliers())
  const embedding = hostedEmbeddingSupplier()
  if (embedding) out.add(embedding)
  return out
}

const RATE_CARD: CatalogSource = {
  id: 'litellm',
  label: 'rate card',
  address: UPSTREAM_URL,
  jobId: 'modelPricingRefresh',
  jobDisplayName: 'Model price list refresh',
  jobDescription:
    'Updates the per-model rate card from the upstream price list each day, keeping cost estimates accurate. Built-in safeguards keep the current prices if the new data looks wrong. Does nothing on an install that calls no OpenAI, Anthropic or Google model.',
  // Only when a set-up supplier calls models it prices. It is where a
  // direct-key model gets its price and capabilities, so it runs for any one
  // of them, and never for an install whose models all come from elsewhere.
  enabled: () => [...suppliersNeedingPrices()].some(s => rateCardSuppliers().has(s)),
  // Only the suppliers OttoTester can call: the rate card also prices
  // makers with no supplier here, and no key would bring those in.
  whenOff: () => offUntilKey(knownSuppliers().filter(s => rateCardSuppliers().has(s))),
  fetch: () => fetchUpstreamRateCard(),
  convert: (payload) => {
    const upstream = payload as Parameters<typeof convertUpstreamToRows>[0]
    return {
      // The owned set is passed, not defaulted: which namespaces a source
      // claims is a fact about the source and belongs on its entry.
      rows: convertUpstreamToRows(upstream, RATE_CARD_NAMESPACES),
      listedIds: listUpstreamNamePatterns(upstream, RATE_CARD_NAMESPACES),
      noFixedPrice: [],
      upstreamCount: Object.keys(upstream).length,
    }
  },
  swingGuard: { multiplier: EXTREME_SWING_MULTIPLIER },
  retirement: false,
  authoritativeCapabilities: true,
  // An empty bulk rate card is an upstream that broke.
  emptyListIsNormal: false,
}

const AGGREGATOR: CatalogSource = {
  id: 'openrouter',
  label: 'OpenRouter',
  address: 'https://openrouter.ai/api/v1',
  jobId: 'openrouterPricingRefresh',
  jobDisplayName: 'OpenRouter price list refresh',
  jobDescription:
    "Updates the per-model rate card from OpenRouter's model catalog each day, keeping cost estimates accurate for OpenRouter models. Built-in safeguards keep the current prices if the new data looks wrong. Does nothing on an install that calls no OpenRouter model.",
  // Only when OpenRouter is called, for chat or embeddings. Otherwise its
  // prices are of no use to this install.
  enabled: () => suppliersNeedingPrices().has('openrouter'),
  whenOff: () => offUntilKey(['openrouter']),
  fetch: (log) => fetchAggregatorCatalog(log),
  convert: (payload) => {
    const merged = payload as Parameters<typeof convertAggregatorToRows>[0]
    const { rows, listedIds, noFixedPrice } = convertAggregatorToRows(merged, 'openrouter')
    return {
      rows,
      listedIds,
      noFixedPrice,
      upstreamCount: Array.isArray(merged.data) ? merged.data.length : 0,
    }
  },
  swingGuard: false,
  retirement: { ownedPrefix: 'openrouter:' },
  // No `listing`: the public catalog is the same for every account, so it
  // cannot say what this key may call. The supplier's own listing job reads
  // the account's list instead (`modelList` on its adapter).
  authoritativeCapabilities: false,
  // The aggregator publishes its whole catalog; empty means broken.
  emptyListIsNormal: false,
}

/**
 * The account's own prices, from the gateway it buys through.
 *
 * Reuses the aggregator's converter with a different namespace rather than
 * carrying a second copy of it. The wire shapes are identical, and that is
 * deliberate on the far end: the gateway publishes the models list in the
 * aggregator's shape precisely so an install reads it as one more catalog
 * with no new code. The optional fields it omits (cache rates, modalities,
 * supported parameters) were already guarded, so nothing had to change but
 * the prefix. A separate `ottocloudConverter.ts` was the original plan and
 * would also have put a supplier's name in a filename, which the note at
 * the top of this file rules out.
 *
 * Retirement is off. `GET /v1/models` returns what the plan allows and the
 * gateway can serve today, so a model missing from it means "not enabled
 * for you right now", never "delisted".
 *
 * The swing guard is off for the same reason it is off for the aggregator:
 * this is a live catalog whose prices legitimately move, and the guard
 * exists for the rate card's bulk file.
 *
 * Capabilities are not authoritative: the list carries prices and a
 * context length, and says nothing about tools or structured output, so it
 * must never unset what another source knows.
 */
/** Where this install's gateway lives, read when asked rather than at
 * module load, because it is a setting and a test may set it after this
 * file is imported. Named once so the supplier id appears once: this
 * file is the one place the guard in `supplierNameGuard.test.ts` allows
 * it, and repeating it three times was three chances to disagree. */
const gatewayBaseUrl = () => baseUrlFor('ottocloud')

const ACCOUNT_GATEWAY: CatalogSource = {
  id: 'ottocloud',
  label: 'OttoCloud',
  // Read at module load only for the log line. The address is a setting,
  // so a source built before it was set still reports honestly.
  address: accountCatalogAddress(gatewayBaseUrl()) ?? 'the OttoCloud gateway',
  jobId: 'ottocloudPricingRefresh',
  jobDisplayName: 'OttoCloud price list refresh',
  jobDescription:
    "Updates the shared list of OttoCloud models and prices each day, read with this install's own OttoCloud key. Cost estimates use these prices. Does nothing without that key.",
  // The supplier id is data here, which is the one place this file's own
  // note at the top says a supplier's name may appear. Reading the address
  // here rather than inside the fetcher keeps that true of the fetcher too.
  enabled: () => accountCatalogEnabled(gatewayBaseUrl()),
  whenOff: accountCatalogWhenOff,
  fetch: (log) => fetchAccountCatalog(gatewayBaseUrl(), log),
  convert: (payload) => {
    const catalog = payload as Parameters<typeof convertAggregatorToRows>[0]
    const { rows, listedIds, noFixedPrice } = convertAggregatorToRows(catalog, 'ottocloud')
    return {
      rows,
      listedIds,
      noFixedPrice,
      upstreamCount: Array.isArray(catalog.data) ? catalog.data.length : 0,
    }
  },
  swingGuard: false,
  retirement: false,
  authoritativeCapabilities: false,
  // The one source where empty is ordinary: a fresh account has no
  // models enabled yet, and that is not a fault to warn about.
  emptyListIsNormal: true,
  // Its list is exactly what this account can call, so a model it stops
  // listing is no longer available, though its price row stays.
  listing: { prefix: 'ottocloud:' },
}

/** Every source, in the order a reader should meet them. */
export const CATALOG_SOURCES: readonly CatalogSource[] = [RATE_CARD, AGGREGATOR, ACCOUNT_GATEWAY]

/** Look one up. Throws rather than returning undefined: every caller has a
 * literal id from this module, so a miss is a programming error and not a
 * runtime condition to handle. */
export function catalogSource(id: CatalogSourceId): CatalogSource {
  const found = CATALOG_SOURCES.find(s => s.id === id)
  if (!found) throw new Error(`No catalog source with id '${id}'`)
  return found
}

/** Re-exported so the runner can hand retirement its reconciler without
 * importing the aggregator module directly, which would put a supplier's
 * module name back into the generic path. */
export { reconcileRetirement }
export type { CatalogSourceId }
