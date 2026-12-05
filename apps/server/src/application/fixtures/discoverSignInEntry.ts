/**
 * Auto-discovery of an app-owned sign-in entry URL after a successful
 * `sign_in_resolver` call (ADR 0022 follow-up).
 *
 * The motivation: a replay runs the curated
 * sign-in helper spec end-to-end before the tests that need it. That spec needs `AUTH_<ROLE>_LOGIN_URL` in env to know where to
 * `page.goto(...)` and trigger the federated redirect to the IdP. Today
 * the value comes from either the operator-typed `credential.loginUrl`
 * or a planning-time `signInEntryUrl` capture. The capture is structurally
 * unreliable on click-triggered federated redirects (the intermediate
 * `/api/auth/login` is invisible at the MCP layer), so without operator
 * setup, replay fails loud.
 *
 * The fix: after `sign_in_resolver` returns `ok: true` (i.e. we know the
 * credential + this provider chain actually work), probe a small list of
 * provider-keyed auth-entry path candidates against the variant's
 * `baseUrl`. Whichever path returns a 3xx with `Location:` on the matched
 * IdP host IS the entry URL — that's exactly what replay needs.
 *
 * Why path-probing instead of redirect-chain capture: the planner's sign-in
 * click already happened by the time `sign_in_resolver` is called, and the
 * intermediate request graph isn't reachable from the post-auth page state.
 * We could instrument the browser at session-start to record every request,
 * but that requires injecting a listener into the MCP browser context which
 * is brittle. Probing common entry paths is a simpler and equally accurate
 * substitute for the dominant federated-OIDC patterns (NextAuth's
 * `/api/auth/login`, custom-rolled `/login`, etc.). Per-provider hints on
 * the catalog entry let Okta / Microsoft / Auth0 ship their own path lists
 * without changing the discovery code.
 *
 * Safety + precedence:
 *   - Operator-typed values (`loginUrlSource: 'operator'`) are never
 *     overwritten. Absence is treated as "operator" so a value an older
 *     row carries without a source marker stays authoritative.
 *   - Discovered values are written with `loginUrlSource: 'discovered'`
 *     so the credential card UI can render the "discovered automatically —
 *     edit if wrong" affordance (filed as a separate FE PR).
 *   - The probe uses Node's built-in `fetch` with `redirect: 'manual'` —
 *     no browser context, no shared cookies, no provider Playwright API.
 *     Stable across Playwright bumps. A timeout per probe (5s) prevents
 *     a slow/unreachable candidate from blocking the whole pass.
 */

/**
 * Probe a list of candidate sign-in entry paths against `baseUrl` and return
 * the first one whose redirect chain reaches a URL matching `idpPattern`.
 * Returns `undefined` if no candidate matches or all probes fail.
 *
 * Implementation notes:
 *   - `fetch` with `redirect: 'manual'` returns the 3xx response itself
 *     (with `Location:` header) instead of following it. Some apps return
 *     `308`s; we treat any 300-series response as a redirect candidate.
 *   - We follow that chain ourselves up to `MAX_REDIRECT_HOPS` and match the
 *     provider at ANY hop. Matching only the first `Location` meant
 *     an app that reaches its provider via its own API host was rejected,
 *     even though the very first candidate was correct.
 *   - We follow manually rather than with `redirect: 'follow'` so each hop's
 *     URL can be tested as we go, and so a loop is caught by a visited set
 *     instead of by the runtime's opaque internal cap.
 *   - Each candidate has an AbortController + 5s timeout covering its WHOLE
 *     chain, so a hung host (DNS black hole, dead server) or a long chain
 *     doesn't block later candidates. The outer pass is still bounded at
 *     `hints.length * 5s` in the worst case.
 *   - All errors are swallowed and we move on to the next candidate. The
 *     discovery is best-effort by design — a failed probe just means the
 *     operator might need to type the URL.
 */
/**
 * How many redirects one candidate may take before we stop following it.
 *
 * Reading only the FIRST `Location` header (the earlier behavior) rejected
 * every app whose sign-in bounces through its own infrastructure on the way
 * out. A real case: `/api/auth/login` -> the app's own API host -> Login.gov.
 * The first hop is not the provider, so the correct candidate — the first one
 * tried — was discarded, discovery gave up, and the operator was left to
 * hand-type a path they had no way to guess.
 *
 * Five is well past any real federated chain (2-3 hops is typical) while
 * still bounding a misconfigured app that redirects indefinitely.
 */
const MAX_REDIRECT_HOPS = 5

export async function discoverSignInEntryUrl(
  baseUrl: string,
  hints: ReadonlyArray<string>,
  idpPattern: RegExp,
  options: { perProbeTimeoutMs?: number; fetchFn?: typeof fetch } = {},
): Promise<string | undefined> {
  if (!baseUrl || hints.length === 0) return undefined

  const timeoutMs = options.perProbeTimeoutMs ?? 5000
  const fetchFn = options.fetchFn ?? fetch

  // Normalize baseUrl so `new URL(hint, baseUrl)` always resolves
  // correctly regardless of whether baseUrl carries a trailing slash.
  let normalizedBase: URL
  try {
    normalizedBase = new URL(baseUrl)
  } catch {
    return undefined
  }

  for (const hint of hints) {
    const candidateUrl = (() => {
      try {
        return new URL(hint, normalizedBase).toString()
      } catch {
        return null
      }
    })()
    if (!candidateUrl) continue

    const controller = new AbortController()
    // One budget for the whole chain, not per hop — a candidate still cannot
    // exceed `timeoutMs` no matter how many redirects it strings together.
    const timeout = setTimeout(() => controller.abort(), timeoutMs)
    try {
      let current = candidateUrl
      const visited = new Set<string>()

      for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
        // A redirect loop (A -> B -> A) would otherwise spin until the
        // abort fires, burning the candidate's whole budget on a chain
        // that can never arrive anywhere.
        if (visited.has(current)) break
        visited.add(current)

        const response = await fetchFn(current, {
          redirect: 'manual',
          signal: controller.signal,
          // Some apps gate /api/auth/login behind an accept header or a UA
          // check. A neutral browser-shaped UA is the safest default; the
          // probe is read-only and unauthenticated so this doesn't trigger
          // bot-detection countermeasures aimed at form submissions.
          headers: { 'user-agent': 'Mozilla/5.0 (OttoTester sign-in-entry discovery)' },
        })

        if (response.status < 300 || response.status >= 400) break // terminal, no match
        const location = response.headers.get('location')
        if (!location) break // 3xx with no destination — nothing to follow

        // Resolve against the CURRENT url so relative Location headers
        // (`/v1/users/login`) work at every hop, not just the first.
        const next = (() => {
          try {
            return new URL(location, current).toString()
          } catch {
            return null
          }
        })()
        if (!next) break

        // Match anywhere in the chain. The identity provider is frequently
        // several hops in — a federated app typically bounces through its
        // own API host first — and returning `candidateUrl` (not `next`)
        // is deliberate: the caller wants the app-owned entry that STARTS
        // the flow, not the provider URL it ends at.
        if (idpPattern.test(next)) return candidateUrl

        current = next
      }
    } catch {
      // Network error / timeout / DNS failure — try the next candidate.
    } finally {
      clearTimeout(timeout)
    }
  }

  return undefined
}
