/**
 * urlFetch — SSRF-hardened fetch of an operator-supplied remote
 * document.
 *
 * **Why a module of its own.** Reading an arbitrary URL a customer
 * pastes is a Server-Side Request Forgery surface: without guards it can
 * be pointed at `169.254.169.254` (cloud metadata), `localhost`, or an
 * RFC-1918 private range to reach internal services. It's a horizontal
 * mechanical primitive (network I/O), hence `infrastructure/`.
 *
 * **The app scan goes through here too.** It once used a plain `fetch`,
 * on the reasoning that it only read the customer's own configured app
 * URL. That reasoning didn't hold: the preview scan reads any address a
 * member with `variants.write` types, before any variant exists. So the
 * scan downloads through `fetchRemoteDocument` under
 * `APP_UNDER_TEST_POLICY`, which refuses only the cloud metadata
 * addresses: the app under test usually lives on an internal address,
 * which the link policies would refuse.
 *
 * **Why `node:http`/`node:https` and not global `fetch`.** The
 * connect-time IP guard is the primary defense against DNS rebinding:
 * we hand Node's socket layer a custom `lookup` that resolves the host
 * and refuses any private/loopback/link-local/metadata address, so the
 * socket never opens to a blocked IP even if DNS flips between our
 * check and the connect. Node's `http.request` accepts that `lookup`
 * option directly (and preserves TLS SNI, since we still connect by
 * hostname); undici's global `fetch` does not expose it without
 * pulling in the `undici` package as a new dependency. Literal-IP URLs
 * skip DNS entirely, so those are validated up front in
 * `validateHopUrl` before the request is issued.
 *
 * **Guards (every one required by the issue's Security section):**
 *   - Scheme allowlist: `http`/`https` only; `file:`/`ftp:`/`data:`/
 *     `blob:` (and anything else) rejected by name.
 *   - Embedded credentials (`https://user:pass@host`) rejected, not
 *     stripped — a credential-bearing URL is almost always accidental
 *     and must not be stored or logged.
 *   - Every hop's host resolved and refused if it lands in loopback /
 *     private / link-local / unique-local / cloud-metadata ranges
 *     (IPv4, IPv6, and IPv4-mapped IPv6 forms).
 *   - Redirects followed manually and re-validated per hop (a public
 *     URL can 302 to an internal one), capped at 5.
 *   - Byte cap bounds BOTH transferred (raw) and decompressed bytes —
 *     a small gzip'd response must not decompress into a memory bomb.
 *   - Wall-clock timeout per hop (env `REFERENCE_DOC_LINK_FETCH_
 *     TIMEOUT_MS`, default 10 000).
 *
 * **Residual risk.** A TOCTOU window exists between the literal-IP
 * pre-check and the socket connect for *literal-IP* URLs; for hostname
 * URLs the connect-time `lookup` closes it. The private-range block on
 * the resolved connect IP is the primary guard and is documented here
 * as the accepted residual, matching the issue's Security note.
 *
 * The content-type allowlist (HTML vs a supported file type) is NOT
 * enforced here — this primitive returns raw bytes + the observed
 * `Content-Type`; the caller (the reference-doc link route) resolves
 * the type by precedence and decides what to accept.
 */
import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP, type LookupFunction } from 'node:net'
import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from 'node:dns'
import { createGunzip, createInflate, createBrotliDecompress } from 'node:zlib'
import { PassThrough } from 'node:stream'
import {
  DEFAULT_ADDRESS_POLICY,
  isAddressAllowed,
  isNameRefused,
  type AddressPolicy,
} from './addressPolicy.js'

export {
  APP_UNDER_TEST_POLICY,
  buildAddressPolicy,
  checkSiteList,
  DEFAULT_ADDRESS_POLICY,
  InvalidSiteListError,
  isAddressAllowed,
  isOwnNetworkAddress,
  type AddressPolicy,
  type AddressPolicyInput,
  type InternalAddresses,
  type SiteListProblem,
} from './addressPolicy.js'

/** Hard cap on redirect hops. A public URL can 302 to an internal
 * one, so each hop is re-validated; 5 is generous for legitimate
 * shorteners / canonicalization chains while bounding a redirect loop. */
const MAX_REDIRECTS = 5

/** Default per-hop timeout when the caller doesn't override. The route
 * reads `REFERENCE_DOC_LINK_FETCH_TIMEOUT_MS`; this is the fallback the
 * primitive uses if called without one. */
export const DEFAULT_FETCH_TIMEOUT_MS = 10_000

/** Base class for every failure this module raises. Carries a stable
 * `code` the route maps to a plain-language, user-facing reason. */
export class UrlFetchError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'UrlFetchError'
    this.code = code
  }
}

/** The pasted string isn't a usable http(s) URL: unparseable, a
 * disallowed scheme (`file:`/`ftp:`/`data:`/`blob:`/…), or it embeds
 * credentials. */
export class InvalidUrlError extends UrlFetchError {
  constructor(message: string) {
    super('invalid-url', message)
    this.name = 'InvalidUrlError'
  }
}

/** The URL (or a redirect target) resolves to an address we refuse to
 * connect to — loopback, private, link-local, unique-local, or a
 * cloud-metadata endpoint. The SSRF block. */
export class SsrfBlockedError extends UrlFetchError {
  constructor(hostOrIp: string) {
    // Deliberately vague message — the operator-facing copy is set by
    // the route ("We couldn't open that link"); this internal message
    // is for logs. Do NOT echo the resolved internal IP to the client.
    super('blocked-address', `Refusing to connect to a non-public address for "${hostOrIp}".`)
    this.name = 'SsrfBlockedError'
  }
}

/** More than `MAX_REDIRECTS` hops. */
export class TooManyRedirectsError extends UrlFetchError {
  constructor() {
    super('too-many-redirects', `The link redirected more than ${MAX_REDIRECTS} times.`)
    this.name = 'TooManyRedirectsError'
  }
}

/** The request didn't complete within the timeout. */
export class FetchTimeoutError extends UrlFetchError {
  constructor(timeoutMs: number) {
    super('timeout', `The link took longer than ${timeoutMs} ms to respond.`)
    this.name = 'FetchTimeoutError'
  }
}

/** The response exceeded the byte cap — measured on raw transferred
 * bytes AND on decompressed bytes (the gzip-bomb guard). */
export class ResponseTooLargeError extends UrlFetchError {
  constructor(maxBytes: number) {
    super('too-large', `The link's content is larger than the ${maxBytes}-byte limit.`)
    this.name = 'ResponseTooLargeError'
  }
}

/** A network-level failure or a non-2xx status (404, a sign-in wall's
 * 401/403, a 5xx, a DNS miss, a reset). */
export class FetchFailedError extends UrlFetchError {
  readonly status?: number
  constructor(message: string, status?: number) {
    super('fetch-failed', message)
    this.name = 'FetchFailedError'
    this.status = status
  }
}

/** The caller's cancel signal fired: the work it belonged to was given
 * up (the browser fallback hit its deadline), so nothing still waits on
 * this request. */
export class FetchCancelledError extends UrlFetchError {
  constructor() {
    super('cancelled', 'The request was canceled.')
    this.name = 'FetchCancelledError'
  }
}

/** How many bytes a caller may still read: ONE count, shared across every
 * request that draws on it. The plain download gives each link its own;
 * the browser fallback shares one across a whole page load, including
 * requests running at the same time. Each response is charged the larger
 * of what it transferred and what it unpacked to, so an uncompressed
 * body counts once and a small compressed one is charged its unpacked
 * size, which is the gzip-bomb guard. */
export class ByteBudget {
  private used = 0
  constructor(readonly limit: number) {}

  /** Charge `n` more bytes. False once the total passes the limit. */
  charge(n: number): boolean {
    this.used += n
    return this.used <= this.limit
  }

  /** Bytes still allowed, for an early refusal on an honest
   * `Content-Length`. */
  remaining(): number {
    return this.limit - this.used
  }
}

export interface FetchRemoteDocumentOptions {
  /** Abort once this many bytes have transferred OR decompressed.
   * The route passes the per-doc 5 MB cap. */
  maxBytes: number
  /** Per-hop wall-clock timeout. Defaults to
   * `DEFAULT_FETCH_TIMEOUT_MS`. */
  timeoutMs?: number
  /** TEST SEAM ONLY. Hostnames listed here are exempt from the
   * private-address block, so a test can point the fetcher at a
   * loopback server (`127.0.0.1`) to exercise the byte-cap / redirect /
   * timeout paths. Production callers (the reference-doc link route)
   * NEVER pass this — with it absent, loopback and every private range
   * are refused. A redirect *target* that isn't in this set is still
   * blocked even when the initial host is exempt, which is exactly how
   * the redirect-revalidation test proves per-hop enforcement. */
  allowlistedHostsForTests?: readonly string[]
  /** Which addresses the link may reach (`addressPolicy.ts`). The
   * reference-doc link routes pass the install's policy; absent, the
   * default applies: internal network blocked, no lists. */
  policy?: AddressPolicy
  /** Request headers for every hop. Absent, the plain download's own. */
  headers?: Record<string, string>
  /** Read the body of a 4xx or 5xx answer instead of throwing. The app
   * scan wants it: a sign-in page often answers 401 with its form. */
  keepErrorBodies?: boolean
  /** Keep the first `maxBytes` bytes and stop, instead of throwing
   * `ResponseTooLargeError`. For readers that only look at the start. */
  stopAtCap?: boolean
  /** Cancels the whole download, every hop included. */
  signal?: AbortSignal
}

export interface FetchRemoteDocumentResult {
  /** The response body. Bounded by `maxBytes`. */
  bytes: Buffer
  /** The final response's `Content-Type` header, lowercased, params
   * intact (e.g. `text/html; charset=utf-8`). Empty string when the
   * server sent none. */
  contentType: string
  /** The URL actually read from (post-redirect). Used only as the
   * document base for HTML extraction — NEVER stored as the doc's
   * identity (the operator's original URL is). */
  finalUrl: string
  /** The final response's status. */
  status: number
  /** The final response's headers, as Node received them. */
  headers: IncomingHttpHeaders
}

/** Parse `raw`, then enforce the scheme + credential guards and the
 * address policy for what is known without DNS: a Never read name, or a
 * link written as an address. Returns the validated `URL`. Exported for
 * direct unit testing, and reused for every redirect hop. Checks on the
 * addresses a name points to happen at connect time, in the custom
 * `lookup`, which sees the address the socket will actually use. */
export function validateHopUrl(
  raw: string,
  policy: AddressPolicy = DEFAULT_ADDRESS_POLICY,
): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new InvalidUrlError('That doesn\'t look like a valid web address.')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    // Name the rejected scheme so the posture is explicit, not implied.
    throw new InvalidUrlError(
      `Only http and https links are supported (got "${url.protocol}").`,
    )
  }
  // Reject embedded credentials rather than stripping them — a
  // `user:pass@host` URL is almost always accidental and must never be
  // stored or logged.
  if (url.username || url.password) {
    throw new InvalidUrlError('Remove the username/password from the link and try again.')
  }
  // A literal-IP host skips DNS, so the connect-time lookup guard never
  // sees it — validate the literal here. Bracketed IPv6 hosts arrive as
  // `[::1]`; strip the brackets for the family/range check.
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (isNameRefused(host, policy)) throw new SsrfBlockedError(host)
  if (isIP(host) && !isAddressAllowed(host, host, policy)) throw new SsrfBlockedError(host)
  return url
}

/** True when `ip` is refused under the default policy (internal network
 * blocked, no lists): loopback, private, link-local (incl. the
 * cloud-metadata endpoints), unspecified, multicast or reserved, in any
 * IPv4 or IPv6 form, including IPv4 written inside IPv6. Anything that
 * isn't an address is refused too. The ranges live in
 * `addressPolicy.ts`. Pure + exported for direct unit testing. */
export function isBlockedAddress(ip: string): boolean {
  return !isAddressAllowed('', ip, DEFAULT_ADDRESS_POLICY)
}

/** Build the `dns.lookup`-compatible function Node's socket layer will
 * call to resolve a hostname. It refuses to hand back any address the
 * policy refuses, so the socket never connects to one — the primary
 * guard against DNS rebinding. One refused answer refuses the whole
 * name, so a client can't be steered to it. */
function makeSafeLookup(policy: AddressPolicy): LookupFunction {
  const safeLookup: LookupFunction = (hostname, options, callback) => {
    const opts: LookupOptions =
      typeof options === 'object' && options ? (options as LookupOptions) : {}
    dnsLookup(hostname, { ...opts, all: true }, (err, addresses: LookupAddress[]) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cb = callback as (...args: any[]) => void
      if (err) return cb(err)
      const list = addresses ?? []
      for (const a of list) {
        if (!isAddressAllowed(hostname, a.address, policy)) return cb(new SsrfBlockedError(hostname))
      }
      // Mirror the `all` flag the caller asked for.
      if (opts.all) return cb(null, list)
      const first = list[0]
      if (!first) return cb(new FetchFailedError(`Could not resolve "${hostname}".`))
      cb(null, first.address, first.family)
    })
  }
  return safeLookup
}

/** Fetch a remote document with the full SSRF guard set. Throws a
 * `UrlFetchError` subclass on any failure; never returns a partial
 * body. */
export async function fetchRemoteDocument(
  rawUrl: string,
  options: FetchRemoteDocumentOptions,
): Promise<FetchRemoteDocumentResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS
  const basePolicy = options.policy ?? DEFAULT_ADDRESS_POLICY
  const policy: AddressPolicy = options.allowlistedHostsForTests
    ? { ...basePolicy, hostsExemptForTests: options.allowlistedHostsForTests }
    : basePolicy
  const budget = new ByteBudget(options.maxBytes)
  let url = rawUrl

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    // A failure status throws before its body is read, so a big error
    // page still reads as an ordinary failure, not as "too large".
    // Unless the caller keeps error bodies.
    const res = await guardedRequest(
      { url, headers: options.headers },
      {
        policy,
        timeoutMs,
        budget,
        signal: options.signal,
        rejectFailureStatus: !options.keepErrorBodies,
        stopAtCap: options.stopAtCap,
      },
    )

    // Redirect: loop, and the next request re-validates the target.
    if (res.redirectTo) {
      if (hop === MAX_REDIRECTS) throw new TooManyRedirectsError()
      url = res.redirectTo
      continue
    }

    const contentType = (res.headers['content-type'] ?? '').toString().toLowerCase()
    return { bytes: res.body, contentType, finalUrl: res.url.href, status: res.status, headers: res.headers }
  }
  // Unreachable — the loop returns or throws — but satisfies the type.
  throw new TooManyRedirectsError()
}

/** One request to send through the guards. Without `headers`, the
 * plain download's own headers are used. */
export interface GuardedRequestInput {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: Buffer
}

export interface GuardedRequestOptions {
  policy: AddressPolicy
  /** Per-request wall-clock timeout. */
  timeoutMs: number
  /** The bytes this request may draw on, shared with the caller's other
   * requests. */
  budget: ByteBudget
  /** Fires when the caller gives up; the request stops at once. */
  signal?: AbortSignal
  /** Throw `FetchFailedError` for any status other than 2xx or a 3xx
   * redirect, before reading the body. The plain download wants this;
   * the browser fallback doesn't, because a page's scripts may need an
   * error response's body. */
  rejectFailureStatus?: boolean
  /** Keep the body up to the budget and stop there, instead of throwing
   * `ResponseTooLargeError`. */
  stopAtCap?: boolean
}

export interface GuardedResponse {
  /** The address that was asked, after validation. */
  url: URL
  status: number
  headers: IncomingHttpHeaders
  /** The decoded body. Empty for a redirect, whose body is never read. */
  body: Buffer
  /** For a 3xx with a `Location`, the absolute address it points to. It
   * is NOT followed or checked here: whoever asks for it next sends it
   * through these guards again. */
  redirectTo?: string
}

/** Send one request through every guard and read its body: the hop is
 * validated against the policy, the socket connects only through the
 * safe lookup, a redirect is returned instead of followed, the body
 * draws on the caller's byte budget, and the caller's signal cancels it.
 * The plain download and the browser fallback both send every request
 * through here, so there is one implementation of the guards. */
export async function guardedRequest(
  input: GuardedRequestInput,
  options: GuardedRequestOptions,
): Promise<GuardedResponse> {
  const url = validateHopUrl(input.url, options.policy)
  const res = await sendRequest(url, input, options)
  const status = res.statusCode ?? 0

  if (status >= 300 && status < 400 && res.headers.location) {
    res.resume()
    res.destroy()
    let next: URL
    try {
      next = new URL(res.headers.location, url)
    } catch {
      throw new InvalidUrlError('The link redirected to an address we couldn\'t read.')
    }
    return { url, status, headers: res.headers, body: Buffer.alloc(0), redirectTo: next.href }
  }

  if (options.rejectFailureStatus && (status < 200 || status >= 300)) {
    res.resume()
    res.destroy()
    throw new FetchFailedError(`The link returned HTTP ${status}.`, status)
  }

  const body = await readCappedBody(res, options.budget, options.timeoutMs, options.signal, options.stopAtCap)
  return { url, status, headers: res.headers, body }
}

/** The plain download's request headers. `identity` keeps transferred
 * bytes == decoded bytes in the common case; the body reader still caps
 * decompressed bytes for servers that compress anyway. */
const PLAIN_DOWNLOAD_HEADERS: Record<string, string> = {
  'accept-encoding': 'identity',
  'user-agent': 'OttoTester-ReferenceDocFetcher/1.0 (+https://ottotester.ai)',
  accept:
    'text/html,application/xhtml+xml,application/pdf,text/plain,' +
    'text/markdown,application/vnd.openxmlformats-officedocument.wordprocessingml.document,' +
    '*/*;q=0.8',
}

/** Issue a single request (no redirect following) and resolve with the
 * live `IncomingMessage` once headers arrive. Rejects with a typed
 * error on timeout / socket failure / cancel. */
function sendRequest(
  url: URL,
  input: GuardedRequestInput,
  options: GuardedRequestOptions,
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const { timeoutMs, signal } = options
    if (signal?.aborted) return reject(new FetchCancelledError())
    const requestFn = url.protocol === 'https:' ? httpsRequest : httpRequest
    let settled = false
    const req = requestFn(
      url,
      {
        method: input.method ?? 'GET',
        // Connect-time IP guard — the socket never opens to a blocked
        // address (DNS-rebinding-resistant).
        lookup: makeSafeLookup(options.policy),
        headers: input.headers ?? PLAIN_DOWNLOAD_HEADERS,
      },
      (res) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolve(res)
      },
    )
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      req.destroy()
      reject(new FetchTimeoutError(timeoutMs))
    }, timeoutMs)
    const onAbort = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      req.destroy()
      reject(new FetchCancelledError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    req.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      // A blocked-address error surfaces here (the lookup called back
      // with it); pass it through untranslated so the route can tell
      // SSRF-refusal from a plain network miss.
      if (err instanceof UrlFetchError) reject(err)
      else reject(new FetchFailedError(`Couldn't reach the link: ${err.message}.`))
    })
    req.end(input.body)
  })
}

/** Read the response body, aborting the moment EITHER the raw
 * transferred byte count OR the decompressed byte count passes what the
 * budget allows. The decompressed guard is the gzip-bomb defense: a tiny
 * compressed payload that inflates past the cap is killed mid-stream.
 * The caller's signal stops it too.
 *
 * With `stopAtCap`, reaching the budget ends the read instead of failing
 * it: the bytes up to the budget are kept, the rest is never read, and
 * the connection is closed. For a reader that only looks at the start. */
function readCappedBody(
  res: IncomingMessage,
  budget: ByteBudget,
  timeoutMs: number,
  signal?: AbortSignal,
  stopAtCap = false,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const maxBytes = budget.limit
    const encoding = (res.headers['content-encoding'] ?? '').toString().toLowerCase()
    // Early reject on an honest Content-Length over what's left.
    const declaredLen = Number(res.headers['content-length'])
    if (!stopAtCap && Number.isFinite(declaredLen) && declaredLen > budget.remaining()) {
      res.resume()
      res.destroy()
      return reject(new ResponseTooLargeError(maxBytes))
    }
    if (signal?.aborted) {
      res.destroy()
      return reject(new FetchCancelledError())
    }

    let settled = false
    const fail = (err: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      res.destroy()
      decoder.destroy()
      reject(err)
    }
    const timer = setTimeout(() => fail(new FetchTimeoutError(timeoutMs)), timeoutMs)
    const onAbort = () => fail(new FetchCancelledError())
    signal?.addEventListener('abort', onAbort, { once: true })

    // This response is charged the larger of what it transferred and what
    // it unpacked to, so far; each step charges only the increase.
    let rawBytes = 0
    let decodedBytes = 0
    let charged = 0
    const chargeIncrease = (): boolean => {
      const owed = Math.max(rawBytes, decodedBytes) - charged
      if (owed <= 0) return true
      charged += owed
      return budget.charge(owed)
    }

    res.on('data', (chunk: Buffer) => {
      rawBytes += chunk.length
      // Stopping at the cap: the decoded bytes below decide, except that
      // a transfer far past the cap with little decoded is cut off too.
      if (stopAtCap) {
        if (rawBytes > maxBytes * 4) finish()
        return
      }
      if (!chargeIncrease()) fail(new ResponseTooLargeError(maxBytes))
    })

    const decoder =
      encoding === 'gzip' || encoding === 'x-gzip'
        ? createGunzip()
        : encoding === 'deflate'
          ? createInflate()
          : encoding === 'br'
            ? createBrotliDecompress()
            : new PassThrough()

    const chunks: Buffer[] = []
    // Ends the read with what it has. Used only when stopping at the cap.
    function finish() {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      res.destroy()
      decoder.destroy()
      resolve(Buffer.concat(chunks))
    }
    decoder.on('data', (chunk: Buffer) => {
      if (stopAtCap) {
        // Trim before keeping, so one chunk bigger than what is left
        // can't slip past the cap whole.
        const room = Math.max(0, budget.remaining())
        const keep = chunk.length > room ? chunk.subarray(0, room) : chunk
        decodedBytes += keep.length
        budget.charge(keep.length)
        if (keep.length > 0) chunks.push(keep)
        if (budget.remaining() <= 0) finish()
        return
      }
      decodedBytes += chunk.length
      if (!chargeIncrease()) return fail(new ResponseTooLargeError(maxBytes))
      chunks.push(chunk)
    })
    decoder.on('end', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(Buffer.concat(chunks))
    })
    decoder.on('error', () =>
      fail(new FetchFailedError('The link\'s content could not be read.')),
    )
    res.on('error', () => fail(new FetchFailedError('The connection dropped while reading the link.')))
    res.pipe(decoder)
  })
}
