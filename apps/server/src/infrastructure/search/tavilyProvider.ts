/**
 * Tavily search provider.
 *
 * Thin HTTP client over Tavily's `/search` endpoint. Time-boxed so a
 * stalled provider can't block a scan indefinitely. On transient
 * failure (network error, non-2xx response, timeout) returns []
 * rather than throwing — the scanner is a best-effort caller.
 *
 * Free tier covers 1000 searches/month; beyond that ~$0.005/search.
 * The scanner only fires when its first LLM call came back empty,
 * so natural usage is bounded by the SPA-shell rate.
 */
import type { SearchProvider, SearchResult } from './searchProvider.js'

const TAVILY_URL = 'https://api.tavily.com/search'
const SEARCH_TIMEOUT_MS = 10_000

interface TavilyResponse {
  results?: Array<{
    title?: string
    url?: string
    content?: string
    score?: number
  }>
}

export class TavilyProvider implements SearchProvider {
  readonly name = 'tavily'
  constructor(private readonly apiKey: string) {}

  async search(
    query: string,
    opts?: { maxResults?: number; signal?: AbortSignal },
  ): Promise<SearchResult[]> {
    // Combine caller's signal (if any) with our own timeout — a stalled
    // Tavily call shouldn't block the scan past SEARCH_TIMEOUT_MS even
    // if the caller didn't pass a signal. Using AbortSignal.any so
    // EITHER trigger aborts the fetch (Node 20.3+; repo targets >=26.13).
    const timeoutController = new AbortController()
    const timer = setTimeout(() => timeoutController.abort(), SEARCH_TIMEOUT_MS)
    const signal = opts?.signal
      ? AbortSignal.any([opts.signal, timeoutController.signal])
      : timeoutController.signal

    try {
      const res = await fetch(TAVILY_URL, {
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          api_key: this.apiKey,
          query,
          search_depth: 'basic',
          max_results: opts?.maxResults ?? 3,
          include_answer: false,
          include_raw_content: false,
        }),
      })
      if (!res.ok) {
        const body = await res.text().catch(() => '')
        console.warn(`[tavily] HTTP ${res.status}: ${body.slice(0, 200)}`)
        return []
      }
      const data = (await res.json()) as TavilyResponse
      return (data.results ?? []).map(r => ({
        title: r.title ?? '',
        url: r.url ?? '',
        snippet: r.content ?? '',
      }))
    } catch (err) {
      // Best-effort: never throw. Scanner falls through to no-search path.
      const msg = err instanceof Error ? err.message : String(err)
      console.warn(`[tavily] search failed: ${msg}`)
      return []
    } finally {
      clearTimeout(timer)
    }
  }
}
