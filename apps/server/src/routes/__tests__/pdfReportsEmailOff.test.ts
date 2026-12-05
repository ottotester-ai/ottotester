/**
 * The three Email PDF routes refuse when this installation cannot send
 * email, before any PDF is built. Without the refusal the PDF is
 * rendered, dropped at the bottom of `sendEmail`, and the user is told
 * it was sent.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import express, { type Request, type Response, type NextFunction } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const { canSend, renderVariant, renderRun, renderDetailed, findUsersByIds } =
  vi.hoisted(() => ({
    canSend: vi.fn<() => boolean>(),
    renderVariant: vi.fn(),
    renderRun: vi.fn(),
    renderDetailed: vi.fn(),
    findUsersByIds: vi.fn(),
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
vi.mock('@server/infrastructure/email/transport.js', () => ({
  canSend,
  sendEmail: vi.fn(),
}))
vi.mock('@server/infrastructure/auth/userRepository.js', () => ({
  findUsersByIds,
}))
vi.mock('@server/application/pdfReports/asEmailAttachment.js', () => ({
  renderVariantQualityAttachment: renderVariant,
  renderRunDetailReportAttachment: renderRun,
  renderDetailedTestResultsAttachment: renderDetailed,
}))

import pdfReportsRouter from '@server/routes/pdfReports.js'

let url = ''
let close: () => Promise<void> = async () => {}

beforeEach(async () => {
  vi.clearAllMocks()
  canSend.mockReturnValue(false)
  findUsersByIds.mockResolvedValue(
    new Map([['u-1', { id: 'u-1', email: 'alice@example.test' }]]),
  )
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

describe('Email PDF routes with email off', () => {
  it.each([
    '/api/reports/variant/v-1/pdf/email',
    '/api/reports/run/r-1/pdf/email',
    '/api/reports/run/r-1/detailed/pdf/email',
  ])('%s refuses with 409 and builds no PDF', async (path) => {
    const res = await fetch(`${url}${path}`, { method: 'POST' })

    expect(res.status).toBe(409)
    expect((await res.json()).code).toBe('EMAIL_OFF')
    expect(findUsersByIds).not.toHaveBeenCalled()
    expect(renderVariant).not.toHaveBeenCalled()
    expect(renderRun).not.toHaveBeenCalled()
    expect(renderDetailed).not.toHaveBeenCalled()
  })

  it('goes on to build the PDF when email is on', async () => {
    canSend.mockReturnValue(true)
    renderRun.mockRejectedValue(new Error('stop here'))

    const res = await fetch(`${url}/api/reports/run/r-1/pdf/email`, {
      method: 'POST',
    })

    expect(res.status).not.toBe(409)
    expect(renderRun).toHaveBeenCalledTimes(1)
  })
})
