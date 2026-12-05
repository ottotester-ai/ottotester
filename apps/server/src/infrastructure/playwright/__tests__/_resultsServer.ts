/**
 * The results route on a real server, as a run's reporter reaches it, for
 * the tests that save through the reporter to real Mongo.
 *
 * Everything is real: the server's JSON parsing, the run-token gate, the
 * route and the saves in the testExecutions domain module. Each run a
 * test saves to is made with `runRepository.create`, which mints its
 * token, so the reporter authenticates exactly as in a run. The caller
 * owns the Mongo connection, which the route writes through.
 *
 * The one helper for those tests, so each doesn't build its own server.
 */
import express from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { resultsRuntimeRouter } from '@server/routes/runtime/results.js'
import * as runRepo from '@server/domain/testRuns/runRepository.js'

export interface ResultsServer {
  /** What a run sets as `OTTOTESTER_BACKEND_URL`. */
  url: string
  /** The run's token, making the run in `workspaceId` and `variantId`
   * the first time. */
  tokenFor(runId: string, workspaceId?: string, variantId?: string): Promise<string>
  /** The env a reporter in `runId` needs to save, besides its scope. */
  envFor(runId: string, workspaceId?: string, variantId?: string): Promise<{ OTTOTESTER_BACKEND_URL: string; OTTOTESTER_RUN_TOKEN: string }>
  close(): Promise<void>
}

export async function startResultsServer(): Promise<ResultsServer> {
  const app = express()
  // As the server parses a JSON body, with its limit.
  app.use(express.json({ limit: '10mb' }))
  app.use('/api/runtime/runs', resultsRuntimeRouter)
  const server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  async function tokenFor(runId: string, workspaceId = 'ws-1', variantId = 'variant-1'): Promise<string> {
    let token = await runRepo.findSubprocessTokenForRun(runId)
    if (!token) {
      await runRepo.create({ _id: runId, workspaceId, applicationId: 'app-1', variantId, templateId: 'tpl-1', status: 'running' } as never)
      token = await runRepo.findSubprocessTokenForRun(runId)
    }
    if (!token) throw new Error(`run ${runId} has no token`)
    return token
  }

  return {
    url,
    tokenFor,
    envFor: async (runId, workspaceId, variantId) => ({ OTTOTESTER_BACKEND_URL: url, OTTOTESTER_RUN_TOKEN: await tokenFor(runId, workspaceId, variantId) }),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}
