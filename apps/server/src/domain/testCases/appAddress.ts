/**
 * The app's address inside saved tests and plans.
 *
 * A saved test names a page of the app by its path, `appUrl('/login')`, and
 * a plan step says "Navigate to /login". The run supplies the address. This
 * module holds the one rule for "is this address under the app's address",
 * the join that puts a path back under an address, and the step rewrites
 * both ways.
 *
 * Why in `domain/`: the test case builder (`createShreddedTestCase`) saves
 * step addresses as paths, and `domain/` cannot import `application/`. The
 * script rewrite, the sign-in addresses and the startup pass import it from
 * here. Nothing owned the app's address before: `alignFirstGoto` compares
 * whole URLs, and `helpers.ts` only formats steps.
 *
 * The rule, each part a decision:
 *   - Exact scheme, host and port, then a path boundary: after the address's
 *     own path comes the end, `/`, `?` or `#`. So `https://site.evil` and
 *     `https://site/basic-old` never match `https://site` or
 *     `https://site/basic`.
 *   - The address's path is compared without its trailing slash, so
 *     `https://site/basic` and `https://site/basic/` are the same address.
 *   - What follows the address is kept exactly as written, query and
 *     fragment included, so `join(pathOf(x, a), a)` gives `x` back. The one
 *     exception is the next rule's `form.html/`, which is not a real page.
 *   - An address that is a page, not a folder, is where a lone `/` goes:
 *     on `https://site/web/form.html`, `/`, `/?q=1` and `/#top` join to
 *     the page itself, never to `form.html/`. A plan saves the page itself
 *     as "Navigate to /", so without this the page would come back with a
 *     slash, which is a different address. Any longer path, such as
 *     `/login`, still joins under it, as on a folder. An address is a page
 *     when its path ends in a dot and letters only (`PAGE_PATH`). A page
 *     with no dot in its name, such as `/contact-us`, reads as a folder,
 *     since the address alone can't tell the two apart; so do `/v1.2` and
 *     `/app`, which keep what they open today.
 *   - An address's own query or fragment is not where its pages are, so
 *     matching and joining ignore it. A page's own query stays in its path.
 *     A CI run's address may not carry one at all (`targetUrlProblem`).
 *   - When more than one address matches, the one with the longer path
 *     wins, since it is the more specific.
 *   - A pattern (a plan's `url_matches`, a regex in a script) isn't an
 *     address. It is never joined to one, which would change what it
 *     accepts. In a plan, one that starts with `^/` means the path starts at
 *     the app's address, since no address starts with a `/`.
 *
 * `tests/app.ts` (`APP_URL_HELPER_SOURCE`) repeats the join, because a test
 * process cannot import server code. The two must agree.
 *
 * Pure: strings in, strings out.
 */
import type { IMcpStep, TypedAssertion } from '@server/db/models/mcpStep.js'
import type { TestRunRequest } from '@server/types/index.js'

/** An app address split into the parts the rule compares. */
interface ParsedAddress {
  /** `scheme://host[:port]`, lower case, as `URL.origin` gives it. */
  origin: string
  /** The address's path without its trailing slash; `''` for the root. */
  path: string
  /** Whether the address is a page rather than a folder (`PAGE_PATH`). */
  isPage: boolean
}

/** An address path that names a page, not a folder: it ends in a dot and
 * letters only, such as `/web/form.html` or `/default.aspx`. Not `/v1.2`,
 * whose dot is followed by a digit, nor `/app/`. `tests/app.ts` repeats it. */
const PAGE_PATH = /\.[a-z]+$/i

/** `/` on its own, or followed only by a query or fragment: what a lone `/`
 * means on a page address (`joinAppAddress`). `tests/app.ts` repeats it. */
const LONE_SLASH = /^\/(?=$|[?#])/

function parseAddress(address: string | undefined): ParsedAddress | undefined {
  const text = address?.trim()
  if (!text) return undefined
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  return { origin: url.origin, path: url.pathname.replace(/\/+$/, ''), isPage: PAGE_PATH.test(url.pathname) }
}

/**
 * How many leading characters of `text` are the app's address, using the
 * longest matching address, or undefined when none matches. The rest of
 * `text` after that many characters is what the saved form keeps.
 */
export function appAddressPrefixLength(text: string, addresses: ReadonlyArray<string | undefined>): number | undefined {
  let best: number | undefined
  for (const address of addresses) {
    const parsed = parseAddress(address)
    if (!parsed) continue
    const { origin, path } = parsed
    if (text.slice(0, origin.length).toLowerCase() !== origin) continue
    const afterOrigin = text.slice(origin.length)
    if (!afterOrigin.startsWith(path)) continue
    if (!isBoundary(afterOrigin[path.length])) continue
    const length = origin.length + path.length
    if (best === undefined || length > best) best = length
  }
  return best
}

/** Whether a character, or the end, may follow the app's address. */
const isBoundary = (ch: string | undefined): boolean => ch === undefined || ch === '/' || ch === '?' || ch === '#'

/**
 * Whether `text` holds the app's address anywhere, with its scheme or
 * without. Not how a saved form is chosen (`appAddressPrefixLength` is):
 * this finds what must not be saved at all, such as a regex that only
 * matches one environment.
 *
 * The host counts after `//`, or where `text` starts with it. At the start
 * it must look like one (a dot, a port, or `localhost`), so an app at
 * `http://web` doesn't own every path that starts with `web`.
 */
export function holdsAppAddress(text: string, addresses: ReadonlyArray<string | undefined>): boolean {
  const lower = text.toLowerCase()
  return addresses.some(address => {
    const parsed = parseAddress(address)
    if (!parsed) return false
    const host = parsed.origin.slice(parsed.origin.indexOf('//') + 2)
    for (let at = lower.indexOf(host); at >= 0; at = lower.indexOf(host, at + 1)) {
      const starts = lower.startsWith('//', at - 2) || (at === 0 && (/[.:]/.test(host) || host === 'localhost'))
      const after = text.slice(at + host.length)
      if (starts && after.startsWith(parsed.path) && isBoundary(after[parsed.path.length])) return true
    }
    return false
  })
}

/** What follows the app's address in `url` (`''`, `/login`, `?q=1`, `#top`),
 * or undefined when `url` is not under any of `addresses`. */
export function appPathOf(url: string, addresses: ReadonlyArray<string | undefined>): string | undefined {
  const length = appAddressPrefixLength(url, addresses)
  return length === undefined ? undefined : url.slice(length)
}

/**
 * Put a path back under an address: the address without its trailing slash,
 * then the path. A path that starts with neither `/`, `?` nor `#` gets a
 * `/`, so `login` and `/login` open the same page. On an address that is a
 * page, a lone `/` (alone, or before a query or fragment) is the page
 * itself, so `/` on `https://site/form.html` opens `https://site/form.html`.
 * A full address is returned as it is. Undefined when `address` can't be
 * used.
 */
export function joinAppAddress(path: string, address: string | undefined): string | undefined {
  const parsed = parseAddress(address)
  if (!parsed) return undefined
  if (/^[a-z][a-z\d+.-]*:/i.test(path)) return path
  const own = parsed.isPage && LONE_SLASH.test(path) ? path.slice(1) : path
  const rest = own === '' || /^[/?#]/.test(own) ? own : `/${own}`
  return parsed.origin + parsed.path + rest
}

/**
 * Move an address under the app onto the run's address. Matching uses both
 * the variant's saved address and the run's, so an address already under
 * the run's address comes back unchanged and running it twice changes
 * nothing. Anything else, such as an outside sign-in provider, is returned
 * as it is.
 */
export function rebaseAppAddress(url: string, savedAddress: string | undefined, runAddress: string | undefined): string {
  if (!runAddress?.trim()) return url
  const path = appPathOf(url, [savedAddress, runAddress])
  if (path === undefined) return url
  return joinAppAddress(path, runAddress) ?? url
}

/** The address a run opens: the CI deployment's when one was sent, else the
 * variant's saved address. */
export function runAppAddress(request: Pick<TestRunRequest, 'targetUrl' | 'variant'>): string {
  return request.targetUrl?.trim() || request.variant.baseUrl
}

/** The two addresses a run's tests and steps may hold for the app: the
 * variant's saved address and the one the run opens. Both are saved as the
 * same path. */
export function appAddressesOf(request: Pick<TestRunRequest, 'targetUrl' | 'variant'>): string[] {
  return [request.variant.baseUrl, runAppAddress(request)]
}

/** Full http(s) addresses in prose. Sentence punctuation at the end is
 * trimmed off each match by the callers. Shared with `extractUrlsFromSteps`
 * so both read the same addresses out of a step. */
export const PROSE_URL = /https?:\/\/[^\s"'<>)\]]+/gi

/**
 * A path in prose: a `/` that starts the text or follows a space, a bracket
 * or a quote, then path characters. `and/or`, `12/31` and `Yes / No` are not
 * paths. The app's root, a lone `/`, counts only before the end of the text
 * or sentence punctuation that ends it, so "Save / Cancel" is left alone.
 */
const PROSE_PATH = /(^|[\s(["'`])(\/(?!\/)[\w\-.~%!$&*+,;=:@/?#[\]]*)/g

function trimSentenceEnd(text: string): { core: string; tail: string } {
  const m = /[.,;:!?)\]]+$/.exec(text)
  return m ? { core: text.slice(0, m.index), tail: m[0] } : { core: text, tail: '' }
}

/**
 * Save the app's addresses in prose as paths: "Navigate to
 * https://site/basic/login." becomes "Navigate to /login.". The root becomes
 * `/`. Addresses elsewhere are left as written.
 */
export function addressesToPaths(text: string, addresses: ReadonlyArray<string | undefined>): string {
  return text.replace(PROSE_URL, match => {
    const { core, tail } = trimSentenceEnd(match)
    const path = appPathOf(core, addresses)
    if (path === undefined) return match
    return (path === '' || !path.startsWith('/') ? `/${path}` : path) + tail
  })
}

/**
 * Show the paths in prose as full addresses under the run's address, the
 * reverse of `addressesToPaths`, so an agent's browser never has to work out
 * a relative address. A lone `/` is joined only when it ends the text or a
 * sentence; a step that names the root some other way falls back to the
 * run's address, which is the same page.
 */
export function pathsToAddresses(text: string, runAddress: string | undefined): string {
  if (!parseAddress(runAddress)) return text
  return text.replace(PROSE_PATH, (match, lead: string, rawPath: string, offset: number, whole: string) => {
    const { core, tail } = trimSentenceEnd(rawPath)
    if (core === '') return match
    if (core === '/') {
      const after = whole.slice(offset + match.length)
      const endsSentence = tail !== '' ? /^(\s|$)/.test(after) : after === ''
      if (!endsSentence) return match
    }
    return lead + (joinAppAddress(core, runAddress) ?? core) + tail
  })
}

function mapAssertionText(a: TypedAssertion, map: (text: string) => string, what: 'every' | 'addresses'): TypedAssertion {
  if (a.kind === 'freeform' && what === 'every') {
    const text = map(a.text)
    return text === a.text ? a : { ...a, text }
  }
  if (a.kind === 'url_matches' && what === 'every') {
    const pattern = map(a.pattern)
    return pattern === a.pattern ? a : { ...a, pattern }
  }
  // A whole address is one of the app's pages like any other. A URL
  // parameter's value is not: the app can put an address in one, and the
  // check compares what the parameter holds.
  if (a.kind === 'url_equals') {
    const value = map(a.value)
    return value === a.value ? a : { ...a, value }
  }
  return a
}

function mapStepText(steps: IMcpStep[], map: (text: string) => string, what: 'every' | 'addresses'): IMcpStep[] {
  return steps.map(step => {
    const perform = typeof step.perform === 'string' ? map(step.perform) : step.perform
    const expect = (step.expect ?? []).map(a => mapAssertionText(a, map, what))
    const same = perform === step.perform && expect.every((a, i) => a === step.expect?.[i])
    return same ? step : { ...step, perform, expect }
  })
}

/**
 * A plan's steps with the app's addresses saved as paths: each step's
 * action, free-text checks and URL checks. Page text a check compares
 * against is left alone, since the page shows what it shows. Steps that
 * don't change are returned as the same objects.
 */
export function stepsWithAppPaths(steps: IMcpStep[], addresses: ReadonlyArray<string | undefined>): IMcpStep[] {
  return mapStepText(steps, text => addressesToPaths(text, addresses), 'every')
}

/** A plan's steps as an agent is shown them: each path in an action, and
 * each whole address a check names, joined to the run's address. A pattern
 * and a check in plain words are shown as they are saved: a check is never
 * opened, and joining one to an address changes what it accepts ("contains
 * /search" would name one host, and `(/a|/b)` only half of it). Never
 * saved. */
export function stepsWithFullAddresses(steps: IMcpStep[], runAddress: string | undefined): IMcpStep[] {
  return mapStepText(steps, text => pathsToAddresses(text, runAddress), 'addresses')
}
