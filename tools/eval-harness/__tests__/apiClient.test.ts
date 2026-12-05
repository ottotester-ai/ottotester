/**
 * apiClient header-shape tests.
 *
 * The current contract: an `--api-token` of the PAT form
 * (`otto_pat_…`) maps to `Authorization: Bearer …`; a back-compat raw
 * cookie value (`name=value`) maps to `Cookie: …` plus a one-time
 * stderr warn. The classifier is exported as `_looksLikeCookieValueForTest`
 * so we can pin both branches without spinning up a real server.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

import {
  ApiClient,
  _looksLikeCookieValueForTest,
} from '../src/apiClient.js'

describe('looksLikeCookieValue', () => {
  it('treats name=value strings as cookie shape', () => {
    expect(_looksLikeCookieValueForTest('better-auth.session_token=abc.def')).toBe(true)
    expect(_looksLikeCookieValueForTest('foo=bar')).toBe(true)
  })

  it('treats opaque tokens as Bearer shape', () => {
    expect(_looksLikeCookieValueForTest('otto_pat_abcdefg1234567890')).toBe(false)
    expect(_looksLikeCookieValueForTest('plain-opaque-token')).toBe(false)
  })

  it('does not misclassify base64 padding as cookie shape', () => {
    // No '=' before whitespace, just trailing base64 padding — not a cookie.
    expect(_looksLikeCookieValueForTest('aGVsbG8gd29ybGQ=')).toBe(false)
  })
})

describe('ApiClient header routing', () => {
  let fetchSpy: ReturnType<typeof vi.fn>
  const baseUrl = 'http://localhost:3001'

  beforeEach(() => {
    fetchSpy = vi.fn(async () => ({
      ok: true,
      status: 200,
      async json() {
        return { runId: 'r-1', status: 'pending' }
      },
      async text() {
        return ''
      },
    })) as unknown as ReturnType<typeof vi.fn>
    // @ts-expect-error — stubbing the global for the test
    globalThis.fetch = fetchSpy
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('sends Authorization: Bearer when given a PAT-shape token', async () => {
    const client = new ApiClient({ baseUrl, apiToken: 'otto_pat_secrettoken1234' })
    await client.startRun({
      id: 'r-1',
      applicationId: 'a',
      variant: { id: 'v' },
    })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const init = fetchSpy.mock.calls[0][1] as RequestInit
    const headers = init.headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer otto_pat_secrettoken1234')
    expect(headers.Cookie).toBeUndefined()
  })

  it('sends Cookie header (and warns once) when given the legacy shape', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const client = new ApiClient({
      baseUrl,
      apiToken: 'better-auth.session_token=legacycookie',
    })
    await client.getRunStatus('r-1')
    await client.getRunStatus('r-1')
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    const init = fetchSpy.mock.calls[0][1] as RequestInit
    const headers = init.headers as Record<string, string>
    expect(headers.Cookie).toBe('better-auth.session_token=legacycookie')
    expect(headers.Authorization).toBeUndefined()
    // Warn fires exactly once per ApiClient instance, even though
    // we made two requests.
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toMatch(/deprecated/i)
  })
})
