/**
 * Every PDF a reader asks for prints its times in the zone their screens
 * use. The download and "Email me" buttons send it as `?tz=`; each of the
 * six routes hands it to the report it builds. A zone the runtime doesn't
 * know, or none at all, falls back to UTC, which is what every PDF
 * printed before the buttons sent one.
 *
 * The same routes also refuse the detailed report on a run that isn't a
 * Replay run, with a message the Save as PDF and Email buttons
 * show word for word.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import express, { type Request, type Response, type NextFunction } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const m = vi.hoisted(() => ({
  buildVariant: vi.fn(),
  buildRun: vi.fn(),
  buildDetailed: vi.fn(),
  renderVariant: vi.fn(),
  renderRun: vi.fn(),
  renderDetailed: vi.fn(),
  findRun: vi.fn(),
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
  buildVariantQualityReport: m.buildVariant,
}))
vi.mock('@server/application/pdfReports/runDetail.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/application/pdfReports/runDetail.js')>()),
  buildRunDetailReport: m.buildRun,
}))
vi.mock('@server/application/pdfReports/detailedTestResults.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/application/pdfReports/detailedTestResults.js')>()),
  buildDetailedTestResultsReport: m.buildDetailed,
}))
vi.mock('@server/application/pdfReports/asEmailAttachment.js', () => ({
  renderVariantQualityAttachment: m.renderVariant,
  renderRunDetailReportAttachment: m.renderRun,
  renderDetailedTestResultsAttachment: m.renderDetailed,
}))
vi.mock('@server/infrastructure/pdf/printSnapshots.js', () => ({
  createSnapshot: vi.fn(async () => 'snap-1'),
}))
vi.mock('@server/infrastructure/pdf/htmlToPdf.js', () => ({
  renderUrlToPdf: vi.fn(async () => Buffer.from('%PDF')),
}))
vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  findRunForArtifactsLookup: m.findRun,
}))
vi.mock('@server/infrastructure/runArtifacts/index.js', () => ({
  getRunArtifactStore: () => ({}),
}))
vi.mock('@server/infrastructure/email/transport.js', () => ({
  canSend: () => true,
  sendEmail: vi.fn(async () => undefined),
}))
vi.mock('@server/infrastructure/email/render.js', () => ({
  renderEmail: vi.fn(async () => ({ html: '<p></p>', text: '' })),
}))
vi.mock('@server/infrastructure/auth/userRepository.js', () => ({
  findUsersByIds: vi.fn(async () => new Map([['u-1', { id: 'u-1', email: 'alice@example.test' }]])),
}))

import pdfReportsRouter from '@server/routes/pdfReports.js'
import { WrongRunTypeError } from '@server/application/pdfReports/detailedTestResults.js'

const VIEW_MODEL = { context: { variantName: 'Staging', runType: 'replay' } }
const ATTACHMENT = {
  attachment: { filename: 'r.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF') },
  liveReportUrl: 'http://app.test/r',
}

let url = ''
let close: () => Promise<void> = async () => {}

beforeEach(async () => {
  vi.clearAllMocks()
  for (const build of [m.buildVariant, m.buildRun, m.buildDetailed]) build.mockResolvedValue(VIEW_MODEL)
  for (const render of [m.renderVariant, m.renderRun, m.renderDetailed]) render.mockResolvedValue(ATTACHMENT)
  m.findRun.mockResolvedValue({ workspaceId: 'w-1', applicationId: 'a-1', variantId: 'v-1' })
  const app = express()
  app.use('/api/reports', pdfReportsRouter)
  const server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, resolve))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  close = () => new Promise((resolve) => server.close(() => resolve()))
})

afterEach(async () => {
  await close()
})

const ROUTES = [
  { name: 'variant quality download', method: 'GET', path: '/api/reports/variant/v-1/pdf', called: () => m.buildVariant },
  { name: 'run summary download', method: 'GET', path: '/api/reports/run/r-1/pdf', called: () => m.buildRun },
  { name: 'detailed results download', method: 'GET', path: '/api/reports/run/r-1/detailed/pdf', called: () => m.buildDetailed },
  { name: 'variant quality "Email me"', method: 'POST', path: '/api/reports/variant/v-1/pdf/email', called: () => m.renderVariant },
  { name: 'run summary "Email me"', method: 'POST', path: '/api/reports/run/r-1/pdf/email', called: () => m.renderRun },
  { name: 'detailed results "Email me"', method: 'POST', path: '/api/reports/run/r-1/detailed/pdf/email', called: () => m.renderDetailed },
] as const

/** Query strings join with `?` or `&` after whatever the path already has. */
function withTz(path: string, tz: string | null): string {
  return tz === null ? path : `${path}?tz=${encodeURIComponent(tz)}`
}

describe('PDF routes print times in the requested zone', () => {
  it.each(ROUTES)('$name passes the reader\'s zone to the report', async ({ method, path, called }) => {
    const res = await fetch(`${url}${withTz(path, 'America/Los_Angeles')}`, { method })
    expect(res.status).toBe(200)
    expect(called()).toHaveBeenCalledWith(expect.objectContaining({ timeZone: 'America/Los_Angeles' }))
  })

  it.each([
    ['no zone', null],
    ['an unknown zone', 'Mars/Olympus_Mons'],
    ['an empty zone', ''],
  ])('falls back to UTC for %s', async (_label, tz) => {
    for (const { method, path, called } of ROUTES) {
      const res = await fetch(`${url}${withTz(path, tz)}`, { method })
      expect(res.status).toBe(200)
      expect(called()).toHaveBeenLastCalledWith(expect.objectContaining({ timeZone: 'UTC' }))
    }
  })
})

describe('the detailed report on a Generation run', () => {
  // The buttons cut the message to one line of 320px, so it is short
  // and names the kind the way the screens do. API callers keep reading
  // the refusal from `code` and `runType`.
  const REFUSAL = {
    message: 'Only Replay runs have a detailed report.',
    code: 'RUN_TYPE_UNSUPPORTED',
    runType: 'discovery',
  }

  it('Save as PDF refuses in the screens\' words, with the same code', async () => {
    m.buildDetailed.mockResolvedValue({ context: { variantName: 'Staging', runType: 'discovery' } })
    const res = await fetch(`${url}/api/reports/run/r-1/detailed/pdf`)
    expect(res.status).toBe(422)
    const body = await res.json()
    expect(body).toMatchObject(REFUSAL)
    expect(body.message).not.toMatch(/discovery/i)
  })

  it('Email refuses with the same message', async () => {
    m.renderDetailed.mockRejectedValue(new WrongRunTypeError('r-1', 'discovery'))
    const res = await fetch(`${url}/api/reports/run/r-1/detailed/pdf/email`, { method: 'POST' })
    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject(REFUSAL)
  })
})
