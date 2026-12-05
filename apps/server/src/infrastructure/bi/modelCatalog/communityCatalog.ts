/**
 * A public, community-kept list of what models can do: details only.
 *
 * **What it is for.** The catalog learns capabilities from the sources that
 * own its rows, and they leave gaps. This list fills some: whether a model
 * can call tools, reason or read images, and how much it can read at once.
 * It never creates a row, never sets a price and never owns a row, which is
 * why it is not a `CatalogSource`: that shape, and the runner behind it,
 * assume the source owns what it writes. Its values land in the row's
 * `*Community` fields and are read after the row's own source.
 *
 * **Why a file of its own.** Nothing existing reads this format:
 * `rateCard.ts` reads one bulk price map and `aggregator.ts` reads a
 * gateway's model list. The name says the role rather than who publishes
 * it, so changing community list is a change of address.
 *
 * **License.** The list is published by models.dev under the MIT license
 * (checked 2026-10-25), which allows reading and reusing its data.
 *
 * **Checked in full before anything is written.** A refresh replaces the
 * community fields in full, so a value missing from a good payload is
 * cleared. That makes a misread payload dangerous: an entry skipped for a
 * bad type would look like a model the list dropped. So a wrong type on any
 * value we read rejects the whole payload, and the error says which kind of
 * value with a fixed sentence, never the response or the raw value.
 *
 * Only the suppliers in `COMMUNITY_SUPPLIERS` are read or checked. Anything
 * else the list carries is counted and skipped, so a new supplier there can
 * never stop the refresh. Reading every supplier's name as a maker would let
 * a hosting company's name pass as one and merge unrelated models.
 */
import type { RefreshLog } from './rateCard.js'
import { modelKeyOf } from '@server/infrastructure/llm/modelSpec.js'
import { prefixResellsOtherMakers } from '@server/infrastructure/llm/modelClients.js'

export const COMMUNITY_CATALOG_URL = 'https://models.dev/api.json'

/** Same bound as the rate card's fetch: a stalled upstream must not hold
 * the job open. */
const FETCH_TIMEOUT_MS = 20_000

/**
 * The list's own supplier ids, mapped to ours.
 *
 * The list's vocabulary, not a routing decision. The two happen to be
 * spelled the same today, and the table is still explicit, so a supplier
 * the list adds is skipped rather than guessed at.
 */
const COMMUNITY_SUPPLIERS: Readonly<Record<string, string>> = {
  openai: 'openai',
  anthropic: 'anthropic',
  google: 'google',
  openrouter: 'openrouter',
}

/** What the list says about one model. Absent means it did not say. */
export interface CommunityDetails {
  toolCalling?: boolean
  reasoning?: boolean
  imageInput?: boolean
  maxInputTokens?: number
}

export interface CommunityCatalog {
  /** Details by `modelKeyOf` key. A field several entries disagree on is
   * left out, the same rule siblings follow. */
  byKey: Map<string, CommunityDetails>
  /** Entries under suppliers outside the table. */
  skipped: number
  /** Entries read from suppliers in the table. */
  read: number
}

/** A payload we will not write from. The message is fixed text and safe
 * to log and show. */
export class CommunityCatalogError extends Error {}

const fail = (reason: string): never => {
  throw new CommunityCatalogError(reason)
}

/** Fetch the list and parse it. Throws `CommunityCatalogError` with a fixed
 * reason on any failure. */
export async function fetchCommunityCatalog(log: RefreshLog): Promise<unknown> {
  log('info', `fetching model details from ${COMMUNITY_CATALOG_URL}`)
  let res: Response
  try {
    res = await fetch(COMMUNITY_CATALOG_URL, {
      headers: { 'User-Agent': 'ottotester-refresh-model-details/1.0' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
  } catch {
    return fail('The model details list could not be reached')
  }
  if (!res.ok) return fail(`The model details list answered with HTTP ${res.status}`)
  try {
    return JSON.parse(await res.text())
  } catch {
    return fail('The model details list is not valid JSON')
  }
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/** One entry's values, checked. Throws on a wrong type. */
function readEntry(entry: unknown): { id: string; details: CommunityDetails } {
  if (!isObject(entry) || typeof entry.id !== 'string' || entry.id.trim() === '') {
    return fail('The model details list has a model with no id')
  }
  const details: CommunityDetails = {}
  if (entry.tool_call !== undefined) {
    if (typeof entry.tool_call !== 'boolean') fail('The model details list has an invalid tool-calling value')
    details.toolCalling = entry.tool_call as boolean
  }
  if (entry.reasoning !== undefined) {
    if (typeof entry.reasoning !== 'boolean') fail('The model details list has an invalid reasoning value')
    details.reasoning = entry.reasoning as boolean
  }
  // Images come from the input list only. `attachment` is ignored: it also
  // covers files that are not images, and a run decides on this value
  // whether to send a screenshot. No list means unknown, not no.
  if (entry.modalities !== undefined) {
    const m = entry.modalities
    if (!isObject(m)) return fail('The model details list has invalid input types')
    if (m.input !== undefined) {
      if (!Array.isArray(m.input) || !m.input.every(x => typeof x === 'string')) {
        fail('The model details list has invalid input types')
      }
      details.imageInput = (m.input as string[]).includes('image')
    }
  }
  // A context size of 0 reads as unknown. The list uses 0 for models that
  // take no text context, such as image generators, so refusing it would
  // refuse every payload.
  if (entry.limit !== undefined) {
    const l = entry.limit
    if (!isObject(l)) return fail('The model details list has invalid size limits')
    if (l.context !== undefined) {
      if (typeof l.context !== 'number' || !Number.isFinite(l.context) || l.context < 0) {
        fail('The model details list has an invalid context size')
      }
      if ((l.context as number) > 0) details.maxInputTokens = l.context as number
    }
  }
  return { id: entry.id, details }
}

/** Fold one entry into the key's running value, clearing any field the
 * two disagree on. `conflicted` remembers a cleared field so a third entry
 * cannot bring it back. */
function merge(
  into: CommunityDetails,
  from: CommunityDetails,
  conflicted: Set<keyof CommunityDetails>,
): void {
  for (const field of Object.keys(from) as Array<keyof CommunityDetails>) {
    if (conflicted.has(field)) continue
    const incoming = from[field]
    const current = into[field]
    if (current === undefined) {
      ;(into as Record<string, unknown>)[field] = incoming
    } else if (current !== incoming) {
      delete into[field]
      conflicted.add(field)
    }
  }
}

/**
 * Check a parsed payload and turn it into details by model key. Pure.
 *
 * Throws `CommunityCatalogError` when the payload is not an object of
 * suppliers, a mapped supplier is missing or has no `models` object, a value we read has
 * the wrong type, or the mapped suppliers list no models between them.
 */
export function readCommunityCatalog(payload: unknown): CommunityCatalog {
  if (!isObject(payload)) return fail('The model details list is not a list of suppliers')
  // A mapped supplier missing outright is refused too. Reading it as empty
  // would clear every detail it gave, on what is more likely a rename.
  if (Object.keys(COMMUNITY_SUPPLIERS).some(id => !Object.hasOwn(payload, id))) {
    return fail('The model details list has a supplier with no models')
  }
  const byKey = new Map<string, CommunityDetails>()
  const conflicts = new Map<string, Set<keyof CommunityDetails>>()
  let skipped = 0
  let read = 0
  for (const [listId, supplier] of Object.entries(payload)) {
    // Own keys only: a supplier named `constructor` must not find the
    // table's inherited `Object` function and pass as one of ours.
    const ours = Object.hasOwn(COMMUNITY_SUPPLIERS, listId) ? COMMUNITY_SUPPLIERS[listId] : undefined
    if (!ours) {
      // Counted, never checked: nothing outside the table can fail us.
      if (isObject(supplier) && isObject(supplier.models)) skipped += Object.keys(supplier.models).length
      continue
    }
    if (!isObject(supplier) || !isObject(supplier.models)) {
      return fail('The model details list has a supplier with no models')
    }
    for (const entry of Object.values(supplier.models)) {
      const { id, details } = readEntry(entry)
      read++
      const key = modelKeyOf(`${ours}:${id}`, prefixResellsOtherMakers)
      const existing = byKey.get(key)
      if (!existing) {
        byKey.set(key, { ...details })
        conflicts.set(key, new Set())
      } else {
        merge(existing, details, conflicts.get(key)!)
      }
    }
  }
  if (read === 0) return fail('The model details list has no models')
  return { byKey, skipped, read }
}
