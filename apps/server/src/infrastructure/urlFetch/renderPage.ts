/**
 * renderPage — read a web page that builds its text with JavaScript.
 *
 * The link reader downloads a page's HTML and reads it without running
 * its scripts, so a page whose text is drawn by JavaScript comes back
 * empty. This opens such a page in headless Chromium, lets its scripts
 * run, and returns the HTML the page drew, which the caller reads with
 * the same `extractHtml` as any other page. It is a fallback: the link
 * routes call it only when the plain download had no readable text.
 *
 * Lives in the link-fetch module because that module owns connecting to
 * an address a customer typed. Uses the same Chromium the install ships
 * for running tests and making PDFs.
 *
 * **Chromium never reaches the network itself.** Every request the page
 * makes is answered here, one hop at a time, through `guardedRequest`:
 * the install's address policy, the safe DNS lookup, the shared byte
 * budget and the cancel signal all apply. A redirect is never handed to
 * Chromium as one, because Chromium sends the request that follows a
 * redirect straight to the network instead of back through the routes
 * (checked against Chromium 148): a page load becomes a small page that
 * sends the browser on, so the next load comes back through the routes;
 * any other request is followed here, every hop checked, with the
 * browser's method rules. WebSockets are closed, service workers blocked
 * and WebRTC removed from every page. Anything Chromium might still try
 * on its own, such as a preconnect, goes to a proxy address that answers
 * nothing, loopback included, so it can't open a connection either.
 *
 * Rejected: checking each address and then letting Chromium fetch it.
 * Chromium would look the name up again, reopening the gap the safe
 * lookup closes against a DNS answer that changes between check and
 * connect.
 *
 * **One budget, one deadline.** Every response the page loads, at the
 * same time or one after another, draws on one byte budget; running out
 * stops the render. One deadline covers launching, loading, reading and
 * cleanup; when it passes, the browser is closed, requests still in
 * flight are canceled, and every request the page still waits on is
 * settled, so nothing keeps running. Images, fonts and video are never
 * fetched, since nothing reads them.
 *
 * No attempt is made to get past bot checks. A page that a bot check
 * leaves empty simply reads as empty.
 */
import { chromium, type Browser, type LaunchOptions, type Route } from 'playwright'
import type { IncomingHttpHeaders } from 'node:http'
import type { AddressPolicy } from './addressPolicy.js'
import {
  ByteBudget,
  guardedRequest,
  ResponseTooLargeError,
  TooManyRedirectsError,
  type GuardedRequestInput,
} from './index.js'

/** Why a render produced no page. The link routes show one message for
 * all of them; the reason is for logs and tests. */
export type RenderFailureReason = 'timeout' | 'too-large' | 'failed'

export class PageRenderError extends Error {
  constructor(readonly reason: RenderFailureReason, detail?: string) {
    super(`The page could not be rendered (${reason})${detail ? `: ${detail}` : ''}.`)
    this.name = 'PageRenderError'
  }
}

export interface RenderPageOptions {
  policy: AddressPolicy
  /** The whole render: launch, load, read and cleanup. */
  timeoutMs: number
  /** Every response the page loads, together. */
  maxBytes: number
  /** TEST SEAM ONLY. Passed to `chromium.launch`, so a test can point at
   * a Chromium already on the machine. Production never passes it. */
  launchOptions?: LaunchOptions
  /** TEST SEAM ONLY. Called with the browser once it starts, so a test
   * can check it was closed. */
  onBrowser?: (browser: Browser) => void
  /** TEST SEAM ONLY. Stands in for `chromium.launch`, so a test can make
   * starting the browser slow. Production never passes it. */
  launchBrowser?: (options: LaunchOptions) => Promise<Browser>
}

/** Runs in every frame before the page's own scripts: removes WebRTC,
 * whose connections go straight to the network and around both the
 * routes and the proxy below. A page can't put it back, since the
 * properties are made unwritable. */
const DISABLE_WEBRTC_SCRIPT = `
for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'RTCIceCandidate', 'RTCSessionDescription']) {
  try { Object.defineProperty(window, name, { value: undefined, writable: false, configurable: false }) } catch {}
}
`

/** Never fetched: nothing downstream reads them, and skipping them keeps
 * a page well inside its budget and deadline. */
const SKIPPED_RESOURCE_TYPES = new Set(['image', 'media', 'font'])

/** A per-request ceiling inside the overall deadline, so one slow
 * request can't spend the whole render. */
const PER_REQUEST_TIMEOUT_MS = 10_000

/** How long to wait for the page to stop making requests after it has
 * loaded, before reading whatever it has drawn. */
const SETTLE_TIMEOUT_MS = 5_000

/** Headers a browser sends that must not travel on: the connection's
 * own, the HTTP/2 pseudo headers, and the encoding, which is set to
 * `identity` so bodies arrive as the budget counts them. */
const DROPPED_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'keep-alive',
  'upgrade',
  'proxy-connection',
  'accept-encoding',
])

/** Headers that describe the original transfer, not the decoded body
 * handed back to Chromium. */
const DROPPED_RESPONSE_HEADERS = new Set([
  'content-encoding',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
])

function forwardableRequestHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = { 'accept-encoding': 'identity' }
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase()
    if (key.startsWith(':') || DROPPED_REQUEST_HEADERS.has(key)) continue
    out[key] = value
  }
  return out
}

/** Most redirects an in-page request is followed through, like the plain
 * download's limit. */
const MAX_FOLLOWED_REDIRECTS = 5

function setCookieValues(headers: IncomingHttpHeaders): string[] {
  const value = headers['set-cookie']
  return value === undefined ? [] : Array.isArray(value) ? value : [value]
}

function cookieHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  const cookies = setCookieValues(headers)
  return cookies.length > 0 ? { 'set-cookie': cookies.join('\n') } : {}
}

/** A page whose only job is to send the browser to `target`. */
function redirectPage(target: string): string {
  const safe = target.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
  return `<!doctype html><html><head><meta http-equiv="refresh" content="0;url=${safe}"></head><body></body></html>`
}

/** The request a browser makes after a redirect: 303 becomes a GET, a
 * POST through 301 or 302 becomes a GET, 307 and 308 keep the method and
 * body. Cookies and credentials don't follow it to another site. */
function nextHop(previous: GuardedRequestInput, status: number, target: string): GuardedRequestInput {
  const method = previous.method ?? 'GET'
  const becomesGet = (status === 303 && method !== 'HEAD') || ((status === 301 || status === 302) && method === 'POST')
  const headers = { ...(previous.headers ?? {}) }
  if (becomesGet) delete headers['content-type']
  if (new URL(target).origin !== new URL(previous.url).origin) {
    delete headers.cookie
    delete headers.authorization
  }
  return {
    url: target,
    method: becomesGet ? 'GET' : method,
    headers,
    body: becomesGet ? undefined : previous.body,
  }
}

function fulfillableResponseHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || DROPPED_RESPONSE_HEADERS.has(name)) continue
    out[name] = Array.isArray(value) ? value.join(name === 'set-cookie' ? '\n' : ', ') : value
  }
  return out
}

/** Open `url` in headless Chromium and return the HTML its scripts drew.
 * Throws `PageRenderError` when the deadline passes, the budget runs
 * out, or the page can't be loaded. */
export async function renderPage(url: string, options: RenderPageOptions): Promise<string> {
  const controller = new AbortController()
  const budget = new ByteBudget(options.maxBytes)
  let browser: Browser | undefined
  let timer: NodeJS.Timeout | undefined
  let stop: (err: PageRenderError) => void = () => {}
  const stopped = new Promise<never>((_resolve, reject) => {
    stop = (err) => {
      controller.abort()
      reject(err)
    }
  })
  // Settled on purpose so an early stop never surfaces as an unhandled
  // rejection; `Promise.race` below still sees it.
  stopped.catch(() => {})

  async function answer(route: Route): Promise<void> {
    const request = route.request()
    const requestUrl = request.url()
    if (SKIPPED_RESOURCE_TYPES.has(request.resourceType()) || !/^https?:/i.test(requestUrl)) {
      await route.abort('blockedbyclient').catch(() => {})
      return
    }
    const guards = {
      policy: options.policy,
      timeoutMs: Math.min(PER_REQUEST_TIMEOUT_MS, options.timeoutMs),
      budget,
      signal: controller.signal,
    }
    try {
      let current: GuardedRequestInput = {
        url: requestUrl,
        method: request.method(),
        headers: forwardableRequestHeaders(await request.allHeaders()),
        body: request.postDataBuffer() ?? undefined,
      }
      let res = await guardedRequest(current, guards)

      // Chromium does not send the request that follows a redirect back
      // through these routes; handed a 3xx, it goes straight to the
      // network. So a redirect is never handed to it as one.
      if (res.redirectTo && request.resourceType() === 'document') {
        // A page load becomes a page that sends the browser on. That next
        // load is an ordinary navigation, which comes back through here and
        // is checked like any other. The redirect's cookies come with it,
        // since a site's sign-in or bot check often sets one on a redirect.
        await route.fulfill({
          status: 200,
          headers: { ...cookieHeaders(res.headers), 'content-type': 'text/html; charset=utf-8' },
          body: redirectPage(res.redirectTo),
        })
        return
      }

      // Anything else is followed here, each hop sent through the guards
      // again, with the method rules browsers use. Cookies a hop on the
      // same site sets are passed on with the final answer.
      const origin = new URL(requestUrl).origin
      const carriedCookies: string[] = []
      for (let hop = 0; res.redirectTo; hop++) {
        if (hop >= MAX_FOLLOWED_REDIRECTS) throw new TooManyRedirectsError()
        if (res.url.origin === origin) carriedCookies.push(...setCookieValues(res.headers))
        current = nextHop(current, res.status, res.redirectTo)
        res = await guardedRequest(current, guards)
      }
      const headers = fulfillableResponseHeaders(res.headers)
      const finalCookies = res.url.origin === origin ? setCookieValues(res.headers) : []
      delete headers['set-cookie']
      const cookies = [...carriedCookies, ...finalCookies]
      if (cookies.length > 0) headers['set-cookie'] = cookies.join('\n')
      await route.fulfill({ status: res.status, headers, body: res.body })
    } catch (err) {
      if (err instanceof ResponseTooLargeError) stop(new PageRenderError('too-large'))
      // Refused, failed, canceled or past the deadline: the page sees a
      // failed request, and the route is settled either way.
      await route.abort('failed').catch(() => {})
    }
  }

  // Starting the browser is bounded by the same deadline: Playwright's own
  // launch timeout kills a Chromium that hasn't finished starting by then.
  // The cleanup below waits for this to settle, so no browser is left
  // starting after `renderPage` returns.
  const launch = options.launchBrowser ?? ((o: LaunchOptions) => chromium.launch(o))
  const launching = launch({
    // The standard headless-in-docker flags, copied from `htmlToPdf.ts`
    // (`--no-sandbox` lets Chromium run as root in a container;
    // `--disable-dev-shm-usage` keeps it off the small default
    // /dev/shm). A shared launcher waits for a third user.
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--proxy-bypass-list=<-loopback>',
      // WebRTC is removed from pages below; this keeps any leftover
      // WebRTC traffic off direct UDP as well.
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    ],
    // Anything Chromium tries outside the routes below (a preconnect,
    // a prefetch) goes to an address that answers nothing.
    proxy: { server: 'http://127.0.0.1:9' },
    timeout: options.timeoutMs,
    ...options.launchOptions,
  })
  launching.catch(() => {})

  const work = (async (): Promise<string> => {
    browser = await launching
    options.onBrowser?.(browser)
    if (controller.signal.aborted) throw new PageRenderError('timeout')
    const context = await browser.newContext({ serviceWorkers: 'block' })
    await context.addInitScript(DISABLE_WEBRTC_SCRIPT)
    await context.routeWebSocket(/.*/, (ws) => ws.close({ code: 1008, reason: 'Not allowed' }))
    await context.route('**/*', answer)
    const page = await context.newPage()
    await page.goto(url, { waitUntil: 'load', timeout: options.timeoutMs })
    try {
      await page.waitForLoadState('networkidle', { timeout: Math.min(SETTLE_TIMEOUT_MS, options.timeoutMs) })
    } catch {
      // A page that keeps polling never goes quiet; read what it drew.
    }
    return page.content()
  })()
  work.catch(() => {})

  try {
    timer = setTimeout(() => stop(new PageRenderError('timeout')), options.timeoutMs)
    return await Promise.race([work, stopped])
  } catch (err) {
    if (err instanceof PageRenderError) throw err
    if (controller.signal.aborted) throw new PageRenderError('timeout')
    throw new PageRenderError('failed', err instanceof Error ? err.message.split('\n')[0] : String(err))
  } finally {
    clearTimeout(timer)
    controller.abort()
    // If the deadline passed while the browser was still starting, wait
    // for the launch to settle (its own timeout bounds that), then close
    // whatever started. Closing the browser settles every route still
    // waiting.
    const started = (browser as Browser | undefined) ?? (await launching.catch(() => undefined))
    await started?.close().catch(() => {})
  }
}
