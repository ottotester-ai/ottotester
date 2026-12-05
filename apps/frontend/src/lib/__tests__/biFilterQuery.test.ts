/**
 * biFilterQuery — the BI dashboard filter serializer (regression test).
 *
 * `biFilterQuery` is module-private, so this exercises it the way the
 * app does: through a real `biAPI` method, with `global.fetch` stubbed
 * to capture the request URL. EVERY run-grained chart / KPI / report
 * endpoint serializes its filter through this one function, so a single
 * dropped param breaks all of them at once.
 *
 * This pins the bug fixed here: the Run type / Agent /
 * Model pickers shipped (URL state + backend parsing both correct) but
 * `biFilterQuery` never emitted the three new params, so the pickers
 * moved the URL while the data fetch silently ignored them — "none of
 * those attributes are filtering anything". The round-trip (filter →
 * request URL) is the seam the original tests didn't cover.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { biAPI, type BiFilter } from '../api'

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }))
  vi.stubGlobal('fetch', fetchMock)
  sessionStorage.clear()
})

afterEach(() => {
  vi.unstubAllGlobals()
  sessionStorage.clear()
})

function lastUrl(): string {
  return String(fetchMock.mock.calls.at(-1)?.[0] ?? '')
}

describe('biFilterQuery — run/agent/model params', () => {
  it('emits runType / agent / modelSpec on the request URL', async () => {
    const filter: BiFilter = {
      runType: 'discovery_resume',
      agent: 'generator',
      modelSpec: 'anthropic:claude-3-5-sonnet',
    }
    await biAPI.kpiSummary(filter)

    const url = new URL(lastUrl(), 'http://test.local')
    // `runType` is sent as the single ENCODED value — the server decodes
    // `discovery_resume` into `{ runType: 'discovery', isResume: true }`.
    expect(url.searchParams.get('runType')).toBe('discovery_resume')
    expect(url.searchParams.get('agent')).toBe('generator')
    expect(url.searchParams.get('modelSpec')).toBe('anthropic:claude-3-5-sonnet')
  })

  it('omits the three params when the filter does not set them', async () => {
    await biAPI.kpiSummary({ sinceDays: 30 })

    const url = new URL(lastUrl(), 'http://test.local')
    expect(url.searchParams.has('runType')).toBe(false)
    expect(url.searchParams.has('agent')).toBe(false)
    expect(url.searchParams.has('modelSpec')).toBe(false)
    // existing params still flow through (sanity that we didn't break serialization)
    expect(url.searchParams.get('sinceDays')).toBe('30')
  })

  it('applies the same params to a chart endpoint (one serializer, all endpoints)', async () => {
    await biAPI.costByAgent({ runType: 'replay', modelSpec: 'gpt-5.4-mini' })

    const url = new URL(lastUrl(), 'http://test.local')
    expect(url.pathname).toContain('/charts/cost-by-agent')
    expect(url.searchParams.get('runType')).toBe('replay')
    expect(url.searchParams.get('modelSpec')).toBe('gpt-5.4-mini')
    expect(url.searchParams.has('agent')).toBe(false)
  })
})
