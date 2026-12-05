/**
 * Phoenix's adapter: its exact addresses, sign-in header, score note
 * body and trace link. The shared checks every adapter passes are in
 * `tracingTools.contract.test.ts`; this file pins Phoenix's own shapes.
 *
 * `fetch` is stubbed per test.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { SEMRESATTRS_PROJECT_NAME } from '@arizeai/openinference-semantic-conventions'

import { phoenixTool, __resetPhoenixProjectIdsForTesting } from '../phoenix.js'
import type { ToolSettingValues } from '../provider.js'

afterEach(() => {
  vi.unstubAllGlobals()
  __resetPhoenixProjectIdsForTesting()
})

const BASE: ToolSettingValues = { PHOENIX_ENDPOINT: 'https://phoenix.test:6006/' }
const RUN = { runId: 'r-1', traceId: '0af7651916cd43dd8448eb211c80319c', rootSpanId: 'b7ad6b7169203331' }

describe('Phoenix destination', () => {
  it('sends to /v1/traces with no sign-in header when there is no key', () => {
    expect(phoenixTool.destination(BASE)).toEqual({ url: 'https://phoenix.test:6006/v1/traces', headers: {} })
  })

  it('signs in with a Bearer key when one is set', () => {
    expect(phoenixTool.destination({ ...BASE, PHOENIX_API_KEY: 'phx-key' }).headers).toEqual({
      Authorization: 'Bearer phx-key',
    })
  })

  it('files traces under the project name, or "default"', () => {
    expect(phoenixTool.resourceAttributes!(BASE)).toEqual({ [SEMRESATTRS_PROJECT_NAME]: 'default' })
    expect(phoenixTool.resourceAttributes!({ ...BASE, PHOENIX_PROJECT: 'ottotester' })).toEqual({
      [SEMRESATTRS_PROJECT_NAME]: 'ottotester',
    })
  })
})

describe('Phoenix scores', () => {
  it('posts each score as a note on the run\'s top span', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    if (phoenixTool.recordScores === 'not supported') throw new Error('Phoenix takes scores')
    const outcome = await phoenixTool.recordScores({ ...BASE, PHOENIX_API_KEY: 'phx-key' }, RUN, [
      { runId: 'r-1', name: 'auditor.generator.a.tqi', value: 75, comment: 'Solid coverage' },
    ])
    expect(outcome).toEqual({ failed: 0 })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://phoenix.test:6006/v1/span_annotations?sync=true')
    expect(init.method).toBe('POST')
    expect(init.headers.Authorization).toBe('Bearer phx-key')
    expect(JSON.parse(init.body)).toEqual({
      data: [{
        span_id: RUN.rootSpanId,
        name: 'auditor.generator.a.tqi',
        annotator_kind: 'LLM',
        result: { score: 75, explanation: 'Solid coverage' },
        identifier: 'r-1',
        metadata: { runId: 'r-1' },
      }],
    })
  })

  it('leaves the explanation out when there is no comment', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    if (phoenixTool.recordScores === 'not supported') throw new Error('Phoenix takes scores')
    await phoenixTool.recordScores(BASE, RUN, [{ runId: 'r-1', name: 'x', value: 1 }])
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).data[0].result).toEqual({ score: 1 })
  })

  it('counts failures and keeps the last one', async () => {
    // A fresh response per call: a body can be read only once.
    vi.stubGlobal('fetch', vi.fn(async () => new Response('forbidden', { status: 403 })))
    if (phoenixTool.recordScores === 'not supported') throw new Error('Phoenix takes scores')
    const outcome = await phoenixTool.recordScores(BASE, RUN, [
      { runId: 'r-1', name: 'a', value: 1 },
      { runId: 'r-1', name: 'b', value: 2 },
    ])
    expect(outcome).toEqual({ failed: 2, lastError: 'status 403: forbidden' })
  })
})

describe('Phoenix trace link', () => {
  const traceUrl = phoenixTool.traceUrl
  if (traceUrl === 'none') throw new Error('Phoenix has trace pages')
  const values: ToolSettingValues = { ...BASE, PHOENIX_PROJECT: 'ottotester', PHOENIX_PUBLIC_URL: 'http://localhost:6006/' }

  it('uses the project id, looked up once by name, on the link address', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ data: { id: 'UHJvamVjdDoy', name: 'ottotester' } }))
    vi.stubGlobal('fetch', fetchMock)
    expect(await traceUrl(values, RUN.traceId)).toBe(
      `http://localhost:6006/projects/UHJvamVjdDoy/traces/${RUN.traceId}`,
    )
    expect(fetchMock.mock.calls[0][0]).toBe('https://phoenix.test:6006/v1/projects/ottotester')
    await traceUrl(values, 'ffffffffffffffffffffffffffffffff')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('shares one lookup among the links a page builds at once', async () => {
    const fetchMock = vi.fn(async () => Response.json({ data: { id: 'UHJvamVjdDoy' } }))
    vi.stubGlobal('fetch', fetchMock)
    const ids = Array.from({ length: 50 }, (_, i) => i.toString(16).padStart(32, '0'))
    const urls = await Promise.all(ids.map((id) => traceUrl(values, id)))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(urls.every((u) => u?.includes('/projects/UHJvamVjdDoy/traces/'))).toBe(true)
  })

  it('has no link without a link address, and asks Phoenix nothing', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    expect(await traceUrl(BASE, RUN.traceId)).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('has no link when Phoenix has no such project yet, and asks again next time', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('not found', { status: 404 }))
    vi.stubGlobal('fetch', fetchMock)
    expect(await traceUrl(values, RUN.traceId)).toBeNull()
    expect(await traceUrl(values, RUN.traceId)).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})

describe('Phoenix connection test', () => {
  it('asks /v1/projects with the key and the extra headers', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ data: [] }))
    vi.stubGlobal('fetch', fetchMock)
    const result = await phoenixTool.testConnection({
      ...BASE,
      PHOENIX_API_KEY: 'phx-key',
      PHOENIX_HEADERS: '{"X-Team": "qa"}',
    })
    expect(result).toEqual({ ok: true })
    expect(fetchMock.mock.calls[0][0]).toBe('https://phoenix.test:6006/v1/projects?limit=1')
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer phx-key')
    expect(fetchMock.mock.calls[0][1].headers['X-Team']).toBe('qa')
  })

  it('calls a 200 that is not Phoenix\'s answer something else', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html>a web page</html>', { status: 200 })))
    expect(await phoenixTool.testConnection(BASE)).toEqual({ ok: false, problem: 'not-this-tool' })
    for (const body of [{ data: null }, { data: { id: 'x' } }, { items: [] }]) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(body)))
      expect(await phoenixTool.testConnection(BASE)).toEqual({ ok: false, problem: 'not-this-tool' })
    }
  })

  it('calls another status something else, and a refused key refused', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 502 })))
    expect(await phoenixTool.testConnection(BASE)).toEqual({ ok: false, problem: 'not-this-tool' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 403 })))
    expect(await phoenixTool.testConnection(BASE)).toEqual({ ok: false, problem: 'refused' })
  })

  it('tells a slow Phoenix from one it cannot reach', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(Object.assign(new Error('slow'), { name: 'TimeoutError' })))
    expect(await phoenixTool.testConnection(BASE)).toEqual({ ok: false, problem: 'timeout' })
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')))
    expect(await phoenixTool.testConnection(BASE)).toEqual({ ok: false, problem: 'unreachable' })
  })
})

describe('Phoenix headers', () => {
  it('sends the extra headers with traces, and the key always wins', () => {
    const dest = phoenixTool.destination({
      ...BASE,
      PHOENIX_API_KEY: 'phx-key',
      PHOENIX_HEADERS: '{"X-Team": "qa"}',
    })
    expect(dest.headers).toEqual({ 'X-Team': 'qa', Authorization: 'Bearer phx-key' })
  })

  it('leaves out headers that do not read', () => {
    expect(phoenixTool.destination({ ...BASE, PHOENIX_HEADERS: 'not json' }).headers).toEqual({})
  })
})
