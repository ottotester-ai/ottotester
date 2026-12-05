/**
 * Contract for `costCents` on the `GET /api/runs/:runId` JSON response.
 *
 * History: `costCents` was first surfaced on this route so internal
 * tooling could read a run's raw LLM spend without a second round-trip. A later
 * change reversed that for CUSTOMERS: the raw cent cost must not reach a workspace
 * member (the customer run view shows AI credits instead, and
 * enterprise buyers should not see per-run cent spend). Superadmin callers —
 * the eval harness / admin tooling the field was added for — still get it.
 *
 * The production route (`apps/server/src/index.ts`) applies exactly this rule:
 *
 *   res.json(req.user?.isSuperadmin === true ? progress : toCustomerRunProgress(progress))
 *
 * and the live WS stream sends `toCustomerRunProgress(progress)` unconditionally.
 * This test exercises the REAL `toCustomerRunProgress` (imported, not a mirror)
 * so it can't drift from the handler, then pins the same superadmin-gate wiring
 * over an `express.json` round-trip.
 */
import { describe, it, expect } from 'vitest'
import express from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import type { TestRunProgress } from '@server/types/index.js'
import type { ITestRun } from '@server/domain/testRuns/runRepository.js'
import { toCustomerRunProgress, toCustomerRun } from '@server/application/runs/customerRunView.js'

/**
 * Stand-in that mirrors the production handler's gate verbatim: superadmin
 * sees the raw progress, everyone else sees `toCustomerRunProgress(progress)`.
 * `?superadmin=1` stands in for `req.user?.isSuperadmin === true` so the test
 * doesn't drag the auth chain in.
 */
async function startServerWithProgress(progress: TestRunProgress): Promise<{
  url: string
  close: () => Promise<void>
}> {
  const app = express()
  app.get('/api/runs/:runId', (req, res) => {
    const isSuperadmin = req.query.superadmin === '1'
    res.json(isSuperadmin ? progress : toCustomerRunProgress(progress))
  })
  const server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}/api/runs/run-cost-test`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  }
}

describe('toCustomerRunProgress', () => {
  it('strips costCents and preserves every other field', () => {
    const progress: TestRunProgress = {
      runId: 'run-cost-test',
      status: 'completed',
      progress: 100,
      results: [],
      logs: [],
      summary: { total: 3, passed: 3, failed: 0, skipped: 0 },
      costCents: 1234,
    }
    const view = toCustomerRunProgress(progress)
    expect('costCents' in view).toBe(false)
    expect(view.status).toBe('completed')
    expect(view.summary?.passed).toBe(3)
    // Non-mutating: the source keeps its cost for internal accounting.
    expect(progress.costCents).toBe(1234)
  })

  it('is a no-op shape when costCents was never set', () => {
    const progress: TestRunProgress = {
      runId: 'run-cost-test',
      status: 'completed',
      progress: 100,
      results: [],
      logs: [],
    }
    expect('costCents' in toCustomerRunProgress(progress)).toBe(false)
  })
})

describe('toCustomerRun — persisted run shaper', () => {
  it('strips costCents from a hydrated doc via its toObject transform', () => {
    // A stand-in for a Mongoose doc: toObject() yields the serialized shape
    // (the real schema transform already drops subprocessToken); the shaper
    // additionally drops costCents.
    const doc = {
      toObject: () => ({ _id: 'r-1', status: 'completed', costCents: 999, summary: { passed: 2 } }),
    } as unknown as ITestRun
    const view = toCustomerRun(doc)
    expect('costCents' in view).toBe(false)
    expect(view._id).toBe('r-1')
    expect(view.status).toBe('completed')
  })

  it('strips costCents from a plain (lean) object with no toObject', () => {
    const lean = { _id: 'r-2', status: 'completed', costCents: 5 } as unknown as ITestRun
    const view = toCustomerRun(lean)
    expect('costCents' in view).toBe(false)
    expect(view._id).toBe('r-2')
  })
})

describe('GET /api/runs/:runId — costCents visibility gate', () => {
  const progress: TestRunProgress = {
    runId: 'run-cost-test',
    status: 'completed',
    progress: 100,
    results: [],
    logs: [],
    summary: { total: 3, passed: 3, failed: 0, skipped: 0 },
    costCents: 1234,
  }

  it('a workspace member (non-superadmin) does NOT receive costCents', async () => {
    const { url, close } = await startServerWithProgress(progress)
    try {
      const res = await fetch(url)
      expect(res.status).toBe(200)
      const body = (await res.json()) as Record<string, unknown>
      expect('costCents' in body).toBe(false)
      // The rest of the run still serializes.
      expect(body.status).toBe('completed')
      expect((body.summary as { passed: number }).passed).toBe(3)
    } finally {
      await close()
    }
  })

  it('a superadmin caller DOES receive costCents (internal tooling)', async () => {
    const { url, close } = await startServerWithProgress(progress)
    try {
      const res = await fetch(`${url}?superadmin=1`)
      const body = (await res.json()) as TestRunProgress
      expect(body.costCents).toBe(1234)
    } finally {
      await close()
    }
  })
})
