/**
 * Integration test for copying a test plan between variants over
 * the API.
 *
 * Real Mongo (host port 27018; skipped if unreachable) and real Mongoose
 * models, because the thing under test is what actually lands in the
 * `testcases` collection. A mocked model cannot drop a field, which is
 * precisely the failure this route's read-back exists to catch.
 *
 * **What the auth mock can and cannot prove.** The permission middleware is
 * stubbed, so this file does NOT prove that a member without
 * `testPlans.write` is refused — that would be testing the stub. What it
 * proves is that the route asks for `testPlans.write` at all, by capturing
 * the action the gate was constructed with. Remove the gate and this fails.
 * The permission matrix itself is exercised where it lives.
 *
 * Everything else here is the route's own logic and is genuinely tested:
 * the workspace and application checks, the same-variant refusal, the
 * already-has-a-plan refusal, field fidelity, and the audit row.
 */
import express from 'express'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Request, Response, NextFunction } from 'express'

const TEST_URI = 'mongodb://localhost:27018/ottotester-plan-copy-test'

/** Mutable per-test state the stubbed gate reads. */
const state = { workspaceId: 'ws-a', userId: 'u-1' }
/** Every action the route file asked the gate for, in mount order. */
const requestedActions: string[] = []

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireWorkspacePermission: (action: string) => {
    requestedActions.push(action)
    return (req: Request, _res: Response, next: NextFunction) => {
      req.user = { id: state.userId, email: 'u@x.io', isSuperadmin: false }
      ;(req as unknown as { workspaceId: string }).workspaceId = state.workspaceId
      next()
    }
  },
}))

let server: Server
let baseUrl = ''
let available = false

/** A plan row plus two cases: one test, and the sign-in fixture it
 * depends on. */
async function seedPlan(opts: {
  workspaceId: string
  applicationId: string
  variantId: string
}): Promise<void> {
  const { TestPlan } = await import('@server/db/models/TestPlan.js')
  const { TestCase } = await import('@server/db/models/TestCase.js')
  const { Variant } = await import('@server/db/models/Variant.js')

  await Variant.create({
    _id: opts.variantId,
    workspaceId: opts.workspaceId,
    applicationId: opts.applicationId,
    name: `variant ${opts.variantId}`,
    baseUrl: 'https://example.test',
  })
  const planId = `plan-${opts.variantId}`
  await TestPlan.create({
    _id: planId,
    workspaceId: opts.workspaceId,
    applicationId: opts.applicationId,
    variantId: opts.variantId,
    name: 'Default',
    pages: [],
    visitQueue: [],
    workflows: [],
    fingerprint: 'fp-source',
    createdByRunId: 'run-seed',
  })

  const base = {
    workspaceId: opts.workspaceId,
    applicationId: opts.applicationId,
    variantId: opts.variantId,
    planId,
    status: 'planned' as const,
  }
  await TestCase.create({
    ...base,
    _id: `fx-${opts.variantId}`,
    name: 'sign in',
    type: 'fixture',
    role: 'Admin',
    file: 'tests/_fixtures/admin.setup.ts',
  })
  await TestCase.create({
    ...base,
    _id: `tc-${opts.variantId}`,
    name: 'find a coworker',
    type: 'test',
    file: 'tests/directory.spec.ts',
    description: 'search the directory',
    dependencies: [`fx-${opts.variantId}`],
    categories: ['search'],
  })
}

async function targetVariant(opts: {
  workspaceId: string
  applicationId: string
  variantId: string
}): Promise<void> {
  const { Variant } = await import('@server/db/models/Variant.js')
  await Variant.create({
    _id: opts.variantId,
    workspaceId: opts.workspaceId,
    applicationId: opts.applicationId,
    name: `variant ${opts.variantId}`,
    baseUrl: 'https://example.test',
  })
}

// Connected at module load, not in `beforeAll`: `describe.skipIf` is
// evaluated when the file is collected, which happens BEFORE any hook runs.
// Deciding availability in a hook leaves the flag false at collection time
// and silently skips the whole suite while reporting success.
try {
  await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 2000 })
  available = true
} catch {
  available = false
}

beforeAll(async () => {
  if (!available) return
  const { default: testPlansRouter } = await import('@server/routes/testPlans.js')
  const app = express()
  app.use(express.json())
  app.use('/api/test-plans', testPlansRouter)
  server = createServer(app)
  await new Promise<void>(resolve => server.listen(0, () => resolve()))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

/** POST the copy and return status plus parsed body. */
async function copy(path: string, body: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: await res.json().catch(() => ({})) }
}

afterAll(async () => {
  if (!available) return
  await new Promise<void>(resolve => server.close(() => resolve()))
  await mongoose.connection.dropDatabase()
  await mongoose.disconnect()
})

beforeEach(async () => {
  if (!available) return
  state.workspaceId = 'ws-a'
  for (const name of ['testplans', 'testcases', 'variants', 'auditEvents']) {
    await mongoose.connection.collection(name).deleteMany({}).catch(() => {})
  }
})

describe.skipIf(!available)('POST /api/test-plans/:app/:variant/copy-from/:source', () => {
  it('is gated on testPlans.write', () => {
    // The stub cannot prove a refusal, but it can prove the route asked for
    // the right permission. Removing the gate empties this list.
    expect(requestedActions).toContain('testPlans.write')
  })

  it('copies every field, rewriting only what identifies the row', async () => {
    await seedPlan({ workspaceId: 'ws-a', applicationId: 'app-1', variantId: 'var-src' })
    await targetVariant({ workspaceId: 'ws-a', applicationId: 'app-1', variantId: 'var-dst' })

    const res = await copy('/api/test-plans/app-1/var-dst/copy-from/var-src', { expectedRows: 2 })

    expect(res.status).toBe(200)
    expect(res.body.copiedRows).toBe(2)

    const { TestCase } = await import('@server/db/models/TestCase.js')
    const landed = await TestCase.find({ variantId: 'var-dst' }).lean()
    const copied = landed.find(c => c.name === 'find a coworker')!
    const source = await TestCase.findOne({ variantId: 'var-src', name: 'find a coworker' }).lean()

    // Compare whole documents rather than a named list, so a field nobody
    // thought to assert on still has to survive the copy.
    const identity = new Set(['_id', 'planId', 'variantId', 'applicationId', 'createdAt', 'updatedAt', '__v', 'dependencies', 'status'])
    for (const [k, v] of Object.entries(source!)) {
      if (identity.has(k)) continue
      expect(JSON.stringify(copied[k as keyof typeof copied]), `field ${k}`).toBe(JSON.stringify(v))
    }
    expect(copied.variantId).toBe('var-dst')
    expect(copied.status).toBe('planned')
    // The dependency was remapped to the COPIED fixture, not the source's.
    const fixture = landed.find(c => c.type === 'fixture')!
    expect(copied.dependencies).toEqual([fixture._id])
  })

  it('writes one audit row naming the source and the row count', async () => {
    await seedPlan({ workspaceId: 'ws-a', applicationId: 'app-1', variantId: 'var-src' })
    await targetVariant({ workspaceId: 'ws-a', applicationId: 'app-1', variantId: 'var-dst' })

    const res = await copy('/api/test-plans/app-1/var-dst/copy-from/var-src', { expectedRows: 2 })

    const rows = await mongoose.connection.collection('auditEvents').find({}).toArray()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.action).toBe('testPlan.copied')
    expect(rows[0]!.result).toBe('success')
    expect((rows[0]!.meta as { sourceVariantId?: string }).sourceVariantId).toBe('var-src')
  })

  it('refuses a source variant in another workspace, and writes no audit row', async () => {
    await seedPlan({ workspaceId: 'ws-other', applicationId: 'app-1', variantId: 'var-src' })
    await targetVariant({ workspaceId: 'ws-a', applicationId: 'app-1', variantId: 'var-dst' })

    const res = await copy('/api/test-plans/app-1/var-dst/copy-from/var-src', { expectedRows: 2 })

    expect(res.status).toBe(404)
    const rows = await mongoose.connection.collection('auditEvents').find({}).toArray()
    expect(rows, 'a refused copy is not an attempted one').toHaveLength(0)
    const { TestCase } = await import('@server/db/models/TestCase.js')
    expect(await TestCase.countDocuments({ variantId: 'var-dst' })).toBe(0)
  })

  it('refuses a target variant that belongs to another application', async () => {
    await seedPlan({ workspaceId: 'ws-a', applicationId: 'app-1', variantId: 'var-src' })
    // In the caller's workspace, but under a different app.
    await targetVariant({ workspaceId: 'ws-a', applicationId: 'app-2', variantId: 'var-dst' })

    const res = await copy('/api/test-plans/app-1/var-dst/copy-from/var-src', { expectedRows: 2 })

    expect(res.status).toBe(404)
  })

  it('refuses copying a variant onto itself', async () => {
    await seedPlan({ workspaceId: 'ws-a', applicationId: 'app-1', variantId: 'var-src' })

    const res = await copy('/api/test-plans/app-1/var-src/copy-from/var-src', { expectedRows: 2 })

    expect(res.status).toBe(400)
  })

  it('refuses a target that already has cases, before writing anything', async () => {
    await seedPlan({ workspaceId: 'ws-a', applicationId: 'app-1', variantId: 'var-src' })
    await seedPlan({ workspaceId: 'ws-a', applicationId: 'app-1', variantId: 'var-dst' })

    const res = await copy('/api/test-plans/app-1/var-dst/copy-from/var-src', { expectedRows: 2 })

    expect(res.status).toBe(409)
    const { TestCase } = await import('@server/db/models/TestCase.js')
    // Still its own two rows, not four.
    expect(await TestCase.countDocuments({ variantId: 'var-dst' })).toBe(2)
  })

  it('refuses a row count that does not match the source', async () => {
    await seedPlan({ workspaceId: 'ws-a', applicationId: 'app-1', variantId: 'var-src' })
    await targetVariant({ workspaceId: 'ws-a', applicationId: 'app-1', variantId: 'var-dst' })

    const res = await copy('/api/test-plans/app-1/var-dst/copy-from/var-src', { expectedRows: 5 })

    expect(res.status).toBe(422)
    const { TestCase } = await import('@server/db/models/TestCase.js')
    expect(await TestCase.countDocuments({ variantId: 'var-dst' })).toBe(0)
  })

  it('leaves no plan behind when the source fails its checks', async () => {
    // The target plan has to exist before rows can point at it, so a
    // validation running after that create would strand an empty plan — and
    // the unique (applicationId, variantId, name) index would then make the
    // corrected retry fail on the leftover.
    await seedPlan({ workspaceId: 'ws-a', applicationId: 'app-1', variantId: 'var-src' })
    await targetVariant({ workspaceId: 'ws-a', applicationId: 'app-1', variantId: 'var-dst' })

    const first = await copy('/api/test-plans/app-1/var-dst/copy-from/var-src', { expectedRows: 5 })
    expect(first.status).toBe(422)

    const { TestPlan } = await import('@server/db/models/TestPlan.js')
    expect(await TestPlan.countDocuments({ variantId: 'var-dst' }), 'no orphan plan').toBe(0)

    // And the corrected retry succeeds, which is what the leftover breaks.
    const second = await copy('/api/test-plans/app-1/var-dst/copy-from/var-src', { expectedRows: 2 })
    expect(second.status).toBe(200)
  })

  it('copies only the default plan when the variant holds more than one', async () => {
    // Plans are unique on (applicationId, variantId, name), so one variant
    // can hold several. A variant-scoped read would sweep in the other
    // plan's rows and fail the row count for a reason that had nothing to
    // do with the plan being copied.
    await seedPlan({ workspaceId: 'ws-a', applicationId: 'app-1', variantId: 'var-src' })
    await targetVariant({ workspaceId: 'ws-a', applicationId: 'app-1', variantId: 'var-dst' })

    const { TestPlan } = await import('@server/db/models/TestPlan.js')
    const { TestCase } = await import('@server/db/models/TestCase.js')
    await TestPlan.create({
      _id: 'plan-other',
      workspaceId: 'ws-a',
      applicationId: 'app-1',
      variantId: 'var-src',
      name: 'Second',
      pages: [],
      visitQueue: [],
      workflows: [],
      fingerprint: 'fp-other',
      createdByRunId: 'run-other',
    })
    await TestCase.create({
      _id: 'tc-other',
      workspaceId: 'ws-a',
      applicationId: 'app-1',
      variantId: 'var-src',
      planId: 'plan-other',
      name: 'not part of the default plan',
      type: 'test',
      file: 'tests/other.spec.ts',
      status: 'planned' as const,
    })

    const res = await copy('/api/test-plans/app-1/var-dst/copy-from/var-src', { expectedRows: 2 })

    expect(res.status).toBe(200)
    const landed = await TestCase.find({ variantId: 'var-dst' }).lean()
    expect(landed).toHaveLength(2)
    expect(landed.map(c => c.name)).not.toContain('not part of the default plan')
  })

  it('copies across applications, which the model comparison depends on', async () => {
    // Deliberate, not an oversight. A model comparison gives every model its own app
    // and variant, then copies ONE reviewed plan into each, so the source and
    // target are in different apps by construction. Requiring them to match
    // would refuse the operation this route exists to serve.
    await seedPlan({ workspaceId: 'ws-a', applicationId: 'app-source', variantId: 'var-src' })
    await targetVariant({ workspaceId: 'ws-a', applicationId: 'app-target', variantId: 'var-dst' })

    const res = await copy('/api/test-plans/app-target/var-dst/copy-from/var-src', { expectedRows: 2 })

    expect(res.status).toBe(200)
    const { TestCase } = await import('@server/db/models/TestCase.js')
    const landed = await TestCase.find({ variantId: 'var-dst' }).lean()
    expect(landed).toHaveLength(2)
    // Rows are stamped with the TARGET app, not the source's.
    expect(landed.every(c => c.applicationId === 'app-target')).toBe(true)
  })
})
