/**
 * Favicon resolver — tries to fetch a favicon URL from a target site.
 * Returns the URL string if found, undefined if not.
 *
 * Strategy:
 * 1. Fetch the HTML and look for <link rel="icon"> / <link rel="shortcut icon">
 * 2. Fall back to /favicon.ico
 *
 * Both reads go through the guarded fetcher (`infrastructure/urlFetch`)
 * under the app-under-test rules, the same ones the app scan uses: a
 * member types the variant's address, so a plain fetch here would let the
 * server be pointed at a cloud metadata address, directly or by redirect.
 */
import { APP_UNDER_TEST_POLICY, fetchRemoteDocument } from '@server/infrastructure/urlFetch/index.js'

/** How long each read may take. */
const TIMEOUT_MS = 3000
/** The most of the home page read when looking for the icon link: the
 * link sits in the page's head. */
const PAGE_READ_CAP = 256 * 1024

const FALLBACK_ICONS = ['🌐', '🚀', '🏗️', '🔬', '📦', '🎯', '⚡', '🛡️', '🧪', '🔮', '🌿', '💎']

export async function resolveFavicon(baseUrl: string): Promise<string> {
  try {
    const origin = new URL(baseUrl).origin

    // Try parsing HTML for <link rel="icon">
    const html = await fetchText(origin)
    if (html) {
      const match = html.match(/<link[^>]+rel=["'](?:shortcut )?icon["'][^>]+href=["']([^"']+)["']/i)
        || html.match(/<link[^>]+href=["']([^"']+)["'][^>]+rel=["'](?:shortcut )?icon["']/i)
      if (match?.[1]) {
        const href = match[1]
        // Resolve relative URLs
        if (href.startsWith('http')) return href
        if (href.startsWith('//')) return `https:${href}`
        return `${origin}${href.startsWith('/') ? '' : '/'}${href}`
      }
    }

    // Fall back to /favicon.ico
    const icoUrl = `${origin}/favicon.ico`
    // Only whether it answers matters, so one byte is read.
    await fetchRemoteDocument(icoUrl, { policy: APP_UNDER_TEST_POLICY, maxBytes: 1, stopAtCap: true, timeoutMs: TIMEOUT_MS })
    return icoUrl
  } catch {
    // Network errors, timeouts — fall through to emoji
  }

  // Random emoji fallback
  return FALLBACK_ICONS[Math.floor(Math.random() * FALLBACK_ICONS.length)]
}

async function fetchText(url: string): Promise<string | null> {
  try {
    const res = await fetchRemoteDocument(url, { policy: APP_UNDER_TEST_POLICY, maxBytes: PAGE_READ_CAP, stopAtCap: true, timeoutMs: TIMEOUT_MS })
    return res.bytes.toString('utf-8')
  } catch {
    return null
  }
}
