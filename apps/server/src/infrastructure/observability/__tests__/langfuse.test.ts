/**
 * Langfuse's adapter: its exact addresses, Basic sign-in header, score
 * body and trace link. The shared checks every adapter passes are in
 * `tracingTools.contract.test.ts`; this file pins Langfuse's own shapes.
 *
 * `fetch` is stubbed per test.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'

import { langfuseTool, __resetLangfuseProjectIdsForTesting } from '../langfuse.js'
import type { ToolSettingValues } from '../provider.js'

afterEach(() => {
  vi.unstubAllGlobals()
  __resetLangfuseProjectIdsForTesting()
})

const VALUES: ToolSettingValues = {
  LANGFUSE_BASE_URL: 'http://langfuse-web:3000/',
  LANGFUSE_PUBLIC_KEY: 'pk-lf-abc',
  LANGFUSE_SECRET_KEY: 'sk-lf-xyz',
}
const BASIC = `Basic ${Buffer.from('pk-lf-abc:sk-lf-xyz').toString('base64')}`
const RUN = { runId: 'r-1', traceId: '0af7651916cd43dd8448eb211c80319c', rootSpanId: 'b7ad6b7169203331' }

describe('Langfuse destination', () => {
  it('sends to the traces path of its OpenTelemetry endpoint, with Basic auth from the two keys', () => {
    expect(langfuseTool.destination(VALUES)).toEqual({
      url: 'http://langfuse-web:3000/api/public/otel/v1/traces',
      headers: { Authorization: BASIC },
    })
  })

  it('needs the address and both keys', () => {
    expect(langfuseTool.settings.filter((s) => s.required).map((s) => s.name)).toEqual([
      'LANGFUSE_BASE_URL',
      'LANGFUSE_PUBLIC_KEY',
      'LANGFUSE_SECRET_KEY',
    ])
    expect(langfuseTool.settings.find((s) => s.name === 'LANGFUSE_SECRET_KEY')?.secret).toBe(true)
  })
})

describe('Langfuse scores', () => {
  it('posts each score to the scores API against the trace id', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ id: 's1' }))
    vi.stubGlobal('fetch', fetchMock)
    if (langfuseTool.recordScores === 'not supported') throw new Error('Langfuse takes scores')
    const outcome = await langfuseTool.recordScores(VALUES, RUN, [
      { runId: 'r-1', name: 'auditor.generator.a.tqi', value: 75, comment: 'Solid coverage' },
      { runId: 'r-1', name: 'auditor.generator.a.flakeResistance', value: 3 },
    ])
    expect(outcome).toEqual({ failed: 0 })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://langfuse-web:3000/api/public/scores')
    expect(init.method).toBe('POST')
    expect(init.headers.Authorization).toBe(BASIC)
    expect(JSON.parse(init.body)).toEqual({
      traceId: RUN.traceId,
      name: 'auditor.generator.a.tqi',
      value: 75,
      dataType: 'NUMERIC',
      comment: 'Solid coverage',
      metadata: { runId: 'r-1' },
    })
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).comment).toBeUndefined()
  })

  it('says a refused key is a refused key', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 401 })))
    if (langfuseTool.recordScores === 'not supported') throw new Error('Langfuse takes scores')
    const outcome = await langfuseTool.recordScores(VALUES, RUN, [{ runId: 'r-1', name: 'a', value: 1 }])
    expect(outcome).toEqual({ failed: 1, lastError: 'Langfuse refused the keys (status 401)' })
  })
})

describe('Langfuse trace link', () => {
  const traceUrl = langfuseTool.traceUrl
  if (traceUrl === 'none') throw new Error('Langfuse has trace pages')

  it('uses the keys\' project id, looked up once, on the base address', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ data: [{ id: 'cm-proj-1', name: 'ottotester' }] }))
    vi.stubGlobal('fetch', fetchMock)
    expect(await traceUrl(VALUES, RUN.traceId)).toBe(
      `http://langfuse-web:3000/project/cm-proj-1/traces/${RUN.traceId}`,
    )
    expect(fetchMock.mock.calls[0][0]).toBe('http://langfuse-web:3000/api/public/projects')
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe(BASIC)
    await traceUrl(VALUES, 'ffffffffffffffffffffffffffffffff')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('shares one lookup among the links a page builds at once', async () => {
    const fetchMock = vi.fn(async () => Response.json({ data: [{ id: 'cm-proj-1' }] }))
    vi.stubGlobal('fetch', fetchMock)
    const ids = Array.from({ length: 50 }, (_, i) => i.toString(16).padStart(32, '0'))
    const urls = await Promise.all(ids.map((id) => traceUrl(VALUES, id)))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(urls.every((u) => u?.includes('/project/cm-proj-1/traces/'))).toBe(true)
  })

  it('asks again after a failed lookup', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 503 }))
    vi.stubGlobal('fetch', fetchMock)
    expect(await traceUrl(VALUES, RUN.traceId)).toBeNull()
    expect(await traceUrl(VALUES, RUN.traceId)).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('uses the link address when it is set', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ data: [{ id: 'cm-proj-1' }] })))
    expect(await traceUrl({ ...VALUES, LANGFUSE_PUBLIC_URL: 'http://localhost:3300/' }, RUN.traceId)).toBe(
      `http://localhost:3300/project/cm-proj-1/traces/${RUN.traceId}`,
    )
  })

  it('has no link when Langfuse refuses the keys', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 401 })))
    expect(await traceUrl(VALUES, RUN.traceId)).toBeNull()
  })
})

describe('Langfuse connection test', () => {
  it('passes when the keys come back with their project', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ data: [{ id: 'cm-proj-1', name: 'ottotester' }] })))
    expect(await langfuseTool.testConnection(VALUES)).toEqual({ ok: true })
  })

  it('answers a refused key with the fixed result', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 401 })))
    expect(await langfuseTool.testConnection(VALUES)).toEqual({ ok: false, problem: 'refused' })
  })

  it('calls a 200 with no project, or a web page, something else', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ hello: 'world' })))
    expect(await langfuseTool.testConnection(VALUES)).toEqual({ ok: false, problem: 'not-this-tool' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html></html>', { status: 200 })))
    expect(await langfuseTool.testConnection(VALUES)).toEqual({ ok: false, problem: 'not-this-tool' })
  })

  it('tells a slow Langfuse from one it cannot reach', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(Object.assign(new Error('slow'), { name: 'TimeoutError' })))
    expect(await langfuseTool.testConnection(VALUES)).toEqual({ ok: false, problem: 'timeout' })
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')))
    expect(await langfuseTool.testConnection(VALUES)).toEqual({ ok: false, problem: 'unreachable' })
  })
})
