/**
 * HIBP screening helper — pin the k-anonymity protocol contract +
 * fail-open semantics. No real network calls: `fetch` is stubbed
 * per-test with the exact response shape HIBP returns.
 *
 * What we're pinning:
 *   1. Correct k-anonymity payload — first 5 hex chars of SHA-1
 *      sent, never the full hash or plaintext.
 *   2. `Add-Padding: true` header sent (traffic-analysis defense).
 *   3. Match logic: compare against the remaining 35 chars of
 *      SHA-1, case-insensitive (HIBP returns uppercase; we
 *      uppercase locally so the line compare is straight equality).
 *   4. Hit/miss return values.
 *   5. Fail-open: network error, non-2xx, malformed body → false.
 *   6. Env-disable switch (HIBP_SCREENING_ENABLED=false) short-
 *      circuits before any network call.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'

import { isPasswordCompromised } from '../hibp.js'

function sha1(s: string): string {
  return createHash('sha1').update(s, 'utf8').digest('hex').toUpperCase()
}

const originalFetch = globalThis.fetch
const originalEnv = process.env.HIBP_SCREENING_ENABLED

beforeEach(() => {
  delete process.env.HIBP_SCREENING_ENABLED
})

afterEach(() => {
  globalThis.fetch = originalFetch
  if (originalEnv === undefined) delete process.env.HIBP_SCREENING_ENABLED
  else process.env.HIBP_SCREENING_ENABLED = originalEnv
  vi.restoreAllMocks()
})

describe('isPasswordCompromised — happy paths', () => {
  it('sends ONLY the first 5 hex chars of SHA-1 (k-anonymity contract)', async () => {
    const password = 'totally-different-12345'
    const fullHash = sha1(password)
    const expectedPrefix = fullHash.slice(0, 5)

    let capturedUrl: string | undefined
    let capturedHeaders: Record<string, string> | undefined
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      capturedUrl = url.toString()
      capturedHeaders = init?.headers as Record<string, string> | undefined
      return new Response('', { status: 200 })
    }) as typeof fetch

    await isPasswordCompromised(password)

    expect(capturedUrl).toBe(`https://api.pwnedpasswords.com/range/${expectedPrefix}`)
    // The remaining 35 chars MUST NOT appear anywhere in the
    // outbound request — this is the whole point of k-anonymity.
    const fullHashSuffix = fullHash.slice(5)
    expect(capturedUrl).not.toContain(fullHashSuffix)
    // Add-Padding header included for traffic-analysis defense.
    expect(capturedHeaders).toMatchObject({ 'Add-Padding': 'true' })
  })

  it('returns true when the hash suffix appears in the response with a non-zero count', async () => {
    const password = 'password123'
    const fullHash = sha1(password)
    const suffix = fullHash.slice(5)

    globalThis.fetch = vi.fn(async () =>
      new Response(
        // A few unrelated rows + our target suffix with a real count.
        `ABCDE1234567890ABCDE1234567890ABCDE:42\r\n${suffix}:9999999\r\nFEDCB0987654321FEDCB0987654321FEDC:1\r\n`,
        { status: 200 },
      ),
    ) as typeof fetch

    expect(await isPasswordCompromised(password)).toBe(true)
  })

  it('returns false when the hash is absent from the response (good password)', async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(
        `ABCDE1234567890ABCDE1234567890ABCDE:42\r\nFEDCB0987654321FEDCB0987654321FEDC:1\r\n`,
        { status: 200 },
      ),
    ) as typeof fetch

    expect(await isPasswordCompromised('a-fresh-passphrase-nobody-has-used')).toBe(false)
  })

  it('treats padding rows (count = 0) as non-matches even if the suffix happens to collide', async () => {
    // HIBP's `Add-Padding: true` adds synthetic rows with count=0.
    // Our matcher must ignore those even if the suffix matches (it
    // won't in practice, but the contract is "count > 0 = real hit").
    const password = 'edge-case-pw'
    const fullHash = sha1(password)
    const suffix = fullHash.slice(5)

    globalThis.fetch = vi.fn(async () =>
      new Response(`${suffix}:0\r\n`, { status: 200 }),
    ) as typeof fetch

    expect(await isPasswordCompromised(password)).toBe(false)
  })
})

describe('isPasswordCompromised — fail-open paths', () => {
  it('returns false when fetch throws (network unreachable)', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error('ENETUNREACH')
    }) as typeof fetch
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await isPasswordCompromised('whatever')).toBe(false)
    expect(warn).toHaveBeenCalled()
  })

  it('returns false on non-2xx response (e.g. 500 from HIBP)', async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response('upstream broke', { status: 500 }),
    ) as typeof fetch
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await isPasswordCompromised('whatever')).toBe(false)
    expect(warn).toHaveBeenCalled()
  })

  it('returns false when the response body is malformed (no colon-separated lines)', async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response('garbage-not-the-expected-format', { status: 200 }),
    ) as typeof fetch
    expect(await isPasswordCompromised('whatever')).toBe(false)
  })

  it('warns when a 200 OK response contains no parseable SUFFIX:COUNT lines (HIBP schema drift)', async () => {
    // The fail-open path is correct but silent failure leaves ops
    // no signal that HIBP returned an unexpected shape. The
    // docstring once claimed we warned here when we did not; now
    // we actually do.
    globalThis.fetch = vi.fn(async () =>
      new Response('<html><body>Service Unavailable</body></html>', { status: 200 }),
    ) as typeof fetch
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await isPasswordCompromised('whatever')).toBe(false)
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/no parseable SUFFIX:COUNT lines/i),
    )
  })

  it('does NOT warn when a 200 OK response has parseable rows but no hit (the normal happy-path miss)', async () => {
    // Padding rows + non-matching real rows should be silent —
    // the warn is reserved for "HIBP returned us something we
    // can't parse," not for "your password isn't in the corpus."
    globalThis.fetch = vi.fn(async () =>
      new Response(`ABCDE1234567890ABCDE1234567890ABCDE:42\r\n`, { status: 200 }),
    ) as typeof fetch
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await isPasswordCompromised('a-fresh-pw')).toBe(false)
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('isPasswordCompromised — env disable switch', () => {
  it('short-circuits to false when HIBP_SCREENING_ENABLED=false (no network call)', async () => {
    process.env.HIBP_SCREENING_ENABLED = 'false'
    const fetchSpy = vi.fn(async () => new Response('', { status: 200 }))
    globalThis.fetch = fetchSpy as typeof fetch

    expect(await isPasswordCompromised('password')).toBe(false)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('treats any value other than the literal string "false" as enabled', async () => {
    // Defensive — guard against an operator setting the var to "0",
    // "no", or "FALSE" thinking it would disable. Anything other than
    // the exact lowercase string "false" leaves screening ON. The
    // secure default (screening on) survives typos.
    process.env.HIBP_SCREENING_ENABLED = '0'
    const fetchSpy = vi.fn(async () => new Response('', { status: 200 }))
    globalThis.fetch = fetchSpy as typeof fetch

    await isPasswordCompromised('password')
    expect(fetchSpy).toHaveBeenCalled()
  })
})
