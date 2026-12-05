/**
 * The unadopted-generator sweep.
 *
 * Removes the notes the generator filed itself and nothing ever used.
 * Three things about it fail silently, so those are what this covers:
 *
 * **The survivor rule.** A generator note that WAS adopted has evidence
 * behind it and must live. Getting this backwards removes the 23 notes
 * in the corpus that demonstrably work while leaving the 594 that do
 * not, and every count in the report still looks plausible.
 *
 * **Who is in scope.** Only `source: 'generator'`, which is written by
 * exactly one path, since deleted. `generated-script` is the
 * analyzer reading a finished script and is a different provenance;
 * mapping one onto the other is the mistake the boot backfill
 * deliberately avoids, and if it ever happened this suite is what would
 * notice.
 *
 * **Idempotency.** The second run must find nothing. It does because
 * the first flipped `active`, which is a property of the filter rather
 * than of a cursor, and a filter is easy to widen without thinking.
 *
 * Real Mongoose against the local Mongo on port 27018, not an in-memory
 * one: the sweep is a query plus a repository call, and mocking the
 * model would test the mock's filter rather than the real one. That is
 * the whole risk here. Skipped when Mongo is unreachable, matching the
 * other integration suites.
 */
import { describe, it, expect, beforeEach, beforeAll, afterAll } from 'vitest'
import mongoose from 'mongoose'
import { Hint } from '@server/db/models/Hint.js'
import {
  sweepUnadoptedGeneratorHints,
  UNADOPTED_GENERATOR_REASON,
} from '@server/scripts/cleanupHints.js'

const TEST_DB = 'ottotester-corpus-sweep-integration'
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
if (!mongoReachable) {
  // eslint-disable-next-line no-console
  console.warn(`[cleanupHints.corpusSweep] Mongo not reachable at ${TEST_URI} — skipping`)
}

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

let seq = 0

/** A stored note, with only the fields the sweep reads set meaningfully. */
async function makeHint(over: Partial<Record<string, unknown>> = {}) {
  seq += 1
  return Hint.create({
    _id: `h-${seq}`,
    workspaceId: 'ws1',
    applicationId: 'app1',
    variantId: 'v1',
    category: 'selector',
    source: 'generator',
    pattern: `pattern ${seq}`,
    sourceRunId: 'run1',
    confirmationCount: 1,
    active: true,
    ...over,
  })
}

beforeEach(async () => {
  await Hint.deleteMany({})
  // Reset so ids are predictable per test; the assertions name `h-1`.
  seq = 0
})

describe.skipIf(!mongoReachable)('which notes the sweep removes', () => {
  it('removes a generator note nothing ever adopted', async () => {
    await makeHint({ adoptedCount: 0 })
    const report = await sweepUnadoptedGeneratorHints(true)

    expect(report).toMatchObject({ examined: 1, removed: 1, survivedByAdoption: 0 })
    const after = await Hint.findOne({ _id: 'h-1' }).lean()
    expect(after?.active).toBe(false)
  })

  it('keeps a generator note that was adopted at least once', async () => {
    // Adoption, not effectiveness. Only 9 of the 23 survivors in the
    // real corpus were ever effective; testing on that would cut to
    // single digits.
    await makeHint({ adoptedCount: 1, effectiveCount: 0 })
    const report = await sweepUnadoptedGeneratorHints(true)

    expect(report).toMatchObject({ examined: 1, removed: 0, survivedByAdoption: 1 })
    expect((await Hint.findOne({ _id: 'h-1' }).lean())?.active).toBe(true)
  })

  it('treats a missing adoption count as never adopted', async () => {
    // Rows predating the counter carry no field at all, and `undefined`
    // must not read as "has adoption".
    await makeHint({})
    const report = await sweepUnadoptedGeneratorHints(true)
    expect(report.removed).toBe(1)
  })

  it('records a reason that says why', async () => {
    await makeHint({ adoptedCount: 0 })
    await sweepUnadoptedGeneratorHints(true)
    const after = await Hint.findOne({ _id: 'h-1' }).lean()
    expect(after?.deactivationReason).toBe(UNADOPTED_GENERATOR_REASON)
  })
})

describe.skipIf(!mongoReachable)('what the sweep must never touch', () => {
  it('leaves analyzer and healer notes alone, unadopted or not', async () => {
    await makeHint({ source: 'analyzer', adoptedCount: 0 })
    await makeHint({ source: 'healer', adoptedCount: 0 })
    await makeHint({ source: 'heal-analysis', adoptedCount: 0 })

    const report = await sweepUnadoptedGeneratorHints(true)
    expect(report).toMatchObject({ examined: 0, removed: 0 })
    expect(await Hint.countDocuments({ active: true })).toBe(3)
  })

  it('leaves notes the analyzer wrote from a generated script alone', async () => {
    // `generated-script` is the analyzer deciding, which is a different
    // provenance from a `generator` row and is judged. A brand-new one
    // with no adoption yet must survive; it has not had a turn.
    await makeHint({ source: 'generated-script', adoptedCount: 0 })
    const report = await sweepUnadoptedGeneratorHints(true)

    expect(report).toMatchObject({ examined: 0, removed: 0 })
    expect((await Hint.findOne({ _id: 'h-1' }).lean())?.active).toBe(true)
  })

  it('removes nothing for its category', async () => {
    // The `structure` sweep was dropped: the category turned out to
    // hold real lessons, and it is barred for new writes only. An
    // adopted `structure` note survives like any other.
    await makeHint({ category: 'structure', source: 'analyzer', adoptedCount: 0 })
    await makeHint({ category: 'structure', adoptedCount: 2 })

    const report = await sweepUnadoptedGeneratorHints(true)
    expect(report.removed).toBe(0)
    expect(await Hint.countDocuments({ active: true })).toBe(2)
  })

  it('leaves already-inactive and tombstoned notes out of the count', async () => {
    await makeHint({ active: false, adoptedCount: 0 })
    await makeHint({ deletedAt: new Date(), active: false, adoptedCount: 0 })
    const report = await sweepUnadoptedGeneratorHints(true)
    expect(report).toMatchObject({ examined: 0, removed: 0 })
  })
})

describe.skipIf(!mongoReachable)('running it twice', () => {
  it('removes nothing the second time and reports zero', async () => {
    await makeHint({ adoptedCount: 0 })
    await makeHint({ adoptedCount: 0 })

    const first = await sweepUnadoptedGeneratorHints(true)
    expect(first.removed).toBe(2)

    const second = await sweepUnadoptedGeneratorHints(true)
    expect(second).toMatchObject({ examined: 0, removed: 0, survivedByAdoption: 0 })
  })
})

describe.skipIf(!mongoReachable)('dry run', () => {
  it('reports what it would do and writes nothing', async () => {
    await makeHint({ adoptedCount: 0 })
    const report = await sweepUnadoptedGeneratorHints(false)

    expect(report.removed).toBe(1)
    expect((await Hint.findOne({ _id: 'h-1' }).lean())?.active).toBe(true)
  })
})

/**
 * The cutoff, for databases whose migration merged the two provenances.
 *
 * An earlier version of the boot backfill mapped `generator` onto
 * `generated-script`. On a database that booted it, the generator's
 * unjudged notes and the analyzer's judged ones share one value and
 * nothing stored tells them apart. `--before` is the only remaining
 * discriminator: a row older than the moment the analyzer's path went
 * live can only be a legacy generator write.
 *
 * This is not hypothetical. It happened on the development database
 * between that backfill merging and this sweep being written.
 */
describe.skipIf(!mongoReachable)('the cutoff for merged databases', () => {
  const CUTOFF = new Date('2026-08-23T00:00:00Z')
  const OLDER = new Date('2026-08-20T00:00:00Z')
  const NEWER = new Date('2026-08-25T00:00:00Z')

  it('takes generated-script notes older than the cutoff', async () => {
    await makeHint({ source: 'generated-script', adoptedCount: 0, createdAt: OLDER })
    const report = await sweepUnadoptedGeneratorHints(true, CUTOFF)
    expect(report).toMatchObject({ examined: 1, removed: 1 })
  })

  it('leaves generated-script notes newer than the cutoff', async () => {
    // The analyzer's own output, written after the path went live. New
    // and unadopted is not evidence of anything; it has not had a turn.
    await makeHint({ source: 'generated-script', adoptedCount: 0, createdAt: NEWER })
    const report = await sweepUnadoptedGeneratorHints(true, CUTOFF)
    expect(report).toMatchObject({ examined: 0, removed: 0 })
    expect((await Hint.findOne({ _id: 'h-1' }).lean())?.active).toBe(true)
  })

  it('still honors adoption inside the cutoff', async () => {
    await makeHint({ source: 'generated-script', adoptedCount: 3, createdAt: OLDER })
    const report = await sweepUnadoptedGeneratorHints(true, CUTOFF)
    expect(report).toMatchObject({ examined: 1, removed: 0, survivedByAdoption: 1 })
  })

  it('reports that a cutoff is needed rather than a false zero', async () => {
    // Without this, a merged database reports "removed 0" and the
    // operator believes the sweep ran and found nothing to do.
    await makeHint({ source: 'generated-script', adoptedCount: 0, createdAt: OLDER })
    const report = await sweepUnadoptedGeneratorHints(true, undefined)
    expect(report).toMatchObject({ examined: 0, removed: 0, needsCutoff: 1 })
  })

  it('says nothing about a cutoff when the corpus is genuinely clean', async () => {
    await makeHint({ source: 'analyzer', adoptedCount: 0 })
    const report = await sweepUnadoptedGeneratorHints(true, undefined)
    expect(report.examined).toBe(0)
    expect(report.needsCutoff).toBeUndefined()
  })
})

describe.skipIf(!mongoReachable)('the needs-a-cutoff guard does not cry wolf', () => {
  it('stays quiet once the sweep has run here', async () => {
    // After a sweep, `examined` is legitimately 0 forever: the legacy
    // rows are inactive and only the analyzer's own output remains
    // active. Without this, every later run would tell the operator the
    // database might be un-swept.
    await makeHint({ adoptedCount: 0 })
    const first = await sweepUnadoptedGeneratorHints(true)
    expect(first.removed).toBe(1)

    await makeHint({ source: 'generated-script', adoptedCount: 0 })
    const second = await sweepUnadoptedGeneratorHints(true)
    expect(second.examined).toBe(0)
    expect(second.needsCutoff).toBeUndefined()
  })
})
