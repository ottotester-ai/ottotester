/**
 * htmlToPdf — render a URL to a PDF buffer via headless Chromium.
 *
 * The mechanical primitive that powers every PDF in OttoTester. Given
 * a URL (typically a `/print/snapshot/:id` print-route URL on the
 * server's own origin), launches Chromium, navigates with
 * `waitUntil: 'networkidle'`, waits for the page to signal it's ready
 * via `data-print-ready="true"` on the document body, calls
 * `page.pdf()`, returns the buffer.
 *
 * The readiness marker is the contract the print pages opt into — set
 * once the snapshot has been fetched and the layout has settled. If
 * the marker never appears within `PRINT_READY_TIMEOUT_MS` we proceed
 * anyway with whatever's currently in the DOM, so a print route that
 * forgets to set the marker still produces *some* PDF (likely empty
 * or partial) rather than hanging the request.
 *
 * Timeouts are per-step (via `page.setDefaultTimeout`), not a single
 * end-to-end bound. Worst-case wall time is roughly the sum of the
 * step caps (navigation + marker wait + pdf), which is acceptable for
 * an interactive Download in v1. A true end-to-end timeout
 * (`Promise.race` with a hard cap) lands when we see real stuck
 * renders in production.
 *
 * Launch-per-request in v1 — ~1s overhead, tolerable
 * for interactive Download. Browser pooling lands when measured slow.
 *
 * The same Chromium binary OttoTester already ships for running
 * customer Playwright tests is reused — no new dependency.
 *
 * ── Branding (header + footer) ──────────────────────────────────────
 * Branded header (OttoTester wordmark image, left-aligned) +
 * paginated footer (`Page X of Y` + date) are ENABLED BY DEFAULT.
 *
 * Header history: text-only → apple-touch-icon + text → full
 * `wordmark-light.png` image at 28px (current).
 * See `branding.ts` for the full thread + size-risk notes.
 *
 * Callers can disable branding per-endpoint with
 * `enableBranding: false` — useful for one-off renders where the
 * extra margin reservation would crowd content (none today, but
 * the escape hatch stays).
 */
import { chromium, type LaunchOptions } from 'playwright'
import { HEADER_TEMPLATE, buildFooterTemplate } from './branding.js'

/** Per-step Playwright timeout — covers each `goto` / `waitForSelector`
 * / `pdf` call. Applied via `page.setDefaultTimeout`. */
const STEP_TIMEOUT_MS = 30_000

/** Timeout for the `data-print-ready` marker. Strictly shorter than
 * the overall step timeout so a print route that genuinely forgets to
 * set the marker still produces *some* PDF (rather than chewing up
 * the full step budget) — the fallback at the call site captures
 * whatever's in the DOM. Was 10s; bumped to 20s after observing
 * dev-mode cold paths (Vite first-compile + initial snapshot fetch)
 * exceed 10s and silently fall back to an empty DOM. Held below the
 * 30s `STEP_TIMEOUT_MS` so the fail-fast intent of this constant
 * remains intact — a broken route surfaces in ~20s, leaving ~10s for
 * `page.pdf()` itself. Production paths are sub-second either way. */
const PRINT_READY_TIMEOUT_MS = 20_000

export interface RenderUrlToPdfOptions {
  /** URL the headless browser navigates to. Typically a print route
   * on the same server's origin. */
  url: string
  /** PDF page format — defaults to `'Letter'`. */
  format?: 'Letter' | 'A4'
  /** PDF margins in inches/cm strings (e.g. `'0.5in'`). Defaults to
   * `0.4in` on all sides; bumped to `0.6in` top / `0.5in` bottom
   * when `enableBranding: true` to give the templates room. The
   * top margin history: 0.6in (initial) → 1.0in (when the icon
   * grew to 56px) → back to 0.6in when the
   * logo switched to the wordmark image at 28px (matches the
   * in-app `h-7` Header logo size). */
  margin?: {
    top?: string
    right?: string
    bottom?: string
    left?: string
  }
  /** Viewport width in CSS px (defaults to 1024). The print layout
   * should design for a fixed width so paging is predictable. */
  viewportWidth?: number
  /** Override the header template — only honored when
   * `enableBranding: true`. Defaults to the OttoTester wordmark
   * image left-aligned (see `branding.ts`). */
  headerTemplate?: string
  /** Override the footer template — only honored when
   * `enableBranding: true`. Defaults to "YYYY-MM-DD" on the left +
   * "Page X of Y" on the right (see `branding.ts`). */
  footerTemplate?: string
  /** Enable Chromium's branded header (text-only OttoTester
   * wordmark) + paginated footer (`Page X of Y` + date).
   * **Defaults to TRUE** — the earlier default-off was a hotfix
   * for an earlier blank-PDF regression, traced to an
   * inline base64 image. The current text-only templates don't
   * have that risk. Set explicitly to `false` to suppress
   * branding for a specific endpoint. */
  enableBranding?: boolean
  /** Optional Chromium launch options for tests / advanced callers.
   * v1 callers leave this default. */
  launchOptions?: LaunchOptions
}

/**
 * Render a URL to a PDF buffer. Throws on navigation failure,
 * render timeout, or Chromium crash — the route layer catches and
 * maps to a 5xx with a clear message.
 */
export async function renderUrlToPdf(opts: RenderUrlToPdfOptions): Promise<Buffer> {
  // `--no-sandbox` and `--disable-dev-shm-usage` are the standard
  // headless-in-docker flags. The first lets Chromium run as root in
  // a container; the second routes shared memory to /tmp so the
  // default 64MB /dev/shm doesn't OOM the renderer.
  const browser = await chromium.launch({
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
    ...opts.launchOptions,
  })
  try {
    const context = await browser.newContext({
      viewport: { width: opts.viewportWidth ?? 1024, height: 1320 },
    })
    const page = await context.newPage()
    page.setDefaultTimeout(STEP_TIMEOUT_MS)

    // Forward the headless page's diagnostic events to server
    // stderr. KEPT as standing instrumentation (not just temporary
    // debugging — an earlier blank-PDF root cause would have been a
    // black box without this).
    //
    // Event handlers only fire on actual events, so a healthy
    // render emits ~zero lines; failures emit exactly what's
    // needed to diagnose them. Net-zero overhead in steady state.
    //   - `console`        — anything `console.log/warn/error` from
    //                        the React print page
    //   - `pageerror`      — uncaught exception in the page's JS
    //                        (the React-crash signal)
    //   - `requestfailed`  — network failure on a sub-resource
    //   - `response` ≥400  — non-2xx response (snapshot fetch,
    //                        asset load, etc.); 2xx skipped to
    //                        avoid spamming the happy path
    page.on('console', (msg) => {
      console.log(`[pdf:page:${msg.type()}] ${msg.text()}`)
    })
    page.on('pageerror', (err) => {
      console.error(`[pdf:page:error] ${err.message}\n${err.stack ?? ''}`)
    })
    page.on('requestfailed', (req) => {
      console.warn(
        `[pdf:page:request-failed] ${req.method()} ${req.url()} — ${
          req.failure()?.errorText ?? 'unknown'
        }`,
      )
    })
    page.on('response', (res) => {
      if (res.status() >= 400) {
        console.warn(`[pdf:page:response] ${res.status()} ${res.url()}`)
      }
    })

    await page.goto(opts.url, { waitUntil: 'networkidle' })

    // Print pages signal readiness via `<body data-print-ready="true">`.
    // Fall back gracefully when the marker never appears so a broken
    // print route still produces *some* output rather than hanging.
    try {
      await page.waitForSelector('body[data-print-ready="true"]', {
        timeout: PRINT_READY_TIMEOUT_MS,
      })
    } catch {
      // Soft-fail: log and continue — the PDF will reflect whatever
      // has rendered so far. A truly empty page still PDFs as a blank
      // sheet, which is at least diagnosable.
      console.warn(
        `[pdf] print route at ${opts.url} did not signal data-print-ready ` +
          `within ${PRINT_READY_TIMEOUT_MS}ms; falling back to current DOM`,
      )
    }

    // Branding defaults ON. Explicit `false` opts out;
    // anything else (true / undefined) enables. When enabled, the
    // top / bottom margins expand to give the templates room
    // (0.6in top / 0.5in bottom). Top was 1.0in briefly when the
    // icon was 56px tall; switching to the 28px wordmark image
    // dropped the top back to 0.6in.
    const displayHeaderFooter = opts.enableBranding !== false
    const margin = {
      top: opts.margin?.top ?? (displayHeaderFooter ? '0.6in' : '0.4in'),
      right: opts.margin?.right ?? '0.4in',
      bottom: opts.margin?.bottom ?? (displayHeaderFooter ? '0.5in' : '0.4in'),
      left: opts.margin?.left ?? '0.4in',
    }

    const buffer = await page.pdf({
      format: opts.format ?? 'Letter',
      printBackground: true,
      margin,
      displayHeaderFooter,
      ...(displayHeaderFooter
        ? {
            headerTemplate: opts.headerTemplate ?? HEADER_TEMPLATE,
            footerTemplate: opts.footerTemplate ?? buildFooterTemplate(),
          }
        : {}),
    })
    return buffer
  } finally {
    await browser.close()
  }
}
