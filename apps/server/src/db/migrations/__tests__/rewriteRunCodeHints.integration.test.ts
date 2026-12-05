/**
 * The start-up pass that brings saved run-code hints up to date, against
 * real Mongo: a fresh database, one holding the old hint texts, and a
 * second run.
 *
 * Real Mongoose, not a mocked model: the pass is a query on exact text,
 * and a mock would test the mock's filter. Skipped when Mongo is
 * unreachable, like the other integration suites.
 */
import { describe, it, expect, beforeEach, beforeAll, afterAll } from 'vitest'
import mongoose from 'mongoose'
import { Hint } from '@server/db/models/Hint.js'
import { RUN_CODE_EXPECT_HINT, RUN_CODE_STATEMENTS_HINT } from '@server/domain/hints/patternMatcher.js'
import { OLD_RUN_CODE_HINTS, RETIRED_RUN_CODE_HINT_REASON, rewriteRunCodeHints } from '../rewriteRunCodeHints.js'

const TEST_DB = 'ottotester-rewrite-run-code-hints-integration'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500 })
    return true
  } catch {
    try { await mongoose.disconnect() } catch { /* ignore */ }
    return false
  }
}
const mongoReachable = await probeMongo()

beforeAll(async () => {
  if (mongoReachable && mongoose.connection.readyState !== 1) {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500 })
  }
})

afterAll(async () => {
  if (mongoose.connection.readyState === 1) {
    await mongoose.connection.dropDatabase()
    await mongoose.disconnect()
  }
})

/** A saved hint with the given text, as the extractor saves a catalog match. */
async function savedHint(id: string, pattern: string, over: Record<string, unknown> = {}): Promise<string> {
  await Hint.create({
    _id: id,
    workspaceId: 'ws1',
    applicationId: 'app1',
    variantId: 'v1',
    category: 'syntax',
    source: 'failure-analysis',
    pattern,
    sourceRunId: 'run1',
    confirmationCount: 1,
    active: true,
    ...over,
  })
  return id
}
const read = (id: string) => Hint.findOne({ _id: id }).lean()

beforeEach(async () => {
  await Hint.deleteMany({})
})

describe.skipIf(!mongoReachable)('rewriteRunCodeHints', () => {
  it('does nothing on a database with none of the old hints', async () => {
    const other = await savedHint('h-other', 'Use the Search button\'s accessible name')
    expect(await rewriteRunCodeHints()).toEqual({ rewritten: 0, retired: 0 })
    expect((await read(other))?.pattern).toBe('Use the Search button\'s accessible name')
  })

  it('rewrites the two kept hints, retires the removed one, and leaves edited and deleted hints alone', async () => {
    const statements = await savedHint('h-statements', OLD_RUN_CODE_HINTS.statements)
    const expectHint = await savedHint('h-expect', OLD_RUN_CODE_HINTS.expect, { variantId: 'v2' })
    const topLevel = await savedHint('h-await', OLD_RUN_CODE_HINTS.topLevelAwait)
    const edited = await savedHint('h-edited', `${OLD_RUN_CODE_HINTS.statements} (our team's note)`)
    const deletedAt = new Date('2026-01-01T00:00:00Z')
    const deleted = await savedHint('h-deleted', OLD_RUN_CODE_HINTS.statements, { active: false, deletedAt })

    const logs: string[] = []
    expect(await rewriteRunCodeHints((_l, m) => logs.push(m))).toEqual({ rewritten: 2, retired: 1 })
    expect(logs).toEqual(['2 hint(s) rewritten, 1 retired'])

    expect(await read(statements)).toMatchObject({ pattern: RUN_CODE_STATEMENTS_HINT, active: true, pendingEmbed: true })
    expect(await read(expectHint)).toMatchObject({ pattern: RUN_CODE_EXPECT_HINT, active: true, pendingEmbed: true })
    const retired = await read(topLevel)
    expect(retired).toMatchObject({ pattern: OLD_RUN_CODE_HINTS.topLevelAwait, active: false, deactivationReason: RETIRED_RUN_CODE_HINT_REASON })
    expect(retired?.deletedAt).toBeInstanceOf(Date)
    expect((await read(edited))?.pattern).toBe(`${OLD_RUN_CODE_HINTS.statements} (our team's note)`)
    expect(await read(deleted)).toMatchObject({ pattern: OLD_RUN_CODE_HINTS.statements, deletedAt })
  })

  it('changes nothing on a second run', async () => {
    const statements = await savedHint('h-statements', OLD_RUN_CODE_HINTS.statements)
    const topLevel = await savedHint('h-await', OLD_RUN_CODE_HINTS.topLevelAwait)
    await rewriteRunCodeHints()
    const before = [await read(statements), await read(topLevel)]

    const logs: string[] = []
    expect(await rewriteRunCodeHints((_l, m) => logs.push(m))).toEqual({ rewritten: 0, retired: 0 })
    expect(logs).toEqual([])
    expect([await read(statements), await read(topLevel)]).toEqual(before)
  })
})
