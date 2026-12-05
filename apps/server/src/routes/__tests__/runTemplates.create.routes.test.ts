/**
 * Creating a Resume template with no test count stores the per-run
 * ceiling.
 *
 * The Resume dialog leaves the number out when the ceiling has not reached
 * the page yet, and a template with no number is read as 1 when it runs.
 * Without this, a new template saved a moment too early would write one
 * test a run for good. Templates of other kinds, and Resume templates that
 * send a number, are stored as sent.
 *
 * The real router is mounted with the permission gate passed through and
 * the repository's create replaced, so the test sees exactly what the route
 * hands it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

vi.mock('@server/infrastructure/auth/middleware.js', async (orig) => {
  const real = await orig<Record<string, unknown>>()
  const pass = () => (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    ;(req as unknown as { workspaceId: string }).workspaceId = 'ws-1'
    next()
  }
  return { ...real, requireWorkspacePermission: pass, requireWorkspaceMember: pass }
})

const create = vi.hoisted(() => vi.fn())
vi.mock('@server/domain/runTemplates/runTemplateRepository.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  create: (input: unknown) => create(input),
}))
vi.mock('@server/application/access/workspaceReferences.js', () => import('./everyIdInWorkspace.js'))

let server: ReturnType<typeof createServer>
let base = ''

beforeAll(async () => {
  const app: Express = express()
  app.use(express.json())
  app.use('/run-templates', ((await import('@server/routes/runTemplates.js')) as { default: express.Router }).default)
  server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}, 120_000)

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
})

beforeEach(() => {
  create.mockReset().mockImplementation(async (input: Record<string, unknown>) => ({ id: 't-new', ...input }))
  delete process.env.MAX_TEST_CASES_HARD_CAP
})

const post = (body: Record<string, unknown>) =>
  fetch(`${base}/run-templates/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })

describe('POST /run-templates — the test count of a new Resume template', () => {
  it('stores the ceiling when a Resume template is sent without one', async () => {
    const res = await post({ kind: 'resume', name: 'Nightly', variantId: 'v-1', applicationId: 'app-1' })
    expect(res.status).toBe(201)
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ kind: 'resume', maxTestCases: 5 }))
  })

  it('stores the ceiling the install sets', async () => {
    process.env.MAX_TEST_CASES_HARD_CAP = '8'
    await post({ kind: 'resume', name: 'Nightly', variantId: 'v-1', applicationId: 'app-1' })
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ maxTestCases: 8 }))
  })

  it('keeps a number a Resume template is sent with', async () => {
    await post({ kind: 'resume', name: 'Nightly', variantId: 'v-1', applicationId: 'app-1', maxTestCases: 2 })
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ maxTestCases: 2 }))
  })

  it('adds nothing to a template of another kind', async () => {
    await post({ kind: 'replay', name: 'Smoke', variantId: 'v-1', applicationId: 'app-1' })
    expect(create.mock.calls[0]![0]).not.toHaveProperty('maxTestCases')
  })
})

describe('POST /run-templates — time limits that disagree', () => {
  it('answers 400 with the plain reason when the browser action limit is above the limit per test', async () => {
    const { RunTemplateTimeLimitError } = await import('@server/domain/runTemplates/runTemplateRepository.js')
    create.mockRejectedValueOnce(new RunTemplateTimeLimitError("Can't be more than the time limit per test, 60 seconds (1 minute)."))
    const res = await post({ kind: 'generation', name: 'Create', variantId: 'v-1', applicationId: 'app-1', playwrightTimeout: 60_000, browserStepTimeout: 120_000 })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({
      error: "Time limit per browser action: Can't be more than the time limit per test, 60 seconds (1 minute).",
    })
  })

  it('answers 400 with the plain reason when a boolean-only setting is sent in the wrong form', async () => {
    const { RunTemplateSettingFormError } = await import('@server/domain/runTemplates/runTemplateRepository.js')
    create.mockRejectedValueOnce(new RunTemplateSettingFormError('replaceWeakChecks'))
    const res = await post({ kind: 'generation', name: 'Create', variantId: 'v-1', applicationId: 'app-1', replaceWeakChecks: 'true' })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'One of the settings was sent in the wrong form, so it was not saved.' })
  })

  it('keeps any other failure on its 500', async () => {
    create.mockRejectedValueOnce(new Error('database down'))
    const res = await post({ kind: 'generation', name: 'Create', variantId: 'v-1', applicationId: 'app-1' })
    expect(res.status).toBe(500)
  })
})
