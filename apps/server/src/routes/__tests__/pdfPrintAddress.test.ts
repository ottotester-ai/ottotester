/**
 * Download PDF and "Email me" open the same print page address, for all
 * three reports.
 *
 * They used to pick it two ways, and on a hosted dev server "Email me"
 * opened localhost while Download worked. Here both go through the real
 * resolver and the real email helpers: only the report data, snapshot
 * storage, the headless browser and mail delivery are stand-ins, so the
 * test sees the address the browser would really be sent to.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type NextFunction, type Request, type Response } from 'express'
import { createServer, request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'

const m = vi.hoisted(() => ({
  build: vi.fn(),
  renderUrlToPdf: vi.fn(),
  sendEmail: vi.fn(),
}))

vi.mock('@server/infrastructure/auth/middleware.js', () => {
  const pass = (_req: Request, _res: Response, next: NextFunction) => next()
  return {
    requireSession: (req: Request, _res: Response, next: NextFunction) => {
      req.user = { id: 'u-1', email: 'alice@example.test' } as Request['user']
      req.workspaceId = 'w-1'
      next()
    },
    requireWorkspaceMember: pass,
    requireWorkspacePermission: () => pass,
    resolveRunWorkspace: pass,
    resolveVariantWorkspace: pass,
  }
})
vi.mock('@server/application/pdfReports/variantQuality.js', () => ({
  buildVariantQualityReport: m.build,
}))
vi.mock('@server/application/pdfReports/runDetail.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/application/pdfReports/runDetail.js')>()),
  buildRunDetailReport: m.build,
}))
vi.mock('@server/application/pdfReports/detailedTestResults.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/application/pdfReports/detailedTestResults.js')>()),
  buildDetailedTestResultsReport: m.build,
}))
vi.mock('@server/infrastructure/pdf/printSnapshots.js', () => ({
  createSnapshot: vi.fn(async () => 'snap-1'),
}))
vi.mock('@server/infrastructure/pdf/htmlToPdf.js', () => ({
  renderUrlToPdf: m.renderUrlToPdf,
}))
vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  findRunForArtifactsLookup: vi.fn(async () => ({ workspaceId: 'w-1', applicationId: 'a-1', variantId: 'v-1' })),
}))
vi.mock('@server/infrastructure/runArtifacts/index.js', () => ({
  getRunArtifactStore: () => ({}),
}))
vi.mock('@server/infrastructure/email/transport.js', () => ({
  canSend: () => true,
  sendEmail: m.sendEmail,
}))
vi.mock('@server/infrastructure/email/render.js', () => ({
  renderEmail: vi.fn(async () => ({ html: '<p></p>', text: '' })),
}))
vi.mock('@server/infrastructure/auth/userRepository.js', () => ({
  findUsersByIds: vi.fn(async () => new Map([['u-1', { id: 'u-1', email: 'alice@example.test' }]])),
}))

import pdfReportsRouter from '@server/routes/pdfReports.js'
import { PRINT_ADDRESS_MISSING_MESSAGE } from '@server/infrastructure/pdf/printPageUrl.js'

const ROUTES = [
  { name: 'variant quality download', method: 'GET', path: '/api/reports/variant/v-1/pdf' },
  { name: 'run summary download', method: 'GET', path: '/api/reports/run/r-1/pdf' },
  { name: 'detailed results download', method: 'GET', path: '/api/reports/run/r-1/detailed/pdf' },
  { name: 'variant quality "Email me"', method: 'POST', path: '/api/reports/variant/v-1/pdf/email' },
  { name: 'run summary "Email me"', method: 'POST', path: '/api/reports/run/r-1/pdf/email' },
  { name: 'detailed results "Email me"', method: 'POST', path: '/api/reports/run/r-1/detailed/pdf/email' },
] as const

/** Request headers a caller could fake to steer the browser elsewhere. */
const SPOOFED = { host: 'attacker.example', 'x-forwarded-proto': 'gopher' }

let port = 0
let close: () => Promise<void> = async () => {}

beforeEach(async () => {
  vi.clearAllMocks()
  m.build.mockResolvedValue({ context: { variantName: 'Staging', runType: 'replay' } })
  m.renderUrlToPdf.mockResolvedValue(Buffer.from('%PDF'))
  m.sendEmail.mockResolvedValue(undefined)
  vi.stubEnv('CORS_ORIGINS', undefined)
  const app = express()
  app.use('/api/reports', pdfReportsRouter)
  const server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, resolve))
  port = (server.address() as AddressInfo).port
  close = () => new Promise((resolve) => server.close(() => resolve()))
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await close()
})

/** Calls a route with the spoofed headers. `fetch` won't send a `Host`
 * of our choosing, so this uses a plain HTTP request. */
function call(method: string, path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers: SPOOFED }, (res) => {
      let raw = ''
      res.on('data', (chunk) => { raw += chunk })
      res.on('end', () => {
        const json = res.headers['content-type']?.includes('json') ? JSON.parse(raw) : {}
        resolve({ status: res.statusCode ?? 0, body: json })
      })
    })
    req.on('error', reject)
    req.end()
  })
}

function given(print: string | undefined, nodeEnv: string) {
  vi.stubEnv('PDF_PRINT_BASE_URL', print)
  vi.stubEnv('NODE_ENV', nodeEnv)
  vi.stubEnv('FRONTEND_URL', 'https://dev.example.test')
}

describe('every PDF button opens the same print page address', () => {
  it.each([
    ['set', 'production', 'http://print.internal:8090', 'http://print.internal:8090'],
    ['set with trailing slashes', 'development', 'http://print.internal:8090//', 'http://print.internal:8090'],
    ['unset', 'development', undefined, 'https://dev.example.test'],
    ['empty', 'development', '', 'https://dev.example.test'],
    ['only spaces', 'development', '   ', 'https://dev.example.test'],
  ])('with PDF_PRINT_BASE_URL %s, in %s, ignoring spoofed request headers', async (_label, nodeEnv, print, base) => {
    given(print, nodeEnv)
    for (const { name, method, path } of ROUTES) {
      m.renderUrlToPdf.mockClear()
      const res = await call(method, path)
      expect(res.status, name).toBe(200)
      expect(m.renderUrlToPdf, name).toHaveBeenCalledWith({ url: `${base}/print/snapshot/snap-1` })
    }
  })

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['only spaces', '   '],
  ])('in production with PDF_PRINT_BASE_URL %s, every button refuses the same way and nothing is printed or sent', async (_label, print) => {
    given(print, 'production')
    for (const { name, method, path } of ROUTES) {
      const res = await call(method, path)
      expect(res.status, name).toBe(500)
      expect(res.body.message, name).toBe(PRINT_ADDRESS_MISSING_MESSAGE)
    }
    expect(m.renderUrlToPdf).not.toHaveBeenCalled()
    expect(m.sendEmail).not.toHaveBeenCalled()
  })
})
