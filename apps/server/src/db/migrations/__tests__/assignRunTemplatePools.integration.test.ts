/**
 * Real-Mongoose integration test for the assignRunTemplatePools migration.
 *
 * Integration rather than unit on purpose: the migration's two hardest
 * behaviors only exist against a real schema. The clone goes through the
 * raw driver precisely because the base model would strip every per-kind
 * field, and "the copy still runs the same way" is the assertion that
 * catches it — a mocked model cannot drop a field it never had. The
 * discriminator's `kind` handling is likewise real-Mongoose behavior.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'

import { assignRunTemplatePools } from '../assignRunTemplatePools.js'
import {
  RunTemplate,
  GenerationRunTemplate,
  ReplayRunTemplate,
} from '@server/db/models/RunTemplate.js'
import { ScheduledRun } from '@server/db/models/ScheduledRun.js'
import { TriggerRule, GitHubTriggerRule } from '@server/db/models/TriggerRule.js'

const TEST_DB = 'ottotester-runtemplate-pools-integration'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500 })
    return true
  } catch {
    try {
      await mongoose.disconnect()
    } catch {
      /* ignore */
    }
    return false
  }
}

const reachable = await probeMongo()
const suite = reachable ? describe : describe.skip
if (!reachable) {
  // eslint-disable-next-line no-console
  console.warn(`[assignRunTemplatePools.integration] Mongo not reachable at ${TEST_URI} — skipping`)
}

const WS = 'ws-pools'
const VARIANT = 'variant-pools'

/** Seed a template with NO pool — the state every row is in before this
 * migration runs. Mongoose would apply the schema default on `create`, so
 * the seed writes through the raw driver and unsets it afterwards. */
async function seedTemplate(fields: Record<string, unknown>): Promise<string> {
  const doc = await GenerationRunTemplate.create({
    workspaceId: WS,
    variantId: VARIANT,
    applicationId: 'app-pools',
    name: 'seeded',
    ...fields,
  })
  const id = String(doc._id)
  await RunTemplate.collection.updateOne({ _id: id as never }, { $unset: { pool: '' } })
  return id
}

async function seedSchedule(templateId: string): Promise<void> {
  await ScheduledRun.create({
    workspaceId: WS,
    variantId: VARIANT,
    templateId,
    templateName: 'seeded',
    frequency: 'daily',
    cronExpression: '0 3 * * *',
    timezone: 'UTC',
    startDate: new Date(),
    status: 'active',
    nextRunAt: new Date(),
    createdBy: 'user-1',
  })
}

async function seedCiRule(templateId: string): Promise<void> {
  await GitHubTriggerRule.create({
    provider: 'github',
    workspaceId: WS,
    integrationId: 'integration-1',
    repoIdentifier: 'acme/checkout',
    templateId,
    eventType: 'deployment_status',
  })
}

async function poolOf(id: string): Promise<string | undefined> {
  const row = await RunTemplate.findById(id).lean<{ pool?: string } | null>()
  return row?.pool
}

suite('assignRunTemplatePools — real Mongoose', () => {
  beforeAll(async () => {
    if (mongoose.connection.readyState === 0) await mongoose.connect(TEST_URI)
    await Promise.all([RunTemplate.init(), ScheduledRun.init(), TriggerRule.init()])
  })
  afterAll(async () => {
    await mongoose.connection.dropDatabase()
    await mongoose.disconnect()
  })
  beforeEach(async () => {
    const db = mongoose.connection.db!
    await Promise.all([
      db.collection('runtemplates').deleteMany({}),
      db.collection('scheduledruns').deleteMany({}),
      db.collection('triggerrules').deleteMany({}),
    ])
  })

  it('puts a template nothing references into the manual pool', async () => {
    const id = await seedTemplate({ name: 'unreferenced' })

    const result = await assignRunTemplatePools()

    expect(await poolOf(id)).toBe('manual')
    expect(result.assigned).toBe(1)
    expect(result.moved).toBe(0)
    expect(result.cloned).toBe(0)
  })

  it('moves a template a schedule uses into the scheduler pool, keeping the schedule pointed at it', async () => {
    const id = await seedTemplate({ name: 'nightly' })
    await seedSchedule(id)

    const result = await assignRunTemplatePools()

    expect(await poolOf(id)).toBe('scheduler')
    expect(result.moved).toBe(1)
    expect(result.cloned).toBe(0)
    // The schedule was never repointed — it still runs the same row.
    const schedule = await ScheduledRun.findOne({ workspaceId: WS }).lean<{ templateId: string }>()
    expect(schedule?.templateId).toBe(id)
  })

  it('leaves a default in the manual pool and gives the schedule a copy', async () => {
    const id = await seedTemplate({ name: 'Default Generation', isDefault: true })
    await seedSchedule(id)

    const result = await assignRunTemplatePools()

    // The manual surface keeps its default...
    expect(await poolOf(id)).toBe('manual')
    expect(result.cloned).toBe(1)
    // ...and the schedule runs a copy that lives in the scheduler pool.
    const schedule = await ScheduledRun.findOne({ workspaceId: WS }).lean<{ templateId: string }>()
    expect(schedule?.templateId).not.toBe(id)
    expect(await poolOf(schedule!.templateId)).toBe('scheduler')
    // A copy is a working template, not a second default.
    const clone = await RunTemplate.findById(schedule!.templateId).lean<{ isDefault: boolean }>()
    expect(clone?.isDefault).toBe(false)
  })

  it('copies a template both a schedule and a CI rule use, so neither loses it', async () => {
    const id = await seedTemplate({ name: 'shared' })
    await seedSchedule(id)
    await seedCiRule(id)

    const result = await assignRunTemplatePools()

    // Scheduler claims the original; CI gets a copy of its own.
    expect(await poolOf(id)).toBe('scheduler')
    expect(result.moved).toBe(1)
    expect(result.cloned).toBe(1)

    const schedule = await ScheduledRun.findOne({ workspaceId: WS }).lean<{ templateId: string }>()
    const rule = await TriggerRule.findOne({ workspaceId: WS }).lean<{ templateId: string }>()
    expect(schedule?.templateId).toBe(id)
    expect(rule?.templateId).not.toBe(id)
    expect(await poolOf(rule!.templateId)).toBe('ci')
  })

  it('copies the per-kind settings too, so the copy runs the way the original did', async () => {
    // The clone bypasses the base model precisely because the base schema
    // would strip these. Assert the substance survived, not just the row.
    const id = await seedTemplate({
      name: 'tuned',
      isDefault: true,
      aiInstructions: 'exercise the checkout flow',
      maxTestCases: 7,
      phases: ['plan', 'generate'],
    })
    await seedSchedule(id)

    await assignRunTemplatePools()

    const schedule = await ScheduledRun.findOne({ workspaceId: WS }).lean<{ templateId: string }>()
    // Guard against a pass that checks nothing: without a clone this would read the
    // original back and every assertion below would hold for free.
    expect(schedule!.templateId).not.toBe(id)
    const clone = await RunTemplate.findById(schedule!.templateId)
      .lean<{ kind: string; aiInstructions?: string; maxTestCases?: number; phases?: string[] }>()
    expect(clone?.kind).toBe('generation')
    expect(clone?.aiInstructions).toBe('exercise the checkout flow')
    expect(clone?.maxTestCases).toBe(7)
    expect(clone?.phases).toEqual(['plan', 'generate'])
  })

  it('is a no-op on a second run', async () => {
    const shared = await seedTemplate({ name: 'shared', isDefault: true })
    const plain = await seedTemplate({ name: 'plain' })
    await ReplayRunTemplate.create({
      workspaceId: WS,
      variantId: VARIANT,
      applicationId: 'app-pools',
      name: 'replay',
    })
    await seedSchedule(shared)
    await seedCiRule(shared)

    await assignRunTemplatePools()
    const countAfterFirst = await RunTemplate.countDocuments({})

    const second = await assignRunTemplatePools()

    expect(second).toEqual({ assigned: 0, moved: 0, cloned: 0 })
    expect(await RunTemplate.countDocuments({})).toBe(countAfterFirst)
    expect(await poolOf(plain)).toBe('manual')
  })
})
