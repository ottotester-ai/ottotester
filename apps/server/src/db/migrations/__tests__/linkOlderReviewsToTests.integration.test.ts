/**
 * Real-Mongo test for the startup step that links older reviews to their
 * tests. Seeds raw documents in both databases, the way rows saved before
 * reviews recorded their test look. Checks each way a row can match or be
 * left alone, that a second run writes nothing, and that linked reviews
 * read back through `findReviewsForTests` as the badges read them.
 *
 * Skips when Mongo isn't reachable on the dev port; CI runs it.
 */
import mongoose from 'mongoose'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { probeBiMongo } from '@server/db/__tests__/_biMongo.js'
import type { ReviewMatchRules } from '../linkOlderReviewsToTests.js'
import { testDeclarations } from '@server/application/scriptProcessing/testDeclarations.js'
import { reviewedTestOf } from '@server/application/agents/auditor/stages/planner.js'

/** Per-file database, outside `PROTECTED_DATABASES`, like its siblings. */
const TEST_DB = 'ottotester-link-older-reviews-integration'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

const WS = 'ws-link'
const VAR = 'var-link'

const reachable = await probeBiMongo(TEST_URI)
if (reachable) {
  // The tests and scripts live in the main database.
  await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500 })
}

const { getBiConnection, disconnectBiDB } = await import('@server/db/biConnection.js')
const { linkOlderReviewsToTests } = await import('../linkOlderReviewsToTests.js')
const { getMetricsRepository } = await import('@server/infrastructure/bi/index.js')

/** The rules startup passes in. */
const rules: ReviewMatchRules = {
  testTitlesOf: code => testDeclarations(code).map(d => d.title).filter(Boolean),
  reviewedTestOf: (name, tests) => reviewedTestOf(name, tests).testCaseId,
}

afterAll(async () => {
  if (!reachable) return
  await getBiConnection().db!.dropDatabase()
  await disconnectBiDB()
  await mongoose.connection.db!.dropDatabase()
  await mongoose.disconnect()
})

const bi = () => getBiConnection().db!
const main = () => mongoose.connection.db!

function test(id: string, name: string, extra: Record<string, unknown> = {}) {
  return { _id: id, workspaceId: WS, variantId: VAR, name, createdAt: new Date(), ...extra }
}
function script(testCaseId: string, code: string) {
  return { _id: `s-${testCaseId}`, workspaceId: WS, applicationId: 'app-link', variantId: VAR, testCaseId, name: 'x', scriptCode: code, hash: `h-${testCaseId}` }
}
function writtenRow(id: string, runId: string, testName: string, score: number, extra: Record<string, unknown> = {}) {
  return {
    _id: id, runId, workspaceId: WS, variantId: VAR, testName, createdAt: new Date('2026-07-30T10:00:00Z'),
    behaviorCorrectness: score, evidence: { behaviorEvidence: `scored ${score}` }, ...extra,
  }
}

beforeEach(async () => {
  if (!reachable) return
  for (const c of ['runPlanScore', 'runScore', 'runHealScore']) await bi().collection(c).deleteMany({})
  for (const c of ['testcases', 'testscripts']) await main().collection(c).deleteMany({})
  await main().collection('testcases').insertMany([
    test('tc-pay', 'Pay with a card'),
    test('tc-cart', 'Cart totals'),
    test('tc-a', 'Shared name'),
    test('tc-b', 'Shared name'),
    // Another variant's test of the same name never matches.
    { ...test('tc-other', 'Pay with a card'), variantId: 'var-other' },
  ] as never)
  await main().collection('testscripts').insertMany([
    script('tc-pay', "test('Pay with a card', async () => {})"),
    // Two blocks; the second's title is not the test's name.
    script('tc-cart', "test('Cart totals', async () => {})\ntest('Cart shows tax', async () => {})"),
  ] as never)
})

describe.skipIf(!reachable)('linkOlderReviewsToTests (real Mongo)', () => {
  it('links each row that matches exactly one test, and leaves the rest alone', async () => {
    await bi().collection('runPlanScore').insertOne({
      _id: 'plan-1', runId: 'run-p', workspaceId: WS, variantId: VAR, createdAt: new Date('2026-07-30T09:00:00Z'),
      tests: [
        { testName: 'Pay with a card', oracleQuality: 3, evidence: { strongestExpect: 'e' } },
        { testName: 'Shared name', oracleQuality: 2, evidence: { strongestExpect: 'e' } },
        { testName: 'Nobody', oracleQuality: 2, evidence: { strongestExpect: 'e' } },
        { testName: 'Cart totals', testCaseId: 'tc-cart', oracleQuality: 4, evidence: { strongestExpect: 'e' } },
      ],
    } as never)
    await bi().collection('runScore').insertMany([
      writtenRow('w-name', 'run-1', 'Pay with a card', 3),
      writtenRow('w-title', 'run-2', 'Cart shows tax', 1),
      // Both by name and by title: one test, counted once.
      writtenRow('w-both', 'run-2', 'Cart totals', 4, { testCaseId: null }),
      writtenRow('w-shared', 'run-3', 'Shared name', 2),
      writtenRow('w-none', 'run-3', 'Nobody', 2, { testCaseId: '' }),
      writtenRow('w-novariant', 'run-4', 'Pay with a card', 2, { variantId: undefined }),
      writtenRow('w-linked', 'run-5', 'Pay with a card', 2, { testCaseId: 'tc-already' }),
    ] as never)
    await bi().collection('runHealScore').insertOne({
      _id: 'h-1', runId: 'run-h', workspaceId: WS, variantId: VAR, testName: 'Cart totals', createdAt: new Date('2026-07-29T10:00:00Z'),
      oraclePreservation: 3, evidence: { oracleEvidence: 'kept' },
    } as never)

    const result = await linkOlderReviewsToTests(rules)
    expect(result).toEqual({ plans: 1, written: 3, repairs: 1 })

    const plan = await bi().collection('runPlanScore').findOne({ _id: 'plan-1' as never })
    expect(plan!.tests.map((t: { testCaseId?: string }) => t.testCaseId)).toEqual(['tc-pay', undefined, undefined, 'tc-cart'])
    const linked = Object.fromEntries((await bi().collection('runScore').find().toArray()).map(r => [r._id, r.testCaseId]))
    expect(linked).toEqual({
      'w-name': 'tc-pay', 'w-title': 'tc-cart', 'w-both': 'tc-cart',
      'w-shared': undefined, 'w-none': '', 'w-novariant': undefined, 'w-linked': 'tc-already',
    })
    expect((await bi().collection('runHealScore').findOne({ _id: 'h-1' as never }))!.testCaseId).toBe('tc-cart')

    // A second start against the same data writes nothing.
    expect(await linkOlderReviewsToTests(rules)).toEqual({ plans: 0, written: 0, repairs: 0 })
  })

  it('skips a name two rows of one plan review share', async () => {
    await bi().collection('runPlanScore').insertOne({
      _id: 'plan-2', runId: 'run-p2', workspaceId: WS, variantId: VAR, createdAt: new Date(),
      tests: [{ testName: 'Pay with a card', oracleQuality: 1 }, { testName: 'Pay with a card', oracleQuality: 4 }],
    } as never)
    expect((await linkOlderReviewsToTests(rules)).plans).toBe(0)
  })

  it('reads the linked reviews back as the badges do: the newest, with every block and its lowest score', async () => {
    await bi().collection('runPlanScore').insertOne({
      _id: 'plan-3', runId: 'run-p3', workspaceId: WS, variantId: VAR, createdAt: new Date('2026-07-30T09:00:00Z'),
      tests: [{ testName: 'Cart totals', oracleQuality: 2, evidence: { strongestExpect: 'e' } }, { testName: 'Shared name', oracleQuality: 0, evidence: { strongestExpect: 'e' } }],
    } as never)
    await bi().collection('runScore').insertMany([
      writtenRow('old-1', 'run-old', 'Cart totals', 4, { createdAt: new Date('2026-07-01T10:00:00Z') }),
      writtenRow('new-1', 'run-new', 'Cart totals', 4),
      writtenRow('new-2', 'run-new', 'Cart shows tax', 1),
    ] as never)
    await linkOlderReviewsToTests(rules)
    const got = (await getMetricsRepository().findReviewsForTests({ workspaceId: WS, variantId: VAR, testCaseIds: ['tc-cart'] })).get('tc-cart')
    expect(got?.plan?.row.oracleQuality).toBe(2)
    expect(got?.script?.runId).toBe('run-new')
    const scores = (got?.script?.rows as Array<{ behaviorCorrectness: number }>).map(r => r.behaviorCorrectness)
    expect(scores.sort()).toEqual([1, 4])
  })

  it('links a history longer than one batch, every row once', async () => {
    const rows = Array.from({ length: 1201 }, (_, i) => writtenRow(`many-${i}`, `run-many-${i}`, 'Pay with a card', 3))
    await bi().collection('runScore').insertMany(rows as never)
    expect((await linkOlderReviewsToTests(rules)).written).toBe(1201)
    expect(await bi().collection('runScore').countDocuments({ testCaseId: 'tc-pay' })).toBe(1201)
  })

  it('writes and logs nothing with nothing to link', async () => {
    const logs: string[] = []
    expect(await linkOlderReviewsToTests(rules, (_l, m) => logs.push(m))).toEqual({ plans: 0, written: 0, repairs: 0 })
    expect(logs).toEqual([])
  })
})
