/**
 * Ask a supplier which models this install's key can reach.
 *
 * **Why this is not a fourth catalog source.** The three sources in
 * `./sources.ts` fetch price lists and write prices. A supplier's own model
 * list carries no prices at all. It answers a different question, "can this
 * install call it", and its result goes only into `listedBySupplierAt`.
 * Routing it through the price runner would mean inventing price rows.
 *
 * **No supplier is named here.** Where a supplier's list lives, how it
 * pages and how it wants its key are on the supplier's own entry in the
 * adapter table (`supplierModelList`). This file only walks the pages.
 *
 * **Nothing here logs the credential**, for the reasons in
 * `./accountCatalog.ts`, whose `safeFailure` is reused so the two cannot
 * drift on what a failure message may contain.
 *
 * Layer: `infrastructure/`, an HTTP client beside the catalog clients.
 */
import { supplierModelList, type SupplierId, type SupplierModelList } from '@server/infrastructure/llm/modelClients.js'
import { apiKeyFor, baseUrlFor } from '@server/infrastructure/llm/supplierSettings.js'
import { safeFailure } from './accountCatalog.js'
import { KeyRejectedError, type RefreshLog } from './rateCard.js'



/** Same budget as the account catalog: a daily job with nothing waiting. */
const FETCH_TIMEOUT_MS = 15_000

/** A stop for a list that never says it is done. No supplier has close to
 * this many pages; reaching it means the paging is broken, and a broken
 * listing must fail rather than stamp half a list as the whole one. */
const MAX_PAGES = 50

/** Whether this supplier lists its models directly and is set up to. */
export function supplierListingEnabled(supplier: SupplierId): boolean {
  return supplierModelList(supplier) !== undefined && Boolean(apiKeyFor(supplier))
}

/** What a supplier listed, as catalog names (`<supplier>:<id>`). */
export interface SupplierModelIds {
  ids: string[]
  /** Listed ids with no fixed price. They never get a placeholder row. */
  noFixedPrice: string[]
}

/**
 * Every model the supplier lists to this install's key, as catalog names
 * (`<supplier>:<id>`), and which of them have no fixed price.
 *
 * Throws on any failure, including a page it cannot read, so the caller
 * keeps the previous listing. Returning a partial list would clear the
 * date on every model past the failed page.
 */
export async function fetchSupplierModelIds(
  supplier: SupplierId,
  log: RefreshLog,
): Promise<SupplierModelIds> {
  const list = supplierModelList(supplier)
  const apiKey = apiKeyFor(supplier)
  if (!list || !apiKey) throw new Error(`${supplier} has no model list or no key on this install`)

  let url: string | undefined = list.url(baseUrlFor(supplier))
  const host = new URL(url).host
  log('info', `fetching the model list from ${host}`)

  const ids = new Set<string>()
  const noFixedPrice = new Set<string>()
  for (let page = 0; url; page++) {
    if (page >= MAX_PAGES) throw new Error(`${host}: the model list did not end after ${MAX_PAGES} pages`)
    let response: Response
    try {
      response = await fetch(url, {
        headers: { ...list.headers(apiKey), Accept: 'application/json' },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
    } catch (err) {
      throw new Error(`could not reach ${host}: ${safeFailure(err)}`)
    }
    if (response.status === 401 || response.status === 403) {
      throw new KeyRejectedError(`${host}: the key was rejected`)
    }
    if (!response.ok) throw new Error(`${host}: it answered ${response.status}`)
    let body: unknown
    try {
      body = await response.json()
    } catch {
      throw new Error(`${host} answered with something that is not JSON`)
    }
    let read: ReturnType<SupplierModelList['readPage']>
    try {
      read = list.readPage(body, url)
    } catch (err) {
      throw new Error(`${host}: ${err instanceof Error ? err.message : 'the model list could not be read'}`)
    }
    for (const id of read.ids) ids.add(`${supplier}:${id}`)
    for (const id of read.noFixedPrice ?? []) noFixedPrice.add(`${supplier}:${id}`)
    url = read.next
  }
  log('info', `${host} lists ${ids.size} model(s)`)
  return { ids: [...ids], noFixedPrice: [...noFixedPrice] }
}
