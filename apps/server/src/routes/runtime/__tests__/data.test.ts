/**
 * GET /api/runtime/runs/:runId/data integration.
 *
 * Spins up a real express server with the real `requireRunToken` gate
 * (mocking only the run-token lookup) and mocks the resolver so this
 * file asserts the HTTP CONTRACT: status mapping, the flat-values body,
 * the structured (never-bare-404) error bodies, the no-test-data shape,
 * the rowIndex query forwarding, and the token gate. The resolution
 * chain itself is covered in `runtimeDataResolver.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const hoisted = vi.hoisted(() => ({
  findRunForSubprocessAuth: vi.fn<(...a: unknown[]) => unknown>(),
  resolveRuntimeData: vi.fn<(...a: unknown[]) => unknown>(),
}))

vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  findRunForSubprocessAuth: hoisted.findRunForSubprocessAuth,
}))
vi.mock('@server/application/runs/runtimeDataResolver.js', () => ({
  resolveRuntimeData: hoisted.resolveRuntimeData,
}))

const { dataRuntimeRouter } = await import('@server/routes/runtime/data.js')

const VALID_HEX = 'a'.repeat(64)
const OTHER_HEX = 'b'.repeat(64)

async function withServer<T>(fn: (port: number) => Promise<T>): Promise<T> {
  const app = express()
  app.use(express.json())
  app.use('/api/runtime/runs', dataRuntimeRouter)
  const server = createServer(app)
  await new Promise<void>((r) => server.listen(0, r))
  const port = (server.address() as AddressInfo).port
  try {
    return await fn(port)
  } finally {
    await new Promise<void>((r) => server.close(() => r()))
  }
}

async function getData(
  port: number,
  opts: { runId: string; query?: string; authorization?: string },
): Promise<{ status: number; body: unknown }> {
  const url = `http://localhost:${port}/api/runtime/runs/${opts.runId}/data${opts.query ?? ''}`
  const res = await fetch(url, {
    method: 'GET',
    headers: { ...(opts.authorization ? { Authorization: opts.authorization } : {}) },
  })
  let body: unknown = null
  try {
    body = await res.json()
  } catch {
    /* not JSON */
  }
  return { status: res.status, body }
}

function authOk() {
  hoisted.findRunForSubprocessAuth.mockResolvedValueOnce({ workspaceId: 'ws-1', subprocessToken: VALID_HEX })
}

beforeEach(() => {
  hoisted.findRunForSubprocessAuth.mockReset()
  hoisted.resolveRuntimeData.mockReset()
})
afterEach(() => {
  hoisted.findRunForSubprocessAuth.mockReset()
  hoisted.resolveRuntimeData.mockReset()
})

describe('GET /api/runtime/runs/:runId/data', () => {
  it('200s with the flat values map on the happy path', async () => {
    authOk()
    hoisted.resolveRuntimeData.mockResolvedValueOnce({ kind: 'ok', values: { organizationName: 'Acme' } })
    await withServer(async (port) => {
      const r = await getData(port, {
        runId: 'run-1',
        query: '?testCaseId=tc-1',
        authorization: 'Bearer ' + VALID_HEX,
      })
      expect(r.status).toBe(200)
      expect(r.body).toEqual({ values: { organizationName: 'Acme' } })
    })
    expect(hoisted.resolveRuntimeData).toHaveBeenCalledWith('run-1', 'tc-1', { rowIndex: undefined })
  })

  it('forwards rowIndex to the resolver', async () => {
    authOk()
    hoisted.resolveRuntimeData.mockResolvedValueOnce({ kind: 'ok', values: { a: '1' } })
    await withServer(async (port) => {
      const r = await getData(port, {
        runId: 'run-1',
        query: '?testCaseId=tc-1&rowIndex=2',
        authorization: 'Bearer ' + VALID_HEX,
      })
      expect(r.status).toBe(200)
    })
    expect(hoisted.resolveRuntimeData).toHaveBeenCalledWith('run-1', 'tc-1', { rowIndex: 2 })
  })

  it('200s with { noTestData } for a fixture / no-data test', async () => {
    authOk()
    hoisted.resolveRuntimeData.mockResolvedValueOnce({ kind: 'no-test-data' })
    await withServer(async (port) => {
      const r = await getData(port, {
        runId: 'run-1',
        query: '?testCaseId=tc-1',
        authorization: 'Bearer ' + VALID_HEX,
      })
      expect(r.status).toBe(200)
      expect(r.body).toEqual({ noTestData: true, values: {} })
    })
  })

  it('422s with a structured (not bare) error for no-binding', async () => {
    authOk()
    hoisted.resolveRuntimeData.mockResolvedValueOnce({
      kind: 'error',
      code: 'no-binding',
      message: 'No Test Data is set up for "Submit application" yet.',
    })
    await withServer(async (port) => {
      const r = await getData(port, {
        runId: 'run-1',
        query: '?testCaseId=tc-1',
        authorization: 'Bearer ' + VALID_HEX,
      })
      expect(r.status).toBe(422)
      expect((r.body as { error?: string }).error).toBe('no-binding')
      expect((r.body as { message?: string }).message).toContain('Submit application')
    })
  })

  it('404s (structured) for test-not-found and 409s for no-rows-left', async () => {
    authOk()
    hoisted.resolveRuntimeData.mockResolvedValueOnce({ kind: 'error', code: 'test-not-found', message: 'x' })
    await withServer(async (port) => {
      const r = await getData(port, { runId: 'run-1', query: '?testCaseId=tc-1', authorization: 'Bearer ' + VALID_HEX })
      expect(r.status).toBe(404)
      expect((r.body as { error?: string }).error).toBe('test-not-found')
    })
    authOk()
    hoisted.resolveRuntimeData.mockResolvedValueOnce({ kind: 'error', code: 'no-rows-left', message: 'x' })
    await withServer(async (port) => {
      const r = await getData(port, { runId: 'run-1', query: '?testCaseId=tc-1', authorization: 'Bearer ' + VALID_HEX })
      expect(r.status).toBe(409)
    })
  })

  it('400s when testCaseId is missing (resolver not called)', async () => {
    authOk()
    await withServer(async (port) => {
      const r = await getData(port, { runId: 'run-1', authorization: 'Bearer ' + VALID_HEX })
      expect(r.status).toBe(400)
      expect((r.body as { error?: string }).error).toBe('testCaseId-required')
    })
    expect(hoisted.resolveRuntimeData).not.toHaveBeenCalled()
  })

  it('400s on a malformed rowIndex (resolver not called)', async () => {
    authOk()
    await withServer(async (port) => {
      const r = await getData(port, {
        runId: 'run-1',
        query: '?testCaseId=tc-1&rowIndex=abc',
        authorization: 'Bearer ' + VALID_HEX,
      })
      expect(r.status).toBe(400)
      expect((r.body as { error?: string }).error).toBe('rowIndex-invalid')
    })
    expect(hoisted.resolveRuntimeData).not.toHaveBeenCalled()
  })

  it('forwards a heal check pass name to the resolver', async () => {
    authOk()
    hoisted.resolveRuntimeData.mockResolvedValueOnce({ kind: 'ok', values: { a: '1' } })
    await withServer(async (port) => {
      const r = await getData(port, {
        runId: 'run-1',
        query: '?testCaseId=tc-1&pass=heal-1',
        authorization: 'Bearer ' + VALID_HEX,
      })
      expect(r.status).toBe(200)
    })
    expect(hoisted.resolveRuntimeData).toHaveBeenCalledWith('run-1', 'tc-1', { rowIndex: undefined, pass: 'heal-1' })
  })

  it('sends no pass name to the resolver when the request has none', async () => {
    authOk()
    hoisted.resolveRuntimeData.mockResolvedValueOnce({ kind: 'ok', values: { a: '1' } })
    await withServer(async (port) => {
      await getData(port, { runId: 'run-1', query: '?testCaseId=tc-1', authorization: 'Bearer ' + VALID_HEX })
    })
    const opts = hoisted.resolveRuntimeData.mock.calls[0]![2] as Record<string, unknown>
    expect('pass' in opts).toBe(false)
  })

  it.each([
    ['empty', '&pass='],
    ['given twice', '&pass=heal-1&pass=heal-2'],
    ['longer than 32 characters', '&pass=' + 'a'.repeat(33)],
    ['with a character other than a letter, digit or hyphen', '&pass=heal_1%3Cscript%3E'],
  ])('400s on a pass name that is %s, without repeating it (resolver not called)', async (_label, pass) => {
    authOk()
    await withServer(async (port) => {
      const r = await getData(port, {
        runId: 'run-1',
        query: '?testCaseId=tc-1' + pass,
        authorization: 'Bearer ' + VALID_HEX,
      })
      expect(r.status).toBe(400)
      expect(r.body).toEqual({ error: 'pass-invalid', message: 'pass must be 1 to 32 letters, digits or hyphens.' })
    })
    expect(hoisted.resolveRuntimeData).not.toHaveBeenCalled()
  })

  it('passes an own copy to the resolver, and none when the request has none', async () => {
    authOk()
    authOk()
    hoisted.resolveRuntimeData.mockResolvedValue({ kind: 'ok', values: { a: '1' } })
    const copy = '7d4c2a10-0b6e-4f3a-8c21-5e9f1d3b7a64'
    await withServer(async (port) => {
      await getData(port, { runId: 'run-1', query: `?testCaseId=tc-1&copy=${copy}`, authorization: 'Bearer ' + VALID_HEX })
      await getData(port, { runId: 'run-1', query: '?testCaseId=tc-1', authorization: 'Bearer ' + VALID_HEX })
    })
    expect(hoisted.resolveRuntimeData.mock.calls[0]![2]).toMatchObject({ copy })
    expect('copy' in (hoisted.resolveRuntimeData.mock.calls[1]![2] as Record<string, unknown>)).toBe(false)
  })

  it.each([
    ['given twice', '&copy=a&copy=b'],
    ['longer than 64 characters', '&copy=' + 'a'.repeat(65)],
    ['with a character other than a letter, digit or hyphen', '&copy=..%2Fx'],
  ])('400s on a copy that is %s, without repeating it (resolver not called)', async (_label, copy) => {
    authOk()
    await withServer(async (port) => {
      const r = await getData(port, { runId: 'run-1', query: '?testCaseId=tc-1' + copy, authorization: 'Bearer ' + VALID_HEX })
      expect(r.status).toBe(400)
      expect(r.body).toEqual({ error: 'copy-invalid', message: 'copy must be 1 to 64 letters, digits or hyphens.' })
    })
    expect(hoisted.resolveRuntimeData).not.toHaveBeenCalled()
  })

  it('404s on a copy no test asks for', async () => {
    authOk()
    hoisted.resolveRuntimeData.mockResolvedValueOnce({ kind: 'error', code: 'copy-not-found', message: 'no such copy' })
    await withServer(async (port) => {
      const r = await getData(port, { runId: 'run-1', query: '?testCaseId=tc-1&copy=abc', authorization: 'Bearer ' + VALID_HEX })
      expect(r.status).toBe(404)
    })
  })

  it('401s on missing Authorization (resolver not called)', async () => {
    await withServer(async (port) => {
      const r = await getData(port, { runId: 'run-1', query: '?testCaseId=tc-1' })
      expect(r.status).toBe(401)
    })
    expect(hoisted.resolveRuntimeData).not.toHaveBeenCalled()
  })

  it('401s on a wrong token (resolver not called)', async () => {
    hoisted.findRunForSubprocessAuth.mockResolvedValueOnce({ workspaceId: 'ws-1', subprocessToken: VALID_HEX })
    await withServer(async (port) => {
      const r = await getData(port, {
        runId: 'run-1',
        query: '?testCaseId=tc-1',
        authorization: 'Bearer ' + OTHER_HEX,
      })
      expect(r.status).toBe(401)
    })
    expect(hoisted.resolveRuntimeData).not.toHaveBeenCalled()
  })

  it('500s with a short body when the resolver throws', async () => {
    authOk()
    hoisted.resolveRuntimeData.mockRejectedValueOnce(new Error('mongo down'))
    await withServer(async (port) => {
      const r = await getData(port, { runId: 'run-1', query: '?testCaseId=tc-1', authorization: 'Bearer ' + VALID_HEX })
      expect(r.status).toBe(500)
      expect((r.body as { message?: string }).message).toBe('mongo down')
    })
  })
})
