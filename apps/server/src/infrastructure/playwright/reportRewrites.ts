/**
 * Patches applied to Playwright's HTML report `index.html` before
 * we serve it to the customer.
 *
 * The iframe page (`apps/frontend/src/pages/RunReport.tsx`) wraps
 * Playwright's interactive HTML report so customers can drill into
 * trace + video without leaving OttoTester chrome. Several cosmetic
 * mismatches between PW's defaults and what the surrounding
 * OttoTester surface already provides are corrected here:
 *
 *  - **"Project: <name>"** → **"Browser: <name>"**. PW calls each
 *    engine (chromium / firefox / webkit) a "project"; in OttoTester
 *    the project IS the browser engine. The relabel was the
 *    original reason this rewriter exists.
 *
 *  - **Top "Playwright Test Report" hero block** (`.header-view`) →
 *    hidden via injected CSS. Two reasons: the OttoTester wrapper
 *    already shows the suite name + status + duration immediately
 *    above the iframe, so PW's hero duplicates that information;
 *    and the "Playwright" wordmark in the title leaks third-party
 *    branding into a customer-facing surface. PW's Apache-2.0
 *    license permits hiding it; trademark hygiene is preserved
 *    (we're not redistributing modified PW source or claiming we
 *    built the report).
 *
 *  - **`<title>` tag** → "Test results" (was "Playwright Test
 *    Report"). Same brand-hygiene reason; surfaces in the browser
 *    tab when a customer opens the report URL directly.
 *
 *  - **PW's "Copy prompt" button** under failed-test "Errors" panes
 *    → hidden via injected CSS. PW 1.49+ ships an AI-debugging
 *    affordance that copies a structured prompt about the failing
 *    test to the clipboard, intended for the operator to paste into
 *    ChatGPT / Claude. In OttoTester that's redundant (we have our
 *    own healer + analyzer agents that consume the same context
 *    automatically) and the leaked LLM prompt was confusing
 *    customers who weren't expecting raw prompt text in their test
 *    report. The wrapper div is inline-styled, rendered by React as
 *    `position: absolute; right: 16px; padding: 10px; z-index: 1`
 *    (React serializes CSS-in-JS with a space after each colon). Both
 *    `right: 16px` and the button's `min-width: 100px` are unique
 *    strings in the report bundle (each appears once at the version
 *    pinned in this repo's lockfile), so the attribute selectors
 *    below are precise.
 *
 * Defense-in-depth: the CSS injection uses `!important` so a future
 * PW refactor that changes the cascade order doesn't accidentally
 * reveal the hidden chrome. The selector list is documented; revisit
 * on every PW upgrade to confirm the class names still cover the
 * intended elements (selectors verified against `playwright-core`
 * version pinned in this repo's lockfile at change-time).
 *
 * Sub-resources (`report.css`, `report.js`, asset files) stream
 * through unmodified — only the top-level `index.html` gets touched.
 *
 * Pure string transform. No I/O, no allocations beyond the rewritten
 * string. Lives in `infrastructure/playwright/` because it's
 * mechanical adapter code for the Playwright bundle, not application
 * orchestration.
 */

/**
 * `<style>` block injected into PW's report `<head>`. Hides the
 * branded chrome we don't want surfaced to customers without
 * touching the functional surface (file list, test rows, trace
 * viewer, search, filters).
 *
 * Selector inventory (matches the version of `playwright-core`
 * pinned at change-time):
 *   - `.header-view` — the top hero block with the "Playwright
 *     Test Report" title and the run-level stats summary.
 *   - `.header-superheader` — sibling element in the same hero;
 *     belt-and-braces in case PW splits the structure across the
 *     two classes in a future minor.
 *   - `.header-title` — the title text itself; hidden directly so
 *     a deep-link that scrolls past `.header-view` doesn't show
 *     the wordmark.
 *   - `div[style*="right: 16px"][style*="position: absolute"]` —
 *     the wrapper around PW 1.49+'s "Copy prompt" AI-debug button
 *     in the error pane. Two attribute selectors combined so we
 *     don't accidentally hit any other element that happens to
 *     have `right: 16px`. See header docstring for the rationale.
 *   - `button[style*="min-width: 100px"]` — the Copy prompt button
 *     itself. Newer bundles no longer render the absolute-positioned
 *     wrapper above, so this is the rule that hides the button now.
 *     The wrapper rule stays for reports saved by older versions,
 *     which are served through this same rewrite. A test reads the
 *     installed bundle and checks the button still has this width.
 *
 * `display: none !important` rather than `visibility: hidden` so
 * the element doesn't reserve layout space — the file list slides
 * up to the top of the iframe and the OttoTester wrapper sits
 * flush above it.
 */
const HIDE_PW_CHROME_STYLE = `
<style data-ottotester="report-chrome-strip">
  .header-view, .header-superheader, .header-title { display: none !important; }
  div[style*="right: 16px"][style*="position: absolute"] { display: none !important; }
  button[style*="min-width: 100px"] { display: none !important; }
</style>
`.trim()

/**
 * Apply every report-index rewrite in one pass. Order doesn't
 * matter — none of the patches overlap.
 *
 * `applyPlaywrightReportRewrites(html)` is idempotent: re-running it
 * over already-patched HTML is a no-op (the patches use literal
 * markers that are gone after the first application).
 */
export function applyPlaywrightReportRewrites(html: string): string {
  let out = html
  // Relabel "Project: " → "Browser: " in the React bundle. Narrow
  // literal match (with the trailing colon-space) avoids touching
  // other "Project" tokens that might appear in the minified
  // bundle. The minifier has changed which quote it wraps the
  // literal in (it writes backticks today), so every quote style is
  // matched; a test reads the installed bundle to catch the next
  // change. Idempotent: after the first pass the literal is gone.
  for (const q of ['"', '`', "'"]) out = out.split(`${q}Project: ${q}`).join(`${q}Browser: ${q}`)

  // Rewrite the browser-tab title. Same idempotence story.
  out = out.replace(
    /<title>Playwright Test Report<\/title>/,
    '<title>Test results</title>',
  )

  // Inject the chrome-strip stylesheet just before `</head>` so it
  // wins the cascade against PW's bundled `report.css`. Guard
  // against re-injection (idempotence) by checking the data-
  // attribute marker on the style tag we'd add.
  if (!out.includes('data-ottotester="report-chrome-strip"')) {
    out = out.replace(/<\/head>/, `${HIDE_PW_CHROME_STYLE}</head>`)
  }

  return out
}
