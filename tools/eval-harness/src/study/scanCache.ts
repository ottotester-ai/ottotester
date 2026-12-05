/**
 * In-memory scan cache for the study runner.
 *
 * Keyed by `siteUrl`. The first trial that targets a given URL pays
 * the scanner cost (`SCANNER_MODEL` × scan duration) and the auto-
 * promote backfill cost; the result is stashed here. Subsequent
 * trials that target the same URL skip both — the runner reads the
 * cached scan and pre-fills the new variant's `scan` field + the new
 * application's context fields at create time.
 *
 * Scope is per-process (one study invocation). Two reasons not to
 * persist:
 *   1. The AUT may drift between study sessions; caching across
 *      processes would mask that drift silently.
 *   2. The cache holds opaque scan blobs whose shape may evolve; an
 *      on-disk cache would need a versioning story.
 *
 * Two scenarios that happen to share a siteUrl share the cache.
 * That's intentional: the scan output is a function of the URL, not
 * the scenario name.
 */
import type { CachedScan } from './types.js'

export class ScanCache {
  private byUrl = new Map<string, CachedScan>()

  get(siteUrl: string): CachedScan | undefined {
    return this.byUrl.get(normalize(siteUrl))
  }

  set(siteUrl: string, value: CachedScan): void {
    this.byUrl.set(normalize(siteUrl), value)
  }

  has(siteUrl: string): boolean {
    return this.byUrl.has(normalize(siteUrl))
  }

  size(): number {
    return this.byUrl.size
  }

  /** Diagnostic — return the URLs we've cached, sorted, for logging. */
  urls(): string[] {
    return [...this.byUrl.keys()].sort()
  }
}

/** Normalize a URL into a stable cache key. Trims whitespace, lowers
 * the scheme + host, drops a trailing slash from the path. Two URLs
 * that only differ in those cosmetic dimensions share scan cache. */
function normalize(siteUrl: string): string {
  const trimmed = siteUrl.trim()
  try {
    const u = new URL(trimmed)
    u.hash = ''
    // Don't drop the search string — query params may select a
    // different app variant (e.g. `?tenant=acme`) that legitimately
    // deserves its own scan.
    const path = u.pathname.replace(/\/+$/, '') || '/'
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${path}${u.search}`
  } catch {
    // Not a parseable URL — return the input as-is (case-sensitive).
    // The corpus loader validates siteUrl is a non-empty string but
    // doesn't enforce URL parseability; falling back keeps the cache
    // working at the cost of treating syntactically different forms
    // as distinct keys.
    return trimmed
  }
}
