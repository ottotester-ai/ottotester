/**
 * Variant scanner agent.
 *
 * Lifecycle: runs once when a variant is created (or when the user
 * re-scans). Produces a structured `IScanResult` capturing what the
 * landing page is, what frontend framework it uses, whether auth is
 * required, and what high-level domain/usage-context the variant
 * represents.
 *
 * Implementation: two LLM calls + regex-based detections. No browser
 * (ADR 0020). SPA pages where JS-rendered content isn't visible to plain
 * HTTP fetch surface as `scanLimited: true` so the planner can do real
 * exploration on the first run with MCP.
 *
 * For the same reason the sign-in answer has three values: `true` (a
 * form was seen), `false` (a page with real text and no form) and `null`
 * (the downloaded page may be incomplete, so the scan couldn't tell). A
 * form a page's own scripts draw is never in the download, and saving
 * "no sign-in" for such a page states a guess as a fact. See
 * `authRequiredFrom`.
 *
 * Two-call split:
 *   Call 1 — { applicationSummary, applicationDomain }: structured JSON,
 *            ~256 chars summary, short domain label. Cheap, scoped to
 *            "what is this app."
 *   Call 2 — applicationUsageContext: focused directive prompt, plain-
 *            text output, ~80 words. Reads Call 1's output as context.
 *            Quality benefits from a single-purpose prompt rather than
 *            being a third field in a multi-field JSON.
 *
 * Both calls now route through `callLlm` instead of the OpenAI
 * SDK directly. The two structured outputs are extracted via forced
 * AI-SDK tools (`submitScan` for Call 1 / its retry, `submitContext`
 * for Call 2) — same pattern as the auditor's `submitAudit` and the
 * extractor's `done` tools. The per-scan Langfuse trace's id is
 * passed as `traceId` so each generation nests under the scan trace
 * alongside the existing `trace.span(...)` I/O capture.
 */
import { tool, type ToolSet } from 'ai'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import {
  trace as otelTrace,
  context as otelContext,
  SpanStatusCode,
  type Context,
} from '@opentelemetry/api'
import type { IScanResult } from '@server/domain/variants/index.js'
import { callLlm, resolveGateTimeoutMs } from '@server/infrastructure/llm/index.js'
import type { LlmUsageSink } from '@server/infrastructure/llm/usageSink.js'
import type { CallBilling } from '@server/infrastructure/llm/index.js'
import {
  buildScanLlmPrompt,
  buildScanLlmRetryPrompt,
  buildUsageContextLlmPrompt,
  buildScannerClassifySystemPrompt,
  buildScannerClassifyWithSearchSystemPrompt,
  buildScannerUsageContextSystemPrompt,
  type ComposedPrompt,
} from './prompts/scanner.js'
import { getSearchProvider, type SearchResult } from '@server/infrastructure/search/searchProvider.js'
import { getProvider } from '@server/infrastructure/observability/index.js'
import {
  detectTechnologies,
  joinedDisplayNames,
  detectTechnologiesInBundle,
  mergeDetections,
} from '@server/infrastructure/frameworkDetection/index.js'
import { resolveAgentConfig, type ResolvedAgentConfig } from './resolveAgentConfig.js'
import type { IAgentModelDefaults } from '@server/db/models/AppSettings.js'
import type { IncomingHttpHeaders } from 'node:http'
import { APP_UNDER_TEST_POLICY, fetchRemoteDocument } from '@server/infrastructure/urlFetch/index.js'

const tracer = otelTrace.getTracer('ottotester')

const FETCH_TIMEOUT = 10_000

/** Most of a page the scan reads. Everything it looks for (sign-in
 * fields, framework markers, the entry script) sits near the top, and a
 * cap keeps a huge or endless answer from filling memory. */
const PAGE_READ_CAP = 5 * 1024 * 1024

/** Sent on every scan request. `identity` asks for an uncompressed body,
 * so the caps count the bytes the scan actually reads. */
const SCAN_REQUEST_HEADERS: Record<string, string> = {
  'user-agent': 'ottotester variant scanner',
  'accept-encoding': 'identity',
  accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
}

/** Node's headers carry a repeated header (`set-cookie`) as a list. The
 * detector wants one string per header, joined the way a browser's
 * `Headers` joins them. */
function flattenHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue
    out[name] = Array.isArray(value) ? value.join(', ') : value
  }
  return out
}

// ── Framework detection ───────────────────────────────────────────────
//
// `detectTechnologies` from `infrastructure/frameworkDetection/` reads
// the HTML and headers we already have against its own table of
// framework signatures, one for each framework the prompt rules act on.
// The scanner joins the display names into the `framework` string that
// `getFrameworkRules(framework)` matches.

// ── Auth detection ────────────────────────────────────────────────────

function detectAuthFields(html: string): string[] {
  const fields: string[] = []
  const inputRe = /<input[^>]*?(?:name|id|type)=["']([^"']+)["'][^>]*>/gi
  let match
  while ((match = inputRe.exec(html)) !== null) {
    const tag = match[0].toLowerCase()
    if (tag.includes('type="password"') || tag.includes("type='password'")) {
      fields.push('password')
    } else if (/name=["'](user|login|email)/i.test(tag)) {
      const nameMatch = tag.match(/name=["']([^"']+)["']/)
      if (nameMatch) fields.push(nameMatch[1])
    }
  }
  return [...new Set(fields)]
}

// ── Auth-candidate detection (catalog-agnostic) ───────────────────────
//
// Records off-origin auth URLs the scanner OBSERVED, so the fixtures
// resolver (run-start L2) can match them against the curated sign-in-
// helper catalog WITHOUT the planner LLM and WITHOUT relying on landing-
// page form detection (`authRequired`) — the gap that left redirect-
// based IdPs like Login.gov unmatched. DETECTION ONLY: this function has
// zero knowledge of which IdPs are curated; it just reports what it saw.
// Selection (is this Login.gov?) lives in the fixtures module.
//
// Two signals, no NEW network traffic: the scanner's page download already
// follows 30x redirects, so its `finalUrl` is the post-redirect URL the
// page already landed on; and the anchors are parsed from HTML already in
// hand.

/** An anchor/redirect reads as an auth entry point. Deliberately broad —
 * false candidates are harmless (L2 only acts on a catalog *pattern*
 * match; a non-matching candidate is silently ignored), but a missed
 * candidate costs the whole deterministic path. */
const AUTH_LINK_RE = /sign[\s-]?in|sign[\s-]?on|log[\s-]?in|login|\bsso\b|\bauth\b|secure/i

/** Compare the registrable-ish domain (last two labels) of two hostnames.
 * Cheap PSL-free approximation: `app.gov` vs `www.app.gov` → same site
 * (a protocol/www redirect, NOT an IdP); `app.gov` vs `secure.login.gov`
 * → different site (an IdP gateway). Good enough for the gov/com hosts
 * this targets; a multi-label public-suffix edge (`x.co.uk`) only risks
 * a harmless extra candidate, never a wrong fixture. */
function sameRegistrableSite(a: string, b: string): boolean {
  const tail = (h: string): string => h.toLowerCase().split('.').slice(-2).join('.')
  return tail(a) === tail(b)
}

/** Observe off-origin auth URLs from a landing page. `requestedUrl` is
 * what we asked for; `finalUrl` is where `fetch` actually landed after
 * following redirects (may equal requestedUrl). Returns provenance-
 * tagged candidates; empty when the page has no off-origin auth entry. */
export function detectAuthCandidates(
  html: string,
  requestedUrl: string,
  finalUrl: string,
): { url: string; source: 'redirect' | 'href' }[] {
  const candidates: { url: string; source: 'redirect' | 'href' }[] = []
  const seen = new Set<string>()
  let reqHost: string
  try {
    reqHost = new URL(requestedUrl).hostname
  } catch {
    return candidates
  }
  // The HTML we parse is the body of `finalUrl` (fetch followed any
  // redirect), so relative anchor hrefs resolve against finalUrl — NOT
  // the pre-redirect requestedUrl. Fall back to requestedUrl if finalUrl
  // is unparseable. (Off-origin is still measured against the app's own
  // site, reqHost — we want links that leave the app.)
  let docBase = requestedUrl
  try {
    docBase = new URL(finalUrl).href
  } catch { /* keep requestedUrl */ }
  const push = (url: string, source: 'redirect' | 'href'): void => {
    if (seen.has(url)) return
    seen.add(url)
    candidates.push({ url, source })
  }

  // Signal 1 — the existing fetch already followed a redirect to a
  // DIFFERENT registrable site. Almost always an IdP gateway. Guarded by
  // registrable-site difference so a plain http→https or apex→www hop
  // (same site, different origin) isn't mistaken for an IdP.
  try {
    const finalHost = new URL(finalUrl).hostname
    if (finalHost && !sameRegistrableSite(finalHost, reqHost)) {
      push(new URL(finalUrl).href, 'redirect')
    }
  } catch { /* malformed finalUrl — skip */ }

  // Signal 2 — an off-origin anchor whose text or href reads as an auth
  // entry point ("Sign in with Login.gov" linking to secure.login.gov).
  const linkRe = /<a\s[^>]*href=["']([^"'#]+)["'][^>]*>([^<]*)</gi
  let m: RegExpExecArray | null
  while ((m = linkRe.exec(html)) !== null) {
    const [, href, text] = m
    let abs: URL
    try {
      abs = new URL(href, docBase)
    } catch {
      continue
    }
    if (abs.protocol !== 'http:' && abs.protocol !== 'https:') continue
    if (sameRegistrableSite(abs.hostname, reqHost)) continue // same site — not an IdP redirect
    if (AUTH_LINK_RE.test(text) || AUTH_LINK_RE.test(abs.href)) {
      push(abs.href, 'href')
    }
  }
  return candidates
}

// ── Login-wall detection ──────────────────────────────────────────────

/**
 * Whether a sign-in gates the page: `true`, `false`, or `null` when the
 * scan couldn't tell.
 *
 * Two or more sign-in fields is a form. Otherwise the answer is `null`
 * when the page has almost no text (`strippedText` under
 * `THIN_BODY_CHARS`, the same measure the login-wall and shell checks
 * use) and loads at least one script from a file. Such a page is drawn
 * by that script, so a form may be there once it runs; the OrangeHRM
 * login page is 189 characters of text, two classic script tags and an
 * `<auth-login>` element. A page with real text, or with no script to
 * draw anything, is `false`, as before.
 *
 * Deliberately wider than `isClientRenderedShell`, which needs exactly
 * one module script and so misses classic bundles like OrangeHRM's. That
 * rule also turns off the summary prompt and starts the bundle read, so
 * it is left as it is: this one only answers the sign-in question.
 */
function authRequiredFrom(html: string, authFieldCount: number): boolean | null {
  if (authFieldCount >= 2) return true
  if (strippedText(html).length < THIN_BODY_CHARS && loadsScriptFile(html)) return null
  return false
}

/** Whether the page loads a script from a file, module or classic. An
 * inline script carries its own code and is not counted.
 *
 * Takes every way HTML lets `src` be written: quoted either way or not
 * at all, with or without spaces around `=`. The space before `src` keeps
 * an attribute that merely ends in it, like `data-src`, from counting. */
function loadsScriptFile(html: string): boolean {
  return /<script\b[^>]*\ssrc\s*=\s*(?:"[^"]+"|'[^']+'|[^\s"'>]+)/i.test(html)
}

function isLoginWalled(html: string, authFieldCount: number): boolean {
  if (authFieldCount < 2) return false
  return strippedText(html).length < THIN_BODY_CHARS
}

// ── Rendering type ────────────────────────────────────────────────────

/** Body text with scripts, styles and tags removed. The measure both
 * `isLoginWalled` and {@link isClientRenderedShell} judge a page by. */
function strippedText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Text below this is "nothing to read" — a mount point and maybe a
 * noscript line. Shared with `isLoginWalled`, which has used it since it
 * was written, so the two agree on what a thin page is. */
const THIN_BODY_CHARS = 1500

/**
 * A page whose content is built in the browser.
 *
 * Two conditions, both required. No meaningful text once scripts, styles
 * and tags are stripped — and EXACTLY ONE external `type="module"` script,
 * which is the entry chunk a bundler emits.
 *
 * Stated this narrowly on purpose. "An empty page with a script" would
 * fire on pages nobody tested; two module scripts or an inline one is a
 * shape this has not been reasoned about, so it declines rather than
 * guesses. `modulepreload` links are ignored: they are fetch hints, not
 * the entry.
 */
function isClientRenderedShell(html: string): boolean {
  if (strippedText(html).length >= THIN_BODY_CHARS) return false
  const moduleScripts = html.match(/<script\b[^>]*\btype=["']module["'][^>]*>/gi) ?? []
  if (moduleScripts.length !== 1) return false
  // External, not inline: an inline module script carries its own code,
  // so there is no bundle to go and read.
  return /\bsrc=["'][^"']+["']/i.test(moduleScripts[0]!)
}

/** The entry chunk's URL, when the page is a shell. */
function entryBundleUrl(html: string, pageUrl: string): string | null {
  const tag = (html.match(/<script\b[^>]*\btype=["']module["'][^>]*>/i) ?? [])[0]
  if (!tag) return null
  const src = (tag.match(/\bsrc=["']([^"']+)["']/i) ?? [])[1]
  if (!src) return null
  try {
    return new URL(src, pageUrl).toString()
  } catch {
    return null
  }
}

/**
 * How the page renders.
 *
 * The old version tested only for SSR fingerprints — `__NEXT_DATA__` is
 * Next's server payload, `data-reactroot` React's server marker — and fell
 * through to `server-rendered` when it found none. So the more purely
 * client-rendered a site was, the more confidently it was mislabeled. A
 * Vite-built React app scored `server-rendered` every time.
 */
function detectRenderingType(html: string): string {
  if (/__NEXT_DATA__|__nuxt|ng-version|data-reactroot|react-dom/.test(html)) return 'spa'
  if (isClientRenderedShell(html)) return 'spa'
  return 'server-rendered'
}

/** Most a bundle read takes off the wire. A signature not in the first
 * quarter-megabyte of the entry chunk is not worth a multi-megabyte
 * download on every scan. */
const BUNDLE_READ_CAP = 256 * 1024

/** How long the bundle read gets before it is abandoned. Shorter than the
 * page fetch: this is an enrichment, and a scan should not wait as long
 * for a nice-to-have as for the page itself. */
const BUNDLE_FETCH_TIMEOUT = 5_000

/** The most model calls one scan makes, one after another: the scan, its
 * one retry, and the usage context. */
const MAX_SCAN_MODEL_CALLS = 3

/** Room for the rest of a scan: the web search it may run, and saving. */
const SCAN_MARGIN_MS = 60_000

/** The longest a scan can take: the page fetch, the script bundle, and
 * every model call at its own time limit, plus a margin. Nothing ends a
 * scan at this point; each part has its own limit. It bounds how long a
 * request waiting on someone else's scan waits before giving up, which
 * only happens when that scan is stuck. */
export function scanTimeLimitMs(): number {
  return FETCH_TIMEOUT + BUNDLE_FETCH_TIMEOUT + MAX_SCAN_MODEL_CALLS * resolveGateTimeoutMs() + SCAN_MARGIN_MS
}

/**
 * Read up to {@link BUNDLE_READ_CAP} of a bundle, then stop.
 *
 * Streamed and abandoned rather than fetched and sliced. Reading the
 * whole chunk and then trimming would honor the number and miss the
 * point of it: the cap exists so a large bundle does not cost a large
 * download on every scan.
 *
 * Returns `null` on any failure, a refused address included. The bundle
 * is an enrichment: a scan that cannot read it keeps what the page and
 * its headers showed, and never fails because of it.
 */
async function readBundleHead(bundleUrl: string): Promise<string | null> {
  // Its own timeout, not the page fetch's. That one is cleared in the
  // page fetch's `finally`, long before this runs, so reusing its signal
  // would mean no timeout at all — a hanging bundle server would hang the
  // whole scan. A local signal also bounds only
  // the enrichment, leaving the page-fetch timeout meaning one thing.
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), BUNDLE_FETCH_TIMEOUT)
  try {
    // The guarded download, under the same rule as the page. It stops
    // at the cap and closes the connection, so the rest is never read,
    // and it trims a chunk that crosses the cap rather than keeping it
    // whole. A refused address, a failed answer or the deadline all
    // land in the catch below.
    const res = await fetchRemoteDocument(bundleUrl, {
      policy: APP_UNDER_TEST_POLICY,
      maxBytes: BUNDLE_READ_CAP,
      timeoutMs: BUNDLE_FETCH_TIMEOUT,
      signal: controller.signal,
      headers: {
        ...SCAN_REQUEST_HEADERS,
        // Ask for only what we will read. A server that honors this
        // never sends the rest; one that ignores it answers 200 with the
        // whole body, which the cap still cuts short.
        range: `bytes=0-${BUNDLE_READ_CAP - 1}`,
      },
      stopAtCap: true,
    })
    // A cut can land mid-character. A one-shot decode turns the stray
    // bytes into one replacement character instead of dropping them, so
    // the text before the cut is all kept.
    return new TextDecoder().decode(res.bytes)
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** Test-only exports. Both are internal to the scan, and both have
 * behavior a scan-level test cannot reach: the cap is about bytes off the
 * wire, which needs a handle on the reader, and the shell predicate has
 * shapes it must DECLINE, which a passing scan cannot demonstrate.
 *
 * Exported rather than re-stated in the test. A mirrored copy of a
 * predicate tests the copy — it passes while the real one drifts. */
export const readBundleHeadForTests = readBundleHead
export const isClientRenderedShellForTests = isClientRenderedShell
export const authRequiredFromForTests = authRequiredFrom

// ── Main scan ─────────────────────────────────────────────────────────

export async function scanVariantUrl(
  url: string,
  opts: {
    /** Who pays for the scan's model calls: the variant's organization. */
    billing: CallBilling
    variantId?: string
    applicationId?: string
    /** The scan org's effective per-agent models — resolved by
     * the caller via `resolveOrgAgentModels(orgId)` and injected so the
     * scanner honors the `'org'` model tier, same as in-run agents.
     * Omitted → the chain falls through to AppSettings → env. */
    orgAgentModels?: IAgentModelDefaults
    /** Out-of-run usage sink. When supplied, each of the
     * scanner's `callLlm` calls records its normalized usage into it,
     * so the route can summarize the spend and roll it into `OrgUsage`
     * after the scan. The scanner stays PURE — it records usage but
     * does NOT account; the route owns the accounting call, mirroring
     * how the orchestrator (not the agent) calls `recordRunSpend`.
     * Omitted → calls are still normalized and traced, but not counted
     * anywhere. Every production caller passes one today: the variant
     * route and the variant scan job. */
    usageSink?: LlmUsageSink
  },
): Promise<IScanResult> {
  // Through the guarded download, under the app-under-test rule: the
  // cloud metadata addresses are refused at every hop and behind any
  // name, and nothing else is. A refusal throws `SsrfBlockedError`,
  // which the scan routes answer with 400. One deadline covers every
  // redirect.
  const controller = new AbortController()
  const fetchTimer = setTimeout(() => controller.abort(), FETCH_TIMEOUT)
  let html: string
  let responseHeaders: Record<string, string>
  // Where the download landed after following redirects. No extra
  // request: the redirect already happened inside this same download.
  let finalUrl: string
  try {
    const res = await fetchRemoteDocument(url, {
      policy: APP_UNDER_TEST_POLICY,
      maxBytes: PAGE_READ_CAP,
      timeoutMs: FETCH_TIMEOUT,
      signal: controller.signal,
      headers: SCAN_REQUEST_HEADERS,
      // A sign-in page often answers 401 with its form, which is
      // exactly what the scan needs to read.
      keepErrorBodies: true,
      stopAtCap: true,
    })
    html = res.bytes.toString('utf-8')
    finalUrl = res.finalUrl
    // Response headers feed the framework detector: some frameworks show
    // only in `x-powered-by` or a cookie they set.
    responseHeaders = flattenHeaders(res.headers)
  } finally {
    clearTimeout(fetchTimer)
  }

  // The framework string is the comma-joined display-name list
  // from `detectTechnologies` — fed downstream to
  // `getFrameworkRules(framework)` in the planner / generator /
  // healer prompts (substring-matched against the joined string).
  // A page that matches nothing gives `[]`, and the scan goes on
  // without a framework.
  const detections = detectTechnologies({ url, html, headers: responseHeaders })
  // A bundled SPA hides its framework inside the entry chunk, where the
  // page and its headers show nothing of it.
  // Only for a shell: a server-rendered page has already told us what it
  // is, and there is no reason to spend a request confirming it.
  const bundleUrl = isClientRenderedShell(html) ? entryBundleUrl(html, finalUrl) : null
  const bundleText = bundleUrl ? await readBundleHead(bundleUrl) : null
  const framework = joinedDisplayNames(
    bundleText ? mergeDetections(detections, detectTechnologiesInBundle(bundleText)) : detections,
  )
  const renderingType = detectRenderingType(html)
  const authFields = detectAuthFields(html)
  const authRequired = authRequiredFrom(html, authFields.length)
  const authCandidates = detectAuthCandidates(html, url, finalUrl)
  // Two ways a fetch sees nothing worth reading — a login wall, and
  // a shell whose content is built in the browser. The docstring at the top
  // of this file promised the second since it was written; only the first
  // was implemented, so a Vite app reported a complete scan of 719 bytes.
  const scanLimited = isLoginWalled(html, authFields.length) || isClientRenderedShell(html)

  // Per-scan observability, shaped for Phoenix. The scan trace is an
  // OTel CHAIN-kind span; sub-spans (scan-call-1, tavily-search,
  // scan-call-2-usage-context) nest under it via OTel context
  // propagation. Best-effort — `started`
  // is null when the provider is disabled or env vars aren't set; in
  // that case sub-spans land under the active context (which is
  // typically a no-op tracer at boot, so they're free).
  //
  // `scanId` is an explicit identifier for the AI-SDK telemetry
  // pipeline — `callLlm` threads it through as the `traceId` parameter,
  // which the provider attaches as `ottotester.run.id` to every AI
  // SDK span. Phoenix queries on `ottotester.run.id` then surface all
  // LLM calls for this scan as one group, even though "scan" isn't a
  // pipeline run. Replaces the earlier use of Langfuse's
  // auto-generated `trace.id`.
  const scanId = randomUUID()
  const started = getProvider().startScanTrace({
    url,
    variantId: opts?.variantId,
    applicationId: opts?.applicationId,
    metadata: { framework, renderingType, authRequired, scanLimited },
  })
  const scanCtx: Context = started?.ctx ?? otelContext.active()

  let applicationSummary = ''
  let applicationDomain = ''
  let applicationUsageContext = ''
  let searchEscalationFired = false
  // Per-agent model + temperature resolution. Scanner has no
  // `TestRunRequest` (it runs from the variants-route re-scan endpoint
  // and at variant creation), so the chain skips the per-run override
  // layer and resolves from env only: `SCANNER_MODEL` /
  // `SCANNER_TEMPERATURE` → `DEFAULT_MODEL` / `LLM_TEMPERATURE` →
  // fallback. The scanner once hardcoded `temperature: 0` at the
  // call site; that default now lands via `SCANNER_TEMPERATURE=0` in
  // `.env.example` and ops can override per-deploy without forking
  // code.
  const scannerConfig = resolveAgentConfig('scanner', {}, opts?.orgAgentModels)
  try {
    if (!scanLimited) {
      const cleaned = html
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 4000)

      const summaryAndDomain = await callScanLlm(url, cleaned, scanCtx, scanId, opts.billing, scannerConfig, opts.usageSink)
      applicationSummary = summaryAndDomain.applicationSummary
      applicationDomain = summaryAndDomain.applicationDomain

      // Search escalation: when Call 1 returned NEITHER
      // summary NOR domain — typical for SPA shells whose HTML is a
      // near-empty wrapper — issue one web search for the URL's
      // hostname and re-run Call 1 with the snippets as additional
      // grounding. Skipped when no provider is configured (TAVILY_API_KEY
      // unset). Best-effort: search failure falls through to the empty
      // fields the first call produced.
      const provider = getSearchProvider()
      if (!applicationSummary && !applicationDomain && provider) {
        searchEscalationFired = true
        const hostname = new URL(url).hostname
        const query = `${hostname} what is this site`
        const searchSpan = tracer.startSpan(
          'tavily-search',
          {
            attributes: {
              'openinference.span.kind': 'TOOL',
              'tool.name': 'tavily-search',
              'metadata.query': query,
              'metadata.provider': provider.name,
            },
          },
          scanCtx,
        )
        let results: SearchResult[] = []
        try {
          results = await provider.search(query, { maxResults: 3 })
          searchSpan.setAttribute('search.result_count', results.length)
          searchSpan.setStatus({ code: SpanStatusCode.OK })
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          searchSpan.recordException(err instanceof Error ? err : new Error(msg))
          searchSpan.setStatus({ code: SpanStatusCode.ERROR, message: msg })
        } finally {
          searchSpan.end()
        }
        if (results.length > 0) {
          const retried = await callScanLlmRetry(url, cleaned, results, scanCtx, scanId, opts.billing, scannerConfig, opts.usageSink)
          applicationSummary = retried.applicationSummary
          applicationDomain = retried.applicationDomain
        }
      }

      // Usage-context call only fires when Call 1 (or its retry)
      // returned something real — running it on empty input would just
      // produce hallucinated prose from gibberish. Lazy backfill
      // handles the legacy path where Call 1's output was already
      // persisted.
      if (applicationSummary || applicationDomain) {
        applicationUsageContext = await callUsageContextLlm({
          url, applicationSummary, applicationDomain, cleanedText: cleaned,
        }, scanCtx, scanId, opts.billing, scannerConfig, opts.usageSink)
      }
    }
  } finally {
    if (started) {
      getProvider().endScanTrace(started.span, {
        success: !!(applicationSummary || applicationDomain) || scanLimited,
        output: {
          applicationSummary: applicationSummary ? `${applicationSummary.length} chars` : '',
          applicationDomain,
          applicationUsageContext: applicationUsageContext ? `${applicationUsageContext.length} chars` : '',
          searchEscalationFired,
          scanLimited,
        },
      })
    }
  }

  // Audit — how each scan field reaches (or doesn't reach)
  // agent prompts. Two distinct paths matter; conflating them is
  // misleading. An earlier version of this table glossed over the
  // indirect path.
  //
  // ── Path A: DIRECT scan → prompt ─────────────────────────────────
  // Each agent runner reads `(request.variant as any).scan?.<field>`
  // and feeds it straight into the prompt builder. No intermediate
  // canonical store; scan is the source of truth on every run.
  //
  //   framework                → planner / generator / healer (user
  //                              prompt, via getFrameworkRules).
  //                              Scan is read on every run; manual
  //                              edits don't exist for this field.
  //   authRequired/authFields  → planner user prompt only. Drives
  //                              fixture-plan guidance; other agents
  //                              don't decide auth shape.
  //   scanLimited              → consumed by the orchestrator's
  //                              autoPromote gate (path B below), not
  //                              by any prompt directly.
  //
  // ── Path B: INDIRECT canonical (Application.*) → prompt ─────────
  // The orchestrator reads from `Application.<field>` and threads
  // those values into the agents' system prompts via the
  // `applicationContext` block. Scan is NOT read at prompt time —
  // scan only auto-promotes into `Application.*` when the canonical
  // field is empty (see `autoPromoteAppContextToApplication`,
  // orchestrator.ts:350-399 area). After auto-promote, the
  // canonical copy IS the source — a manual operator edit on the
  // Application doc WINS over a subsequent re-scan with different
  // text, because auto-promote's empty-only rule keeps it safe.
  //
  //   applicationSummary       → planner system (via app-context
  //                              block). Read from Application.*;
  //                              scan only seeds when empty.
  //                              [a user-prompt duplicate that DID
  //                              read scan.applicationSummary
  //                              directly was deleted.]
  //   applicationDomain        → planner / generator / healer /
  //                              analyzer (system). Same path: read
  //                              from Application.*; scan seeds.
  //   applicationUsageContext  → planner / generator / healer /
  //                              analyzer (system). Same path.
  //
  // Why the distinction matters: in path B, a stale `scan.*` value
  // has NO effect on the prompt once Application.* is populated.
  // For path A fields (framework, authFields), there's no manual-
  // edit story — re-scan is the only way to update.
  //
  // ── Not injected anywhere (intentional) ──────────────────────────
  //
  //   renderingType (spa/ssr)  → Playwright's auto-waiting covers
  //                              most of the SPA/SSR difference;
  //                              planner's constraint section forbids
  //                              `networkidle` regardless. Signal is
  //                              weak in practice.
  //   scannedAt                → Metadata only; not in any prompt.
  //
  // Detector quality: `framework` comes from `detectTechnologies`.
  // Improving the detector lifts every agent that consumes `framework`
  // without touching their code.
  return {
    applicationSummary,
    scanLimited,
    authRequired,
    authFields,
    // Only persist when non-empty so the field stays absent on apps with
    // no off-origin auth entry (matches the `default: undefined` schema).
    ...(authCandidates.length > 0 ? { authCandidates } : {}),
    renderingType,
    framework,
    applicationDomain,
    applicationUsageContext,
    scannedAt: new Date(),
  }
}

/** Lazy backfill — infer { applicationDomain, applicationUsageContext }
 * from an existing scan result, without re-fetching the live app. Used
 * by the orchestrator when a variant has a scan but no usage-context
 * yet (legacy variants persisted before the application-context
 * feature). Best-effort: returns empty fields on LLM failure so the
 * run proceeds with the generic-opener fallback.
 *
 * The two-call shape from `scanVariantUrl` collapses to one call
 * here — Call 1's output (applicationSummary, applicationDomain) is
 * already on the cached `IScanResult`, so we only need Call 2 for the
 * usage context. `applicationDomain` may also be empty on legacy
 * variants; pass-through and let the usage-context LLM infer from
 * `applicationSummary` alone if so. */
export async function inferUsageContextFromScan(
  scan: IScanResult,
  url: string,
  /** Who pays for the call: the run's organization. */
  billing: CallBilling,
  /** The run org's effective per-agent models — passed by the
   * orchestrator (which resolves it once at run start) so this lazy
   * app-context backfill honors the `'org'` scanner model tier too. */
  orgAgentModels?: IAgentModelDefaults,
  /** The run's usage sink, so the backfill's call is in the run's cost. */
  usageSink?: LlmUsageSink,
): Promise<{ applicationDomain: string; applicationUsageContext: string }> {
  const empty = { applicationDomain: '', applicationUsageContext: '' }
  if (scan.scanLimited || !scan.applicationSummary) return empty

  // Reuse any existing applicationDomain on the scan; the usage-context
  // prompt accepts an unknown domain and will infer alongside.
  const applicationDomain = scan.applicationDomain || ''
  const scannerConfig = resolveAgentConfig('scanner', {}, orgAgentModels)
  // Lazy-backfill path: no per-scan trace, but the AI SDK telemetry
  // still wants an identifier for grouping. Generate a one-shot scanId
  // and let the call land under the active OTel context (typically a
  // no-op tracer at this entry point).
  const scanId = randomUUID()
  const applicationUsageContext = await callUsageContextLlm({
    url,
    applicationSummary: scan.applicationSummary,
    applicationDomain,
    // No cleanedText for backfill — the raw page HTML wasn't
    // persisted. The usage-context prompt copes with absence (its
    // rule: "infer from domain conventions rather than guessing UI
    // specifics").
  }, otelContext.active(), scanId, billing, scannerConfig, usageSink)
  return { applicationDomain, applicationUsageContext }
}

// ── LLM call helpers ──────────────────────────────────────────────────

/** Forced tool used by Call 1 (and its retry) to coerce the model into
 * emitting a structured `{ applicationSummary, applicationDomain }`
 * object. Replaces the older `response_format: { type: 'json_object' }`
 * + manual JSON.parse path; AI SDK validates the tool args against the
 * Zod schema before we ever see them, so malformed model output fails
 * cleanly at the wrapper layer instead of producing the legacy
 * "JSON.parse threw, fall back to plain-text summary" path. */
const scanResultTool = tool({
  description:
    'Submit the structured scan result for the application. Call this exactly once with the inferred applicationSummary and applicationDomain.',
  inputSchema: z.object({
    applicationSummary: z
      .string()
      .describe('2-3 sentences, max 256 chars. What the app does. Empty string if you genuinely cannot tell.'),
    applicationDomain: z
      .string()
      .describe('Short 2-6 word label for the app category. Empty string if you genuinely cannot tell.'),
  }),
})
type ScanResultArgs = { applicationSummary: string; applicationDomain: string }

/** Forced tool used by Call 2 (usage-context) to coerce the model into
 * emitting a single-field structured object containing the prose. The
 * AI SDK's tool path is strictly more reliable than a free-text
 * completion for "give me one bounded paragraph" — the model can't
 * emit unsolicited preamble or trailing commentary because the only
 * surface it has is the tool's `applicationUsageContext` field.
 *
 * Note: the schema is plain `z.string()`, so markdown-fenced strings
 * still validate (zod's string check doesn't inspect content). The
 * `callUsageContextLlm` helper strips fences post-validation as a
 * belt-and-braces defense against models that ignore the "no markdown"
 * directive even inside a structured tool arg. */
const usageContextTool = tool({
  description:
    'Submit the application usage context. Call this exactly once with the prose text — no markdown, no labels, just the usage-context paragraph.',
  inputSchema: z.object({
    applicationUsageContext: z
      .string()
      .describe('Application usage context prose, ~80 words, ≤500 chars.'),
  }),
})
type UsageContextArgs = { applicationUsageContext: string }

/** Open a child OTel span under `parentCtx`, then run `fn` with the
 * child span as the active context. The span auto-ends with OK on
 * success or ERROR + recorded exception on throw. Returns whatever
 * `fn` returned. Used by the three scanner LLM helpers below to wrap
 * each call in its own observable sub-span.
 *
 * `attributes` are flattened onto the span at start time. AI SDK
 * telemetry spans emitted inside `fn` will OTel-nest under this
 * span automatically via context propagation. */
/** Record prompt-version metadata on the currently-active OTel span
 * so a Phoenix trace viewer can answer "which prompt version produced
 * this output" by reading the trace — same loop-closure planner.ts
 * does on its `agentSpan`. The scanner's three LLM calls each fire
 * inside their own `withSubSpan`, so `getActiveSpan` here returns the
 * per-call sub-span (`scan-call-1`, `scan-call-1-retry`,
 * `scan-call-2-usage-context`) and the prompt event lands on that
 * sub-span. When called outside any active span (lazy backfill at
 * process boot, unit tests with no observability provider
 * initialized) this is a no-op — `getActiveSpan` returns `undefined`
 * and we silently skip.
 *
 * Recorded as a span **event** rather than a span attribute set so
 * the system-prompt event and the user-prompt event coexist on the
 * same sub-span without clobbering each other. With user prompts now
 * also runtime-fetched, every scanner LLM call stamps TWO
 * events on its sub-span: `role='system'` and `role='user'`. A
 * `setAttribute('prompt.name', ...)` pair would lose one to the
 * other; events are append-only and carry their own attribute bag
 * per event, so a Phoenix query can join span → both prompt versions
 * by reading the event list rather than a single attribute. */
function recordPromptVersionOnActiveSpan(prompt: ComposedPrompt, role: 'system' | 'user'): void {
  const span = otelTrace.getActiveSpan()
  if (!span) return
  const emit = (name: string, version: number, versionId: string | null): void => {
    const attrs: Record<string, string | number> = {
      'prompt.role': role,
      'prompt.name': name,
      'prompt.version': version,
    }
    if (versionId) attrs['prompt.version.id'] = versionId
    span.addEvent('prompt', attrs)
  }
  // Primary source (always present).
  emit(prompt.name, prompt.version, prompt.versionId)
  // Secondary sources (only set on multi-chunk composed prompts —
  // today just the scanner's retry user prompt, which mixes
  // `scanner.classify.user` + `scanner.classify_with_search.user`).
  // Each gets its own append-only event so a Phoenix trace records
  // every chunk version that contributed to the composed body.
  for (const src of prompt.additionalSources ?? []) {
    emit(src.name, src.version, src.versionId)
  }
}

async function withSubSpan<T>(
  name: string,
  parentCtx: Context,
  attributes: Record<string, string | number | boolean>,
  fn: () => Promise<T>,
): Promise<T> {
  const span = tracer.startSpan(name, { attributes }, parentCtx)
  const childCtx = otelTrace.setSpan(parentCtx, span)
  return otelContext.with(childCtx, async () => {
    try {
      const result = await fn()
      span.setStatus({ code: SpanStatusCode.OK })
      return result
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      span.recordException(err instanceof Error ? err : new Error(msg))
      span.setStatus({ code: SpanStatusCode.ERROR, message: msg })
      throw err
    } finally {
      span.end()
    }
  })
}

async function callScanLlm(
  url: string,
  cleaned: string,
  scanCtx: Context,
  scanId: string,
  billing: CallBilling,
  config?: ResolvedAgentConfig,
  // When present, the out-of-run usage sink the route handed in;
  // threaded into `callLlm` so this scan's spend lands in `OrgUsage`.
  usageSink?: LlmUsageSink,
): Promise<{ applicationSummary: string; applicationDomain: string }> {
  try {
    return await withSubSpan(
      'scan-call-1',
      scanCtx,
      {
        'openinference.span.kind': 'CHAIN',
        'metadata.url': url,
        'metadata.cleanedLen': cleaned.length,
      },
      async () => {
        // Bodies fetched from `promptRepo.getActive(...)` so operator
        // edits via /admin/prompts propagate without a deploy. Repo
        // caches in-process; round-trip to Mongo only on cold start
        // or after publish-bust / TTL expiry. System prompt:
        // `scanner.classify.system`. User prompt:
        // `scanner.classify.user`. Fetched in parallel
        // since they're independent — the await wait is one round
        // trip on a cold cache, zero on a warm one.
        const [composedSystemPrompt, composedUserPrompt] = await Promise.all([
          buildScannerClassifySystemPrompt(),
          buildScanLlmPrompt(url, cleaned),
        ])
        recordPromptVersionOnActiveSpan(composedSystemPrompt, 'system')
        recordPromptVersionOnActiveSpan(composedUserPrompt, 'user')
        // No `log` threaded on purpose. The scanner runs OUTSIDE a
        // run (the variant-create path has no run context yet), so there
        // is no operator run log to write to. The gate still applies the
        // answer reserve; only the report of it has nowhere to go, and
        // telemetry carries it instead.
        const result = await callLlm<{ submitScan: typeof scanResultTool } & ToolSet>({
          billing,
          // Per-agent config wins over the legacy hardcoded `temperature: 0`.
          // The old default lands as `SCANNER_TEMPERATURE=0` in
          // `.env.example` so behavior is unchanged for an unconfigured
          // deploy; ops can override per-deploy by editing the env var.
          ...(config?.model ? { model: config.model } : {}),
          systemPrompt: composedSystemPrompt.body,
          userPrompt: composedUserPrompt.body,
          tools: { submitScan: scanResultTool },
          toolChoice: { toolName: 'submitScan' },
          temperature: config?.temperature ?? 0,
          // `agent:scanner:<kind>` per the shared label convention. Three
          // kinds today: `call1` (initial scan), `call1-retry` (with
          // web-search snippets), `call2` (usage-context). They share
          // the `agent:scanner` prefix so dashboards can group all
          // scan-related LLM calls in one click.
          agent: 'agent:scanner:call1',
          // scanId threads through as `ottotester.run.id` on the AI
          // SDK telemetry span via the provider's buildTelemetryOptions.
          traceId: scanId,
          // Record this call's usage into the route's tracker (if
          // injected) so the scan's spend rolls into `OrgUsage`.
          ...(usageSink ? { usageSink } : {}),
        })
        return pickScanArgs(result.toolCalls, 'submitScan')
      },
    )
  } catch (err) {
    // Empty-fields fallback contract: the orchestrator's empty-summary
    // gate decides whether to fire the usage-context call. Don't
    // re-throw here.
    console.error('[scanner] Call 1 LLM call failed:', err instanceof Error ? err.message : err)
    return { applicationSummary: '', applicationDomain: '' }
  }
}

/** Call 1 retry with web-search snippets. Only invoked
 * after the original Call 1 returned empty for both fields AND a search
 * provider returned at least one result. Same shape as `callScanLlm`. */
async function callScanLlmRetry(
  url: string,
  cleaned: string,
  searchResults: SearchResult[],
  scanCtx: Context,
  scanId: string,
  billing: CallBilling,
  config?: ResolvedAgentConfig,
  // Out-of-run usage sink — see `callScanLlm`.
  usageSink?: LlmUsageSink,
): Promise<{ applicationSummary: string; applicationDomain: string }> {
  try {
    return await withSubSpan(
      'scan-call-1-retry',
      scanCtx,
      {
        'openinference.span.kind': 'CHAIN',
        'metadata.resultCount': searchResults.length,
      },
      async () => {
        // Bodies fetched from `promptRepo.getActive(...)`. System:
        // `scanner.classify_with_search.system` — a
        // separate Mongo row from the no-search Call 1 because the
        // retry's framing ("grounded in the supplied search snippets")
        // is a distinct editorial unit operators may want to tune
        // independently. User: `scanner.classify.user` +
        // `scanner.classify_with_search.user` composed —
        // the retry chunk holds ONLY the extra appended prose and is
        // concatenated to the classify body at runtime so editing the
        // classify prompt automatically flows into the retry. See
        // `buildScanLlmRetryPrompt` for the composition.
        const [composedSystemPrompt, composedUserPrompt] = await Promise.all([
          buildScannerClassifyWithSearchSystemPrompt(),
          buildScanLlmRetryPrompt(url, cleaned, searchResults),
        ])
        recordPromptVersionOnActiveSpan(composedSystemPrompt, 'system')
        recordPromptVersionOnActiveSpan(composedUserPrompt, 'user')
        const result = await callLlm<{ submitScan: typeof scanResultTool } & ToolSet>({
          billing,
          // Per-agent config — see `callScanLlm` for the rationale.
          ...(config?.model ? { model: config.model } : {}),
          systemPrompt: composedSystemPrompt.body,
          userPrompt: composedUserPrompt.body,
          tools: { submitScan: scanResultTool },
          toolChoice: { toolName: 'submitScan' },
          temperature: config?.temperature ?? 0,
          // Sibling of `agent:scanner:call1` — see comment there.
          agent: 'agent:scanner:call1-retry',
          traceId: scanId,
          // Out-of-run usage sink — see `callScanLlm`.
          ...(usageSink ? { usageSink } : {}),
        })
        return pickScanArgs(result.toolCalls, 'submitScan')
      },
    )
  } catch (err) {
    console.error('[scanner] Call 1 retry LLM call failed:', err instanceof Error ? err.message : err)
    return { applicationSummary: '', applicationDomain: '' }
  }
}

async function callUsageContextLlm(
  input: { url: string; applicationSummary: string; applicationDomain: string; cleanedText?: string },
  scanCtx: Context,
  scanId: string,
  billing: CallBilling,
  config?: ResolvedAgentConfig,
  // Out-of-run usage sink — see `callScanLlm`.
  usageSink?: LlmUsageSink,
): Promise<string> {
  try {
    return await withSubSpan(
      'scan-call-2-usage-context',
      scanCtx,
      {
        'openinference.span.kind': 'CHAIN',
        'metadata.applicationDomain': input.applicationDomain,
      },
      async () => callUsageContextLlmInner(input, scanId, billing, config, usageSink),
    )
  } catch (err) {
    console.error('[scanner] Call 2 (usage-context) LLM call failed:', err instanceof Error ? err.message : err)
    return ''
  }
}

/** Inner body of callUsageContextLlm — separated so the outer wrapper
 * owns span lifecycle uniformly with the other two scanner LLM
 * helpers above. No span handling here. */
async function callUsageContextLlmInner(
  input: { url: string; applicationSummary: string; applicationDomain: string; cleanedText?: string },
  scanId: string,
  billing: CallBilling,
  config?: ResolvedAgentConfig,
  // Out-of-run usage sink — see `callScanLlm`.
  usageSink?: LlmUsageSink,
): Promise<string> {
  // Bodies fetched from `promptRepo.getActive(...)`. System:
  // `scanner.usage_context.system` — a separate Mongo
  // row from the two classify chunks because Call 2 is a distinct
  // editorial unit (focused usage-context directive vs. JSON-
  // structured classifier) — see scanner.ts module header for why
  // the calls were split in the first place. User:
  // `scanner.usage_context.user` — the data block
  // (URL, domain, summary, optional page content) is built code-side
  // and passed in as the `{{contextLines}}` token value.
  const [composedSystemPrompt, composedUserPrompt] = await Promise.all([
    buildScannerUsageContextSystemPrompt(),
    buildUsageContextLlmPrompt(input),
  ])
  recordPromptVersionOnActiveSpan(composedSystemPrompt, 'system')
  recordPromptVersionOnActiveSpan(composedUserPrompt, 'user')
  const result = await callLlm<{ submitContext: typeof usageContextTool } & ToolSet>({
    billing,
    // Per-agent config — see `callScanLlm` for the rationale.
    ...(config?.model ? { model: config.model } : {}),
    systemPrompt: composedSystemPrompt.body,
    userPrompt: composedUserPrompt.body,
    tools: { submitContext: usageContextTool },
    toolChoice: { toolName: 'submitContext' },
    temperature: config?.temperature ?? 0,
    // Sibling of `agent:scanner:call1` — see comment there.
    agent: 'agent:scanner:call2',
    traceId: scanId,
    // Out-of-run usage sink — see `callScanLlm`.
    ...(usageSink ? { usageSink } : {}),
  })
  const call = result.toolCalls.find(tc => tc.toolName === 'submitContext')
  const args = (call?.args ?? { applicationUsageContext: '' }) as UsageContextArgs
  const raw = (args.applicationUsageContext || '').trim()
  // Defensive: strip any markdown/code-fence wrapping the model
  // may have included inside the tool arg despite the prompt's
  // "no markdown" rule.
  const stripped = raw
    .replace(/^```(?:[a-z]+)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim()
  return capAtSentenceBoundary(stripped, 500)
}

/** Extract the (applicationSummary, applicationDomain) pair from a
 * forced-`submitScan` tool call. Defensive: if the model emitted a
 * different tool name (shouldn't happen because `toolChoice` forces
 * the name, but the AI SDK can occasionally surface empty toolCalls
 * arrays on edge-case provider responses), fall back to empty strings.
 * Mirrors the legacy "empty fields on failure" contract so the search
 * escalation branch still fires when Call 1 produced nothing. Also
 * caps the persisted fields the same way the older `parseScanLlmJson`
 * did — `applicationSummary` at 256 chars (sentence boundary),
 * `applicationDomain` at 120 chars. */
function pickScanArgs(
  toolCalls: Array<{ toolName: string; args: unknown }>,
  expected: 'submitScan',
): { applicationSummary: string; applicationDomain: string } {
  const call = toolCalls.find(tc => tc.toolName === expected)
  if (!call) return { applicationSummary: '', applicationDomain: '' }
  const args = (call.args ?? {}) as Partial<ScanResultArgs>
  return {
    applicationSummary: capAtSentenceBoundary((args.applicationSummary ?? '').trim(), 256),
    applicationDomain: (args.applicationDomain ?? '').trim().slice(0, 120),
  }
}

/** Cap a string at `max` chars, but back off to the last sentence
 * boundary so the model's output never gets chopped mid-word. Falls
 * through to a hard slice when the latter half has no period (rare —
 * usually means the model ignored the prompt's prose-with-sentences
 * directive). Floor at half of `max` so the cap never collapses the
 * field to a stub. Used by both Call 2 (applicationUsageContext, 500
 * chars) and Call 1's applicationSummary (256 chars). */
function capAtSentenceBoundary(text: string, max: number): string {
  if (text.length <= max) return text
  const truncated = text.slice(0, max)
  const lastPeriod = truncated.lastIndexOf('.')
  return lastPeriod >= max / 2 ? truncated.slice(0, lastPeriod + 1) : truncated
}
