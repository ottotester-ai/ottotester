/**
 * PDF header / footer branding — pure templates Chromium injects
 * via `displayHeaderFooter: true` on `page.pdf()`.
 *
 * ── History (the blank-PDF lesson + the iterations since) ──────────
 * The first version shipped branding with an inline base64
 * OttoTester wordmark (~190KB data URL). Result: every PDF rendered
 * as a totally blank page. A revert set `enableBranding: false` by
 * default. The next change re-enabled it with TEXT-ONLY templates
 * (no image). Another added the small `apple-touch-icon` (Otto
 * goggles, ~9KB base64) alongside the text wordmark (composite
 * "icon + brand name"). The current version switched to the full
 * `wordmark-light.png` (~173KB base64, the same size range that took
 * down the first version) per explicit user feedback that the
 * apple-touch tile read "terrible" in the header.
 *
 * The size risk is now back. We're betting that the first version's
 * blank-PDF cascade was caused by something else (the cold-compile
 * timeout, fixed separately) rather than the inline image size per se.
 * If PDFs go blank again, the one-line revert is to swap the
 * resolver target back to `apple-touch-icon.png` or null out
 * `WORDMARK_DATA_URL` for a text-free empty header.
 *
 * ── Chromium quirks pinned by the templates ─────────────────────────
 *   - Default `font-size` in the header/footer rendering context
 *     is `0px`. Every template MUST set an explicit `font-size`
 *     even when no text is rendered, or layout collapses.
 *   - `<span class="pageNumber">` and `<span class="totalPages">`
 *     are Chromium's exact substitution targets — any rename
 *     breaks "Page X of Y" silently.
 *   - Header/footer context runs ISOLATED from the page's
 *     network stack. External `<img src>` loads race the
 *     snapshot; inlining as data URL avoids the race.
 */
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Resolve the OttoTester wordmark PNG once at module init, encode
 * as a data URL, cache forever. Switched from the small
 * `apple-touch-icon` (iOS-tile-shaped goggles only) to
 * `wordmark-light.png` (the actual brand wordmark — goggles +
 * "OttoTester" text together) at the user's request after the
 * apple-touch tile read "terrible" in the PDF header context.
 *
 * Layout anchoring:
 *   - dev (tsx): module URL → `src/infrastructure/pdf/branding.ts`;
 *     asset lives at `src/assets/wordmark-light.png` →
 *     `../../assets/wordmark-light.png`.
 *   - prod (esbuild): module URL → `dist/index.js`; asset mirrored
 *     by `apps/server/scripts/build.mjs` to
 *     `dist/assets/wordmark-light.png` → `./assets/wordmark-light.png`.
 *
 * **Size risk:** `wordmark-light.png` is ~130KB (~173KB base64).
 * That's in the same size range as the wordmark inline that
 * triggered the blank-PDF cascade in the first version. Root cause was never
 * 100% pinned to the image; could have been a concurrent
 * cold-compile issue. We're trying it again now — if PDFs blank,
 * one-line revert is `WORDMARK_DATA_URL` back to `apple-touch-icon`
 * or `null` for text-only.
 *
 * Failure mode: missing asset → null. Header template falls back
 * to empty (no broken-image icon). Cosmetic regression, not a
 * reason to deny the download.
 */
function resolveWordmarkDataUrl(): string | null {
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    resolve(here, '../../assets/wordmark-light.png'), // dev layout (src/)
    resolve(here, './assets/wordmark-light.png'),     // prod layout (dist/)
  ]
  for (const candidate of candidates) {
    try {
      const buf = readFileSync(candidate)
      return `data:image/png;base64,${buf.toString('base64')}`
    } catch {
      // Try the next candidate; only warn if all fail.
    }
  }
  console.warn(
    '[pdf] wordmark-light.png not found in src/assets/ or dist/assets/; ' +
      'PDFs will render without a logo.',
  )
  return null
}

/** Resolved at module init — null if the asset is missing. */
export const WORDMARK_DATA_URL = resolveWordmarkDataUrl()

/**
 * Default PDF header — OttoTester wordmark image (goggles + brand
 * text in one PNG), left-aligned. Sized to 28px tall to match the
 * in-app Header (`h-7` Tailwind class) in light theme — the user
 * specifically asked for visual parity with the live app's
 * wordmark size.
 *
 * No separate `<span>OttoTester</span>` — the wordmark image
 * carries the brand text. The previous icon-only + adjacent text
 * approach was a workaround for the small apple-touch-icon
 * shape; that constraint is gone now.
 *
 * Width: `auto` so the wordmark keeps its native aspect ratio
 * (~3:1 — image is ~1024×347 source).
 *
 * If the wordmark asset is missing (resolver returned null), the
 * template degrades to an empty header zone — no broken-image
 * icon, just nothing where the logo would be. The margin
 * reservation stays the same so the body layout doesn't shift.
 */
export const HEADER_TEMPLATE = `
<div style="width:100%;padding:0 0.4in;box-sizing:border-box;display:flex;justify-content:flex-start;align-items:center;font-size:8px;">
  ${
    WORDMARK_DATA_URL
      ? `<img src="${WORDMARK_DATA_URL}" alt="OttoTester" style="height:28px;width:auto;display:block;" />`
      : ''
  }
</div>
`.trim()

/**
 * Build the footer template with today's date baked in. Called
 * per request (not at module init) so long-running processes
 * always print today's date.
 *
 * The `<span class="pageNumber">` and `<span class="totalPages">`
 * placeholders are Chromium's built-in substitutions — populated
 * per rendered page with no JS evaluation needed. The literal
 * "Page" prefix is part of the public contract (review caught
 * its earlier absence).
 */
export function buildFooterTemplate(now: Date = new Date()): string {
  const date = now.toISOString().slice(0, 10) // YYYY-MM-DD
  return `
<div style="width:100%;padding:0 0.4in;box-sizing:border-box;display:flex;justify-content:space-between;align-items:center;font-size:8px;color:#888;">
  <span>${date}</span>
  <span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span>
</div>
`.trim()
}
