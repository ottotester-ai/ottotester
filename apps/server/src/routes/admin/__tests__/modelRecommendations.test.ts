/**
 * /api/admin/model-recommendations route tests. Auth and the
 * chooser are stood in for, so only the route's own job is pinned: pass
 * the organization through and return the chooser's answer as it is.
 */
import express, { type Express, type NextFunction, type Request, type Response } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireSession: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'sa-1', email: 'sa@x.io', isSuperadmin: true }
    next()
  },
  requireSuperadmin: (_req: Request, _res: Response, next: NextFunction) => next(),
}))

const apiState = vi.hoisted(() => ({
  recommendedModels: vi.fn(),
  assignedAgentModels: vi.fn(),
}))
vi.mock('@server/application/modelVerification/index.js', () => ({
  recommendedModels: apiState.recommendedModels,
  assignedAgentModels: apiState.assignedAgentModels,
}))

let app: Express
let server: ReturnType<typeof createServer> | undefined
let port: number

beforeEach(async () => {
  Object.values(apiState).forEach((m) => m.mockReset())
  apiState.assignedAgentModels.mockReturnValue({ planner: 'openrouter:x/y' })
  const { default: router } = await import('../modelRecommendations.js')
  app = express()
  app.use('/api/admin/model-recommendations', router)
  await new Promise<void>((resolve) => {
    server = createServer(app).listen(0, () => {
      port = (server!.address() as AddressInfo).port
      resolve()
    })
  })
})

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()))
    server = undefined
  }
})

describe('GET /api/admin/model-recommendations', () => {
  it('asks for the organization named in the query and returns the answer as it is', async () => {
    const answer = { kind: 'answered', recommendations: { planner: { status: 'none' } } }
    apiState.recommendedModels.mockResolvedValue(answer)
    const res = await fetch(`http://127.0.0.1:${port}/api/admin/model-recommendations?orgId=org-1`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(answer)
    expect(apiState.recommendedModels).toHaveBeenCalledWith({ planner: 'openrouter:x/y' }, 'org-1')
  })

  it('returns "OttoCloud didn\'t answer" as an answer, not an error', async () => {
    apiState.recommendedModels.mockResolvedValue({ kind: 'unreachable' })
    const res = await fetch(`http://127.0.0.1:${port}/api/admin/model-recommendations`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ kind: 'unreachable' })
    expect(apiState.recommendedModels).toHaveBeenCalledWith({ planner: 'openrouter:x/y' }, undefined)
  })
})
