/**
 * POST /api/runtime/runs/:runId/scan, the virus check for a file a test
 * downloaded.
 *
 * Spins up a real express server with the real `requireRunToken` gate
 * (mocking only the run-token lookup and the workspace's org) and the
 * real scanner factory, set to `MockScanner`, which reports the EICAR
 * test file as infected. The unavailable case swaps in a scanner that
 * reports an outage. This file asserts the HTTP contract the download
 * helper reads.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const hoisted = vi.hoisted(() => ({
  findRunForSubprocessAuth: vi.fn<(...a: unknown[]) => unknown>(),
  getOrgIdForWorkspace: vi.fn<(...a: unknown[]) => unknown>(),
  /** When set, stands in for the scanner factory; otherwise the real
   * factory runs. Every call is counted either way. */
  scanner: undefined as undefined | (() => unknown),
  factoryCalls: 0,
}))

vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  findRunForSubprocessAuth: hoisted.findRunForSubprocessAuth,
}))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  getOrgIdForWorkspace: hoisted.getOrgIdForWorkspace,
}))

vi.mock('@server/infrastructure/virusScanning/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/infrastructure/virusScanning/index.js')>()
  return {
    ...actual,
    getVirusScanner: (args: { orgId: string }) => {
      hoisted.factoryCalls += 1
      return hoisted.scanner ? hoisted.scanner() : actual.getVirusScanner(args)
    },
  }
})

const { scanRuntimeRouter, isScanRequestPath } = await import('@server/routes/runtime/scan.js')
const virusScanning = await import('@server/infrastructure/virusScanning/index.js')

const TOKEN = 'a'.repeat(64)
const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*'

/** A server with the route behind a JSON parser, as the real one has.
 * 'production' skips the parser for this route the way the server's
 * entry does; 'json-first' runs it anyway, as a parser added ahead of the
 * route by mistake would. */
async function withServer<T>(fn: (port: number) => Promise<T>, parsers: 'production' | 'json-first' = 'production'): Promise<T> {
  const app = express()
  const jsonParser = express.json({ limit: '10mb' })
  app.use((req, res, next) => (parsers === 'production' && isScanRequestPath(req.path) ? next() : jsonParser(req, res, next)))
  app.use('/api/runtime/runs', scanRuntimeRouter)
  const server = createServer(app)
  await new Promise<void>((r) => server.listen(0, r))
  const port = (server.address() as AddressInfo).port
  try {
    return await fn(port)
  } finally {
    await new Promise<void>((r) => server.close(() => r()))
  }
}

async function scan(port: number, body: Uint8Array<ArrayBuffer> | string, authorization = `Bearer ${TOKEN}`, contentType = 'application/octet-stream') {
  const res = await fetch(`http://localhost:${port}/api/runtime/runs/run-1/scan`, {
    method: 'POST',
    headers: { 'Content-Type': contentType, ...(authorization ? { Authorization: authorization } : {}) },
    body,
  })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

beforeEach(() => {
  vi.stubEnv('VIRUS_SCANNER', 'mock')
  vi.stubEnv('MAX_DOWNLOAD_CHECK_MB', '')
  virusScanning.resetVirusScannerForTests()
  hoisted.scanner = undefined
  hoisted.factoryCalls = 0
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  hoisted.findRunForSubprocessAuth.mockResolvedValue({ workspaceId: 'ws-1', subprocessToken: TOKEN })
  hoisted.getOrgIdForWorkspace.mockResolvedValue('org-1')
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  virusScanning.resetVirusScannerForTests()
  hoisted.findRunForSubprocessAuth.mockReset()
  hoisted.getOrgIdForWorkspace.mockReset()
})

describe('POST /api/runtime/runs/:runId/scan', () => {
  it('answers clean for a clean file, checked for the run\'s org', async () => {
    const out = await withServer(port => scan(port, 'a,b\n1,2\n'))
    expect(out).toEqual({ status: 200, body: { verdict: 'clean' } })
    expect(hoisted.findRunForSubprocessAuth).toHaveBeenCalledWith('run-1')
    expect(hoisted.getOrgIdForWorkspace).toHaveBeenCalledWith('ws-1')
  })

  it('answers infected with the names of what it found', async () => {
    const out = await withServer(port => scan(port, `prefix ${EICAR} suffix`))
    expect(out).toEqual({ status: 200, body: { verdict: 'infected', signatures: ['Eicar-Test-Signature'] } })
  })

  it('answers 503 when the scanner is unavailable, never clean', async () => {
    hoisted.scanner = () => ({
      provider: 'test',
      scan: async () => ({ kind: 'scannerUnavailable', reason: 'connection refused' }),
      healthCheck: async () => ({ reachable: false, provider: 'test' }),
    })
    const out = await withServer(port => scan(port, 'anything'))
    expect(out.status).toBe(503)
    expect(out.body).toEqual({ error: 'scanner-unavailable', message: 'The virus scanner is not available: connection refused' })
  })

  it('answers 413 for a file over MAX_DOWNLOAD_CHECK_MB, without scanning it', async () => {
    vi.stubEnv('MAX_DOWNLOAD_CHECK_MB', '1')
    const out = await withServer(port => scan(port, new Uint8Array(1024 * 1024 + 1)))
    expect(out.status).toBe(413)
    expect(out.body).toEqual({
      error: 'too-large',
      message: 'The file is larger than 1 MB, the most the virus check takes (MAX_DOWNLOAD_CHECK_MB).',
    })
    expect(hoisted.factoryCalls).toBe(0)
    // Exactly at the limit is checked.
    const atLimit = await withServer(port => scan(port, new Uint8Array(1024 * 1024)))
    expect(atLimit).toEqual({ status: 200, body: { verdict: 'clean' } })
  })

  it('refuses a call without the run\'s own token, and scans nothing', async () => {
    const missing = await withServer(port => scan(port, EICAR, ''))
    expect(missing.status).toBe(401)
    hoisted.findRunForSubprocessAuth.mockResolvedValue({ workspaceId: 'ws-1', subprocessToken: 'b'.repeat(64) })
    const wrong = await withServer(port => scan(port, EICAR))
    expect(wrong.status).toBe(401)
    expect(hoisted.factoryCalls).toBe(0)
  })

  it('answers 404 when the run\'s workspace has no organization', async () => {
    hoisted.getOrgIdForWorkspace.mockResolvedValue(null)
    const out = await withServer(port => scan(port, 'a'))
    expect(out.status).toBe(404)
    expect(out.body.error).toBe('org-not-found')
  })

  it('answers clean for an empty file, which holds nothing to check', async () => {
    const out = await withServer(port => scan(port, new Uint8Array(0)))
    expect(out).toEqual({ status: 200, body: { verdict: 'clean' } })
  })

  it('answers 500 in the same shape when the scanner throws', async () => {
    hoisted.scanner = () => { throw new Error('Unknown VIRUS_SCANNER value "x"') }
    const out = await withServer(port => scan(port, 'a'))
    expect(out).toEqual({ status: 500, body: { error: 'internal', message: 'Unknown VIRUS_SCANNER value "x"' } })
  })

  describe('a body that is not raw bytes is never called clean', () => {
    const json = JSON.stringify({ file: EICAR })
    const refused = { status: 415, body: { error: 'not-raw-bytes', message: 'Send the file as raw bytes, with Content-Type application/octet-stream.' } }

    it('refuses a JSON body with the server\'s own parsers in front', async () => {
      expect(await withServer(port => scan(port, json, undefined, 'application/json'))).toEqual(refused)
      expect(hoisted.factoryCalls).toBe(0)
    })

    it('refuses it too when a JSON parser has already read the body', async () => {
      expect(await withServer(port => scan(port, json, undefined, 'application/json'), 'json-first')).toEqual(refused)
      expect(hoisted.factoryCalls).toBe(0)
    })

    it('refuses a body sent as text or a form', async () => {
      expect(await withServer(port => scan(port, EICAR, undefined, 'text/plain'))).toEqual(refused)
      expect(await withServer(port => scan(port, 'a=1', undefined, 'application/x-www-form-urlencoded'))).toEqual(refused)
    })

    it('still checks a file of raw bytes behind a JSON parser', async () => {
      expect(await withServer(port => scan(port, EICAR), 'json-first')).toEqual({ status: 200, body: { verdict: 'infected', signatures: ['Eicar-Test-Signature'] } })
    })
  })
})

describe('isScanRequestPath', () => {
  it('matches the scan route for any run, and nothing else', () => {
    expect(isScanRequestPath('/api/runtime/runs/run-1/scan')).toBe(true)
    expect(isScanRequestPath('/api/runtime/runs/run-1/scan/')).toBe(true)
    expect(isScanRequestPath('/api/runtime/runs/run-1/data')).toBe(false)
    expect(isScanRequestPath('/api/runtime/runs/run-1/scan/more')).toBe(false)
    expect(isScanRequestPath('/api/workspaces/w/scan')).toBe(false)
  })
})
