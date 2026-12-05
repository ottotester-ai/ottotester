/**
 * apiFetch — superadmin-mode header attachment.
 *
 * Cross-cuts every internal API call: when the `superadminMode`
 * toggle is ON, requests carry `x-superadmin-mode: on`. The backend
 * `requireSuperadmin` middleware and the bypass logic in
 * `isSuperadminEscalation()` rely on this — a broken attachment here
 * would silently break every admin-tier action. Pin separately from
 * the toggle module tests because the wire layering matters as much
 * as the toggle behavior itself.
 *
 * Mocks `global.fetch` so we can assert the Headers object that
 * apiFetch hands down. Real network is never hit.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  clearSuperadminMode,
  setSuperadminMode,
} from '@/auth/superadminMode'
import { apiFetch } from '../api'

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }))
  vi.stubGlobal('fetch', fetchMock)
  sessionStorage.clear()
})

afterEach(() => {
  vi.unstubAllGlobals()
  sessionStorage.clear()
  clearSuperadminMode()
})

function lastFetchHeaders(): Headers {
  const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined
  return new Headers(init?.headers)
}

describe('apiFetch — superadmin-mode header', () => {
  it('omits the header when the toggle is OFF (default state)', async () => {
    await apiFetch('/api/anything')
    expect(lastFetchHeaders().has('x-superadmin-mode')).toBe(false)
  })

  it('attaches `x-superadmin-mode: on` when the toggle is ON', async () => {
    setSuperadminMode(true)
    await apiFetch('/api/admin/config')
    expect(lastFetchHeaders().get('x-superadmin-mode')).toBe('on')
  })

  it('preserves caller-supplied headers when attaching the toggle header', async () => {
    setSuperadminMode(true)
    await apiFetch('/api/anything', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Trace-Id': 'abc' },
      body: '{}',
    })
    const h = lastFetchHeaders()
    expect(h.get('x-superadmin-mode')).toBe('on')
    expect(h.get('content-type')).toBe('application/json')
    expect(h.get('x-trace-id')).toBe('abc')
  })

  it('does NOT overwrite a caller-supplied x-superadmin-mode header', async () => {
    // Tests/explicit-opt-out: if a caller sets the header itself
    // (e.g. setting `off` to suppress escalation for one specific
    // request), apiFetch must not stomp it back to `on`.
    setSuperadminMode(true)
    await apiFetch('/api/anything', {
      headers: { 'x-superadmin-mode': 'off' },
    })
    expect(lastFetchHeaders().get('x-superadmin-mode')).toBe('off')
  })

  it('always sends credentials: include (unchanged by toggle changes)', async () => {
    setSuperadminMode(true)
    await apiFetch('/api/anything')
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined
    expect(init?.credentials).toBe('include')
  })

  it('removes the header on the next call after the toggle flips OFF', async () => {
    setSuperadminMode(true)
    await apiFetch('/api/anything')
    expect(lastFetchHeaders().get('x-superadmin-mode')).toBe('on')
    fetchMock.mockClear()
    clearSuperadminMode()
    await apiFetch('/api/anything')
    expect(lastFetchHeaders().has('x-superadmin-mode')).toBe(false)
  })

  describe('when input is a Request instance', () => {
    it('preserves headers on the Request, plus attaches the toggle', async () => {
      // An earlier implementation built
      // Headers only from init.headers and dropped any headers
      // present on a Request input. That defeated the documented
      // opt-out path AND silently lost custom headers (auth, trace,
      // etc.) for any caller using the Request-instance shape.
      setSuperadminMode(true)
      const req = new Request('http://example/api/anything', {
        method: 'POST',
        headers: { 'X-Trace-Id': 'rq-headers-1', 'Content-Type': 'text/plain' },
      })
      await apiFetch(req)
      const h = lastFetchHeaders()
      expect(h.get('x-trace-id')).toBe('rq-headers-1')
      expect(h.get('content-type')).toBe('text/plain')
      expect(h.get('x-superadmin-mode')).toBe('on')
    })

    it('honors a caller opt-out (`x-superadmin-mode: off`) set on the Request itself', async () => {
      // The original implementation would have stomped this back to
      // `on` because it only checked init.headers. The fix preserves
      // Request-instance headers, so the opt-out wins.
      setSuperadminMode(true)
      const req = new Request('http://example/api/anything', {
        headers: { 'x-superadmin-mode': 'off' },
      })
      await apiFetch(req)
      expect(lastFetchHeaders().get('x-superadmin-mode')).toBe('off')
    })

    it('init.headers override Request headers when both supply the same key', async () => {
      // Standard fetch() precedence: init headers replace any
      // matching headers on the Request input. Pin so a future
      // change doesn't accidentally flip the order.
      setSuperadminMode(false)
      const req = new Request('http://example/api/anything', {
        headers: { 'X-Trace-Id': 'from-request' },
      })
      await apiFetch(req, { headers: { 'X-Trace-Id': 'from-init' } })
      expect(lastFetchHeaders().get('x-trace-id')).toBe('from-init')
    })
  })
})
