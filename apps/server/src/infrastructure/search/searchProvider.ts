/**
 * Provider-agnostic web-search interface.
 *
 * The scanner agent uses this to escalate when its first LLM call comes
 * back with empty applicationSummary AND empty applicationDomain —
 * typically because the landing page is a JS-rendered SPA shell with
 * no extractable HTML body.
 * One search per scan, top-K snippets fed back into a Call 1 retry.
 *
 * Tavily is the v1 implementation. The interface is provider-agnostic so
 * a different backend (Brave, SerpAPI, internal) can be swapped without
 * touching the scanner. `getSearchProvider()` returns null when no key is
 * configured — callers must handle the null path (the scanner skips
 * escalation, downstream agents fall back to generic openers).
 *
 * ── Refactor reminder ────────────────────────────────────────────────
 * This file lives under `infrastructure/search/` (a backend-abstraction folder)
 * rather than `application/mcp/tools/` (LLM tool definitions) by design:
 * Path A — what we ship today — has the scanner CODE call this provider
 * directly, never exposing it as a tool to the LLM. The contents of
 * `application/mcp/tools/` are OpenAI tool definitions (schemas the model
 * sees and dispatches via tool-calling) — a different concern.
 *
 * If/when we move to Path B (agent loop with `web_search` as an LLM
 * tool the model invokes during exploration), introduce a thin
 * `application/mcp/tools/webSearch.ts` containing JUST the tool DEFINITION
 * (name, description, parameters schema) and have its handler dispatch
 * to `getSearchProvider()` here. The backend abstraction stays put;
 * the LLM-facing wrapper lands alongside the other tool definitions.
 * Don't merge the two — the abstraction layer is reused, but tool
 * definitions and HTTP clients have different shapes and lifecycles.
 */
import { TavilyProvider } from './tavilyProvider.js'

export interface SearchProvider {
  /** Identifier surfaced in logs and Langfuse spans. */
  name: string
  /** Issue a single search query. Implementations time-box the request,
   * never throw on transient failure (return [] instead) — the scanner
   * treats search as best-effort. */
  search(
    query: string,
    opts?: { maxResults?: number; signal?: AbortSignal },
  ): Promise<SearchResult[]>
}

export interface SearchResult {
  title: string
  url: string
  /** Short relevant text from the page; mapped from Tavily's `content`
   * field. Length is provider-dependent but typically 100-300 chars. */
  snippet: string
}

/** Cache the provider instance per process. `null` means "no provider
 * configured"; `undefined` means "haven't checked yet" and the next
 * call will re-resolve from env. */
let _provider: SearchProvider | null | undefined

/** Resolve the configured search provider from environment. Returns
 * null when no provider key is present. Memoized — subsequent calls
 * skip the env read. Callers must handle the null path. */
export function getSearchProvider(): SearchProvider | null {
  if (_provider !== undefined) return _provider
  const tavilyKey = process.env.TAVILY_API_KEY?.trim()
  _provider = tavilyKey ? new TavilyProvider(tavilyKey) : null
  return _provider
}

/** Test seam — reset the memoized provider. Pass `undefined` to clear
 * the cache (next call re-resolves from env), or pass an explicit
 * mock to inject one. Production code never calls this. */
export function _resetSearchProviderForTest(injected?: SearchProvider | null): void {
  _provider = injected
}
