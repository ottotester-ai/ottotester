/**
 * The startup repair of links between a test and a Test Data Set, against
 * real MongoDB: what it must never do is throw on the data it repairs, and
 * that throw came from a real unique index. With the models mocked, this
 * step's own tests passed while one hand-made link kept a server down.
 *
 * Links are written straight to the collection, since a link without its
 * test's id can't be saved through the model any more.
 *
 * Probe-and-skip on local Mongo (27018); runs in CI.
 */
import mongoose from 'mongoose'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const TEST_URI = 'mongodb://localhost:27018/ottotester-link-repair-test'

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500, autoIndex: false })
    return true
  } catch {
    try { await mongoose.disconnect() } catch { /* ignore */ }
    return false
  }
}
const reachable = await probeMongo()

vi.mock('@server/infrastructure/git/appRepo.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), keepTestDataCurrent: vi.fn() }))

const { DataBinding, TEST_LINK_INDEX } = await import('@server/db/models/DataBinding.js')
const { backfillDataBindingTestCaseId } = await import('../backfillDataBindingTestCaseId.js')
const { createBinding, findByTestCaseId } = await import('@server/domain/dataBindings/index.js')

const WS = 'ws-1'
const db = () => mongoose.connection.db!
const links = () => db().collection<Record<string, unknown> & { _id: string }>('databindings')
const day = (n: number) => new Date(Date.UTC(2026, 10, n))

/** The fields of a link that are a person's work or say what it reads. */
interface Row { _id: string; scriptId: string; testCaseId?: string | null; setId: string | null; fieldMappings: Record<string, string>; consumption: string; wasOrphaned: boolean; archived: boolean; createdAt: Date; updatedAt: Date }

function link(_id: string, over: Partial<Row> = {}): Row & { workspaceId: string; overrides: object; pendingDiff: null; __v: number } {
  return {
    _id, workspaceId: WS, scriptId: 'script-1', setId: `set-of-${_id}`, fieldMappings: { email: 'Email' }, overrides: {},
    consumption: 'single-use', wasOrphaned: false, archived: false, pendingDiff: null, createdAt: day(1), updatedAt: day(1), __v: 0, ...over,
  }
}

async function save(...rows: Row[]): Promise<void> {
  await links().insertMany(rows as never)
}
const read = async (id: string) => (await links().findOne({ _id: id })) as unknown as Row | null

/** A test and its script, the script named after the test unless given. */
async function test(id: string, scriptId: string, workspaceId = WS): Promise<void> {
  await db().collection('testcases').insertOne({ _id: id as never, workspaceId, name: id })
  await db().collection('testscripts').insertOne({ _id: scriptId as never, workspaceId, testCaseId: id })
}

const indexNames = async () => (await links().indexes()).map(i => i.name).sort()
/** The index as every install has it today. */
const oldIndex = () => links().createIndex({ testCaseId: 1 }, { unique: true, sparse: true, name: 'testCaseId_1' })

async function repair() {
  const lines: string[] = []
  const result = await backfillDataBindingTestCaseId((_level, msg) => lines.push(msg))
  return { result, lines }
}

beforeEach(async () => {
  if (!reachable) return
  await db().dropDatabase()
  await test('tc-1', 'script-1')
  await test('tc-2', 'script-2')
})

afterAll(async () => {
  if (!reachable) return
  await db().dropDatabase()
  await mongoose.disconnect()
})

describe.skipIf(!reachable)('repairing links at startup', () => {
  it('gives a link the id of the test its script belongs to, and changes nothing else on it', async () => {
    await oldIndex()
    const before = link('by-hand', { testCaseId: null })
    await save(before)

    const { result } = await repair()

    expect(await read('by-hand')).toEqual({ ...before, testCaseId: 'tc-1' })
    expect(result).toMatchObject({ bindingsChecked: 1, bindingsBackfilled: 1, bindingsSetAside: 0, testsFailed: 0 })
    expect((await findByTestCaseId(WS, 'tc-1'))?._id).toBe('by-hand')
  })

  it('keeps the link runs read when a test has two, and sets the other aside with everything on it', async () => {
    // What a hand-made link and the next write of its test leave. The
    // startup step used to throw here, and the server never came up.
    await oldIndex()
    const read1 = link('runs-read-this', { testCaseId: 'tc-1', createdAt: day(2) })
    const byHand = link('by-hand', { testCaseId: null })
    await save(byHand, read1)
    await db().collection('testdatasets').insertMany([{ _id: 'set-of-by-hand' as never, rows: [{ id: 'r', values: { Email: 'a@b.c' } }] }, { _id: 'set-of-runs-read-this' as never, rows: [] }])
    const setsBefore = await db().collection('testdatasets').find({}).toArray()

    const { result, lines } = await repair()

    expect(await read('runs-read-this')).toEqual(read1)
    const { testCaseId: _none, ...rest } = byHand
    expect(await read('by-hand')).toEqual({ ...rest, archived: true })
    expect(await db().collection('testdatasets').find({}).toArray()).toEqual(setsBefore)
    expect(result).toMatchObject({ bindingsBackfilled: 0, bindingsSetAside: 1, testsFailed: 0, indexReady: true })
    expect(lines).toContain('Test tc-1 had 2 Test Data links: kept runs-read-this, set aside by-hand.')
  })

  it('gives the id to the other link when the one that has it is read by no run', async () => {
    await oldIndex()
    const detached = link('detached', { testCaseId: 'tc-1', setId: null, wasOrphaned: true, createdAt: day(5) })
    await save(detached, link('by-hand', { testCaseId: null }))

    await repair()

    expect(await read('by-hand')).toMatchObject({ testCaseId: 'tc-1', archived: false, setId: 'set-of-by-hand' })
    const { testCaseId: _had, ...rest } = detached
    expect(await read('detached')).toEqual({ ...rest, archived: true })
  })

  it('keeps the link that has the id when a run would read neither', async () => {
    await oldIndex()
    await save(
      link('detached', { testCaseId: 'tc-1', setId: null, wasOrphaned: true }),
      link('by-hand', { testCaseId: null, setId: null, wasOrphaned: true, createdAt: day(5) }),
    )
    await repair()
    expect(await read('detached')).toMatchObject({ testCaseId: 'tc-1', archived: false })
    expect(await read('by-hand')).toMatchObject({ archived: true })
  })

  it('of two links without an id, keeps the newest a run would read', async () => {
    await save(
      link('older', { testCaseId: null, createdAt: day(1) }),
      link('newer', { createdAt: day(3) }),
      link('newest-detached', { setId: null, wasOrphaned: true, createdAt: day(9) }),
    )
    const { result } = await repair()
    expect(await read('newer')).toMatchObject({ testCaseId: 'tc-1', archived: false })
    for (const id of ['older', 'newest-detached']) {
      expect(await read(id)).toMatchObject({ archived: true })
      expect(await read(id)).not.toHaveProperty('testCaseId')
    }
    expect(result).toMatchObject({ bindingsBackfilled: 1, bindingsSetAside: 2 })
  })

  it('leaves a link whose script has no test as it is, its stored null apart', async () => {
    const noScript = link('no-script', { testCaseId: null, scriptId: 'gone' })
    const noTest = link('no-test', { testCaseId: null, scriptId: 'script-3' })
    // A test of another workspace, named by a script of this one or not.
    const elsewhere = link('elsewhere', { testCaseId: null, scriptId: 'script-9' })
    const foreignTest = link('foreign-test', { testCaseId: null, scriptId: 'script-4' })
    // A script of another workspace that names this one's test.
    const foreignScript = link('foreign-script', { testCaseId: null, scriptId: 'script-5' })
    await db().collection('testscripts').insertMany([
      { _id: 'script-3' as never, workspaceId: WS, testCaseId: 'tc-deleted' },
      { _id: 'script-4' as never, workspaceId: WS, testCaseId: 'tc-9' },
      { _id: 'script-5' as never, workspaceId: 'ws-2', testCaseId: 'tc-1' },
    ])
    await test('tc-9', 'script-9', 'ws-2')
    const rows = [noScript, noTest, elsewhere, foreignTest, foreignScript]
    await save(...rows)

    const { result, lines } = await repair()

    for (const row of rows) {
      const { testCaseId: _null, ...rest } = row
      expect(await read(row._id)).toEqual(rest)
    }
    expect(result).toMatchObject({ bindingsChecked: 5, bindingsUnresolved: 5, bindingsBackfilled: 0, bindingsSetAside: 0, indexReady: true })
    // Said at every start, since nothing repairs them.
    expect(lines.join()).toContain('5 with no test')
    expect((await repair()).lines.join()).toContain('5 with no test')
  })

  it('never gives an archived link an id again, so a new link for the test can be made', async () => {
    await oldIndex()
    await save(link('kept', { testCaseId: 'tc-1' }), link('by-hand', { testCaseId: null }))
    await repair()
    await links().deleteOne({ _id: 'kept' })

    const { result } = await repair()

    expect(result.bindingsChecked).toBe(0)
    expect(await read('by-hand')).toMatchObject({ archived: true })
    expect(await read('by-hand')).not.toHaveProperty('testCaseId')
    const made = await createBinding({ workspaceId: WS, scriptId: 'script-1', testCaseId: 'tc-1', setId: 'set-new' })
    expect(made.ok).toBe(true)
  })

  it('swaps the index for one that covers real ids only, and starting again changes nothing', async () => {
    await oldIndex()
    await links().createIndex({ scriptId: 1 }, { name: 'scriptId_1' })
    await save(link('a', { testCaseId: 'tc-1' }), link('b', { testCaseId: null, scriptId: 'script-2' }))
    const first = await repair()
    expect(first.result.indexesDropped).toEqual(['testCaseId_1'])
    const names = await indexNames()
    expect(names).toContain(TEST_LINK_INDEX)
    expect(names).toContain('scriptId_1')
    expect(names).not.toContain('testCaseId_1')
    // Any number without an id; one per test with one.
    await save(link('n1'), link('n2'), link('n3', { testCaseId: null }), link('n4', { testCaseId: null }))
    await expect(links().insertOne(link('second', { testCaseId: 'tc-1' }) as never)).rejects.toMatchObject({ code: 11000 })
    await links().deleteMany({ _id: { $in: ['n1', 'n2', 'n3', 'n4'] } })

    const rows = await links().find({}).sort({ _id: 1 }).toArray()
    const again = await repair()
    expect(again.result).toMatchObject({ bindingsChecked: 0, bindingsBackfilled: 0, bindingsSetAside: 0, indexesDropped: [], indexReady: true })
    expect(again.lines).toEqual([])
    expect(await links().find({}).sort({ _id: 1 }).toArray()).toEqual(rows)
    expect(await indexNames()).toEqual(names)
  })

  it('drops the unique index on the script, from before links were keyed by test, and leaves the plain one there', async () => {
    await links().createIndex({ scriptId: 1 }, { unique: true, name: 'scriptId_1' })
    const { result } = await repair()
    expect(result.indexesDropped).toEqual(['scriptId_1'])
    expect((await links().indexes()).find(i => i.name === 'scriptId_1')?.unique).toBeFalsy()
    expect(await indexNames()).toContain('scriptId_1')
  })

  it('builds the index where no link has ever been saved', async () => {
    const { result } = await repair()
    expect(result).toMatchObject({ bindingsChecked: 0, indexReady: true, indexesDropped: [] })
    expect(await indexNames()).toContain(TEST_LINK_INDEX)
  })

  it('logs an index it cannot build, keeps the old one and goes on', async () => {
    // Two links with one real id, which no index refused.
    await save(link('a', { testCaseId: 'tc-1' }), link('b', { testCaseId: 'tc-1' }), link('c', { testCaseId: null, scriptId: 'script-2' }))
    const { result, lines } = await repair()
    expect(result).toMatchObject({ indexReady: false, bindingsBackfilled: 1 })
    expect(await read('c')).toMatchObject({ testCaseId: 'tc-2' })
    expect(lines).toContain('Could not build the index that holds a test to one Test Data link: database error 11000. The next start tries again.')
  })

  it('logs a test whose link appears while it runs, repairs the others, and repairs that one at the next start', async () => {
    await oldIndex()
    await save(link('arrived-meanwhile', { testCaseId: 'tc-1' }), link('by-hand', { testCaseId: null }))
    await links().insertOne(link('other', { scriptId: 'script-2' }) as never)
    // The look for the test's link finds none, as it would a moment before
    // the link was made.
    const look = vi.spyOn(DataBinding, 'findOne').mockReturnValueOnce({ lean: () => Promise.resolve(null) } as never)
    const { result, lines } = await repair()
    look.mockRestore()

    expect(result).toMatchObject({ testsFailed: 1, bindingsBackfilled: 1, indexReady: true })
    expect(await read('other')).toMatchObject({ testCaseId: 'tc-2' })
    expect(lines).toContain('Could not repair the Test Data links of test tc-1: database error 11000. The next start tries again.')
    // Neither the message nor the log quotes what the database does.
    expect(lines.join('\n')).not.toContain('E11000')

    expect((await repair()).result).toMatchObject({ testsFailed: 0, bindingsSetAside: 1 })
    expect(await read('arrived-meanwhile')).toMatchObject({ testCaseId: 'tc-1' })
  })
})
