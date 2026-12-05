/**
 * Route test for GET /test-scripts/:id?maskCredentials=true, the copy a
 * coding agent reads: the variant's saved sign-in secrets are masked in
 * the code, the fix history is left out, and without the flag the screens
 * still get the script as stored.
 */
import express, { type NextFunction, type Request, type Response as ExpressResponse } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireWorkspacePermission: () => (_req: Request, _res: ExpressResponse, next: NextFunction) => next(),
}))
vi.mock('@server/domain/testCases/index.js', () => ({ testCaseRepo: {} }))
const scripts = vi.hoisted(() => ({ findOneByIdInWorkspace: vi.fn() }))
vi.mock('@server/domain/testScripts/scriptRepository.js', () => scripts)
const credentials = vi.hoisted(() => ({ getCredentialSecretValues: vi.fn() }))
vi.mock('@server/domain/credentials/index.js', async () => ({
  // The real masking, so the route masks as it does in production.
  maskSecretValues: (await vi.importActual<typeof import('@server/domain/credentials/index.js')>('@server/domain/credentials/index.js')).maskSecretValues,
  ...credentials,
}))

const router = (await import('@server/routes/testScripts.js')).default
// The real model, so a script is a live document as the repository returns
// it, not a plain object. Built in memory; nothing is saved.
const { TestScript } = await import('@server/db/models/TestScript.js')

let server: ReturnType<typeof createServer>
let baseUrl: string

const SCRIPT = {
  _id: 's-1',
  variantId: 'v-1',
  testCaseId: 't-1',
  scriptCode: "await page.getByLabel('Password').fill('hunter2-saved')\nawait page.getByLabel('Code').fill('JBSWY3DPEHPK3PXP')",
  healingHistory: [{ previousCode: "fill('hunter2-saved')" }],
}

beforeEach(async () => {
  scripts.findOneByIdInWorkspace.mockReset()
  credentials.getCredentialSecretValues.mockReset()
  const app = express()
  app.use('/api/workspaces/:wid/test-scripts', (req, _res, next) => {
    ;(req as Request & { workspaceId?: string }).workspaceId = String(req.params.wid)
    next()
  }, router)
  await new Promise<void>((resolve) => {
    server = createServer(app)
    server.listen(0, () => resolve())
  })
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/workspaces/ws-1/test-scripts`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

describe('GET /test-scripts/:id?maskCredentials=true', () => {
  it("masks the variant's saved secrets in the code and leaves out the fix history", async () => {
    scripts.findOneByIdInWorkspace.mockResolvedValue(SCRIPT)
    credentials.getCredentialSecretValues.mockResolvedValue(['JBSWY3DPEHPK3PXP', 'hunter2-saved'])
    const res = await fetch(`${baseUrl}/s-1?maskCredentials=true`)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.scriptCode).toBe(
      "await page.getByLabel('Password').fill('[redacted]')\nawait page.getByLabel('Code').fill('[redacted]')",
    )
    expect(body).not.toHaveProperty('healingHistory')
    expect(JSON.stringify(body)).not.toContain('hunter2-saved')
    expect(credentials.getCredentialSecretValues).toHaveBeenCalledWith('v-1')
    expect(scripts.findOneByIdInWorkspace).toHaveBeenCalledWith('s-1', 'ws-1')
  })

  it('sends the script as stored without the flag, for the screens that edit it', async () => {
    scripts.findOneByIdInWorkspace.mockResolvedValue(SCRIPT)
    const res = await fetch(`${baseUrl}/s-1`)
    expect(await res.json()).toEqual(SCRIPT)
    expect(credentials.getCredentialSecretValues).not.toHaveBeenCalled()
  })

  it('sends plain fields, not the internals of the live document the repository returns', async () => {
    const doc = new TestScript({
      _id: 's-1',
      workspaceId: 'ws-1',
      applicationId: 'a-1',
      variantId: 'v-1',
      testCaseId: 't-1',
      name: 'Sign in',
      scriptCode: SCRIPT.scriptCode,
      hash: 'h',
      healingHistory: [{ previousCode: "fill('hunter2-saved')", newCode: 'x', healedAt: new Date(), failureReason: 'r', changesDescription: 'c', wasSuccessful: true }],
    })
    scripts.findOneByIdInWorkspace.mockResolvedValue(doc)
    credentials.getCredentialSecretValues.mockResolvedValue(['JBSWY3DPEHPK3PXP', 'hunter2-saved'])
    const body = await (await fetch(`${baseUrl}/s-1?maskCredentials=true`)).json()
    expect(body).toMatchObject({ _id: 's-1', testCaseId: 't-1', variantId: 'v-1' })
    expect(body).not.toHaveProperty('_doc')
    expect(body).not.toHaveProperty('healingHistory')
    expect(JSON.stringify(body)).not.toContain('hunter2-saved')
    expect(JSON.stringify(body)).not.toContain('JBSWY3DPEHPK3PXP')
  })

  it('answers 404 when the script is not in this workspace, without reading any secrets', async () => {
    scripts.findOneByIdInWorkspace.mockResolvedValue(null)
    const res = await fetch(`${baseUrl}/s-other?maskCredentials=true`)
    expect(res.status).toBe(404)
    expect(credentials.getCredentialSecretValues).not.toHaveBeenCalled()
  })
})
