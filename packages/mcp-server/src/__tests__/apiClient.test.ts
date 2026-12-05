import { describe, it, expect, vi } from 'vitest'
import { createApiClient, FILE_TOO_LARGE, pathProblem, refusalMessage } from '../apiClient.js'

describe('pathProblem', () => {
  it.each(['/api/workspaces', '/api/v1/runs/r1', '/api/runs/r1/detail'])('allows %s', path => {
    expect(pathProblem(path)).toBeNull()
  })

  it.each([
    '/api/admin',
    '/api/admin/users',
    '/API/Admin/orgs',
    '/api/workspaces/../admin/users',
    '/api//admin/users',
    '/api/v1/../../api/admin/bi',
    '/api/%61dmin/users',
    '/api/%41DMIN',
    '/api/runs/..%2Fadmin%2Fusers/detail',
    '/api/workspaces/%2e%2e/admin/orgs',
  ])('refuses the admin path %s', path => {
    expect(pathProblem(path)).toMatch(/Global Admin/)
  })

  it.each([
    '/health',
    '/auth/sign-in',
    'https://elsewhere.example.com/api/workspaces',
    '/api/runs/%E0%A4%A/detail',
    '/api/runs/..%2F..%2Fadmin%2Fusers/detail',
  ])('refuses %s, which is not the API or does not decode', path => {
    expect(pathProblem(path)).not.toBeNull()
  })
})

describe('createApiClient', () => {
  it('sends the token and nothing else of the caller\'s', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ ok: 1 }), { status: 200 }))
    const api = createApiClient({ token: 'otto_pat_abc', baseUrl: 'http://127.0.0.1:3001', fetchImpl })
    await api.post('/api/v1/runs', { templateId: 't1' })
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [URL, RequestInit]
    expect(String(url)).toBe('http://127.0.0.1:3001/api/v1/runs')
    expect(init.headers).toEqual({
      authorization: 'Bearer otto_pat_abc',
      accept: 'application/json',
      'content-type': 'application/json',
    })
  })

  it('never makes a request for an admin path', async () => {
    const fetchImpl = vi.fn()
    const api = createApiClient({ token: 't', baseUrl: 'http://127.0.0.1:3001', fetchImpl })
    const result = await api.get('/api/admin/users')
    expect(result.ok).toBe(false)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('returns the API\'s own message when it refuses', async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ error: 'API token is not scoped to this workspace' }), { status: 403 }),
    )
    const api = createApiClient({ token: 't', baseUrl: 'http://127.0.0.1:3001', fetchImpl })
    expect(await api.get('/api/workspaces/w2/applications')).toEqual({
      ok: false,
      status: 403,
      message: 'API token is not scoped to this workspace',
    })
  })

  it('adds query values and leaves out the ones not given', async () => {
    const fetchImpl = vi.fn(async () => new Response('[]', { status: 200 }))
    const api = createApiClient({ token: 't', baseUrl: 'http://127.0.0.1:3001', fetchImpl })
    await api.get('/api/workspaces/w1/variants', { applicationId: 'a 1', archived: undefined })
    const [url] = fetchImpl.mock.calls[0] as unknown as [URL]
    expect(String(url)).toBe('http://127.0.0.1:3001/api/workspaces/w1/variants?applicationId=a+1')
  })

  it('reports a call that fails to connect as OttoTester not answering', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('fetch failed')
    })
    const api = createApiClient({ token: 't', baseUrl: 'http://127.0.0.1:3001', fetchImpl })
    const result = await api.get('/api/workspaces')
    expect(result).toMatchObject({ ok: false, status: 503 })
  })
})

describe('getFile', () => {
  const streamOf = (chunks: number[]) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const size of chunks) controller.enqueue(new Uint8Array(size))
        controller.close()
      },
    })

  it('returns the bytes and type of a file within the cap, with only its own headers', async () => {
    const fetchImpl = vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/png; charset=binary' } }))
    const api = createApiClient({ token: 't', baseUrl: 'http://127.0.0.1:3001', fetchImpl })
    const file = await api.getFile('/api/runs/r1/artifacts/a.png', 10)
    expect(file).toMatchObject({ ok: true, contentType: 'image/png' })
    expect(file.ok && [...file.bytes]).toEqual([1, 2, 3])
    const [, init] = fetchImpl.mock.calls[0] as unknown as [URL, RequestInit]
    expect(init.headers).toEqual({ authorization: 'Bearer t', accept: '*/*' })
  })

  it('stops reading a streamed file once it passes the cap', async () => {
    const fetchImpl = vi.fn(async () => new Response(streamOf([6, 6, 6]), { status: 200 }))
    const api = createApiClient({ token: 't', baseUrl: 'http://127.0.0.1:3001', fetchImpl })
    expect(await api.getFile('/api/runs/r1/artifacts/a.png', 10)).toMatchObject({ ok: false, status: FILE_TOO_LARGE })
  })

  it('refuses a file whose stated size is over the cap', async () => {
    const fetchImpl = vi.fn(async () => new Response(new Uint8Array(20), { status: 200, headers: { 'content-length': '20' } }))
    const api = createApiClient({ token: 't', baseUrl: 'http://127.0.0.1:3001', fetchImpl })
    expect(await api.getFile('/api/runs/r1/artifacts/a.png', 10)).toMatchObject({ ok: false, status: FILE_TOO_LARGE })
  })

  it('never makes a request for an admin path', async () => {
    const fetchImpl = vi.fn()
    const api = createApiClient({ token: 't', baseUrl: 'http://127.0.0.1:3001', fetchImpl })
    expect((await api.getFile('/api/runs/r1/../../admin/users', 10)).ok).toBe(false)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("returns the API's message and status when it refuses", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ error: 'Run files deleted' }), { status: 410 }))
    const api = createApiClient({ token: 't', baseUrl: 'http://127.0.0.1:3001', fetchImpl })
    expect(await api.getFile('/api/runs/r1/artifacts/a.png', 10)).toEqual({ ok: false, status: 410, message: 'Run files deleted' })
  })
})

describe('refusalMessage', () => {
  it('prefers a readable message over an error code', () => {
    expect(refusalMessage(400, { error: 'AGENT_PROMPT_REQUIRED', message: 'Add a prompt first.' })).toBe('Add a prompt first.')
  })

  it('uses the error text when it is a sentence', () => {
    expect(refusalMessage(400, { error: 'templateId is required', message: 'ignored detail' })).toBe('templateId is required')
  })

  it('says what a bare 401 means', () => {
    expect(refusalMessage(401, undefined)).toMatch(/expired or been revoked/)
  })
})
