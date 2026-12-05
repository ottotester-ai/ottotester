/**
 * Real-Mongoose integration test for a person's edit to a test,
 * `applyEdit`: a material step change on a written test sets it back to
 * 'planned' so the next run that writes tests replaces the script, unless
 * the same save sends script text, which wins.
 *
 * Real Mongo because the rule reads the saved steps and writes the status
 * with schema validators on, which a mocked model cannot check.
 *
 * Skip-when-unreachable: probe Mongo at the dev port (27018) at file load;
 * CI brings the container up, host-side runs without Mongo skip cleanly.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@server/infrastructure/git/appRepo.js', () => ({
  upsertCanonicalOnMain: vi.fn(async () => ({ committed: true })),
  syncApplicationToMain: vi.fn(async () => ({ committed: true })),
  removeCanonicalFromMain: vi.fn(),
}))

const WS = 'ws-apply-edit'
const TEST_DB = 'ottotester-apply-edit-integration-test'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500, autoIndex: false })
    return true
  } catch {
    try { await mongoose.disconnect() } catch { /* ignore */ }
    return false
  }
}

const mongoReachable = await probeMongo()

let testCaseRepo: typeof import('../caseRepository.js').testCaseRepo

beforeAll(async () => {
  if (!mongoReachable) return
  await mongoose.connection.db!.dropDatabase()
  ;({ testCaseRepo } = await import('../caseRepository.js'))
})

afterAll(async () => {
  if (!mongoReachable) return
  await mongoose.connection.db!.dropDatabase()
  await mongoose.disconnect()
})

beforeEach(async () => {
  if (!mongoReachable) return
  await mongoose.connection.db!.collection('testcases').deleteMany({})
})

const cases = () => mongoose.connection.db!.collection('testcases')
const STEPS = [
  { perform: 'Click Preview for US-10000000-B2', expect: [{ kind: 'visible', target: 'the document viewer', value: true }], schemaVersion: 2 },
]

async function writtenTest(status = 'scripted', extra: Record<string, unknown> = {}) {
  await cases().insertOne({
    _id: 'tc-1' as never, workspaceId: WS, applicationId: 'app-1', variantId: 'v-1',
    name: 'Open a result', type: 'test', status, mcpSteps: STEPS, testScriptId: 's-1', updatedAt: new Date(),
    ...extra,
  })
}
const CHANGED = [{ perform: 'Click the Open text link', expect: [], schemaVersion: 2 }]
const status = async () => (await cases().findOne({ _id: 'tc-1' as never }))?.status

describe.skipIf(!mongoReachable)('applyEdit', () => {
  it('sets a written test back to planned when its steps change', async () => {
    await writtenTest()
    const changed = [{ perform: 'Click Preview for US-10000000-B2', expect: [{ kind: 'visible', target: 'the first-page image', value: true }], schemaVersion: 2 }]
    expect(await testCaseRepo.applyEdit('tc-1', WS, { mcpSteps: changed as never }, { scriptSent: false }))
      .toEqual({ rewriteScript: true })
    expect(await status()).toBe('planned')
    expect((await cases().findOne({ _id: 'tc-1' as never }))?.mcpSteps[0].expect[0].target).toBe('the first-page image')
  })

  it('leaves the status alone when the steps are unchanged, or only the name changes', async () => {
    await writtenTest()
    expect(await testCaseRepo.applyEdit('tc-1', WS, { name: 'Renamed', mcpSteps: STEPS as never }, { scriptSent: false }))
      .toEqual({ rewriteScript: false })
    expect(await status()).toBe('scripted')
    expect((await cases().findOne({ _id: 'tc-1' as never }))?.name).toBe('Renamed')
  })

  it('keeps the status when the same save sends script text, which wins', async () => {
    await writtenTest()
    const changed = [{ perform: 'Click the Open text link', expect: [], schemaVersion: 2 }]
    expect(await testCaseRepo.applyEdit('tc-1', WS, { mcpSteps: changed as never }, { scriptSent: true }))
      .toEqual({ rewriteScript: false })
    expect(await status()).toBe('scripted')
  })

  it('a script edit after a step change cancels the pending rewrite, so the hand edit is kept', async () => {
    await writtenTest()
    const changed = [{ perform: 'Click the Open text link', expect: [], schemaVersion: 2 }]
    await testCaseRepo.applyEdit('tc-1', WS, { mcpSteps: changed as never }, { scriptSent: false })
    expect(await status()).toBe('planned')
    await testCaseRepo.applyEdit('tc-1', WS, { mcpSteps: changed as never }, { scriptSent: true })
    expect(await status()).toBe('scripted')
  })

  it('also resets a test blocked after a failed write, but not one blocked at sign-in', async () => {
    await writtenTest('blocked', { blockedKind: 'generation' })
    expect(await testCaseRepo.applyEdit('tc-1', WS, { mcpSteps: CHANGED as never }, { scriptSent: false })).toEqual({ rewriteScript: true })
    expect(await status()).toBe('planned')
    await cases().deleteMany({})
    await writtenTest('blocked', { blockedKind: 'sign-in' })
    expect(await testCaseRepo.applyEdit('tc-1', WS, { mcpSteps: CHANGED as never }, { scriptSent: false })).toEqual({ rewriteScript: false })
    expect(await status()).toBe('blocked')
  })

  it('leaves a fixture written, since the writer never rewrites a working fixture', async () => {
    await writtenTest('scripted', { type: 'fixture', role: 'reviewer' })
    expect(await testCaseRepo.applyEdit('tc-1', WS, { mcpSteps: CHANGED as never }, { scriptSent: false })).toEqual({ rewriteScript: false })
    expect(await status()).toBe('scripted')
  })

  it('does not touch a test in another workspace', async () => {
    await writtenTest()
    expect(await testCaseRepo.applyEdit('tc-1', 'ws-other', { name: 'x' }, { scriptSent: false })).toBeNull()
    expect((await cases().findOne({ _id: 'tc-1' as never }))?.name).toBe('Open a result')
  })

  it('refuses a malformed step, saving nothing', async () => {
    await writtenTest()
    await expect(testCaseRepo.applyEdit('tc-1', WS, { mcpSteps: [{ perform: 'x', expect: 'oops' }] as never }, { scriptSent: false }))
      .rejects.toThrow()
    expect(await status()).toBe('scripted')
  })
})

describe.skipIf(!mongoReachable)('applyEdit — URL checks', () => {
  const param = { kind: 'url_param_equals', param: 'query', value: 'laptops' }
  const whole = { kind: 'url_equals', value: '/search?query=laptops' }
  const urlSteps = (c: Record<string, unknown> = param) => [{ perform: 'Search', expect: [c, whole], schemaVersion: 2 }]

  it('stores every field of both checks', async () => {
    await writtenTest()
    await testCaseRepo.applyEdit('tc-1', WS, { mcpSteps: urlSteps() as never }, { scriptSent: false })
    expect((await cases().findOne({ _id: 'tc-1' as never }))?.mcpSteps[0].expect).toEqual([param, whole])
  })

  it('asks for a new script when only the parameter changes', async () => {
    await writtenTest('scripted', { mcpSteps: urlSteps() })
    expect(await testCaseRepo.applyEdit('tc-1', WS, { mcpSteps: urlSteps({ ...param, param: 'q' }) as never }, { scriptSent: false }))
      .toEqual({ rewriteScript: true })
    expect(await status()).toBe('planned')
  })

  it('asks for none when nothing changes', async () => {
    await writtenTest('scripted', { mcpSteps: urlSteps() })
    expect(await testCaseRepo.applyEdit('tc-1', WS, { mcpSteps: urlSteps() as never }, { scriptSent: false }))
      .toEqual({ rewriteScript: false })
  })
})

describe.skipIf(!mongoReachable)('applyEdit — number checks', () => {
  const save = { kind: 'number_saved', target: 'the results total', measure: 'shown', name: 'AND total' }
  const compare = { kind: 'number_compare', target: 'the results total', measure: 'shown', op: 'greater_than', against: 'AND total' }
  const numberSteps = (c: Record<string, unknown> = compare) => [
    { perform: 'Search with AND', expect: [save], schemaVersion: 2 },
    { perform: 'Search with OR', expect: [c], schemaVersion: 2 },
  ]

  it('stores every field of both checks', async () => {
    await writtenTest()
    await testCaseRepo.applyEdit('tc-1', WS, { mcpSteps: numberSteps() as never }, { scriptSent: false })
    const stored = (await cases().findOne({ _id: 'tc-1' as never }))?.mcpSteps
    expect(stored[0].expect[0]).toMatchObject(save)
    expect(stored[1].expect[0]).toMatchObject(compare)
  })

  it('asks for a new script when only the comparison changes', async () => {
    await writtenTest('scripted', { mcpSteps: numberSteps() })
    const lessThan = { ...compare, op: 'less_than' }
    expect(await testCaseRepo.applyEdit('tc-1', WS, { mcpSteps: numberSteps(lessThan) as never }, { scriptSent: false }))
      .toEqual({ rewriteScript: true })
    expect(await status()).toBe('planned')
  })

  it('refuses a comparison with a name no earlier step saves, and writes nothing', async () => {
    await writtenTest()
    const steps = [{ perform: 'Search with OR', expect: [compare], schemaVersion: 2 }]
    await expect(testCaseRepo.applyEdit('tc-1', WS, { mcpSteps: steps as never }, { scriptSent: false }))
      .rejects.toThrow('Step 1 compares with "AND total", but no earlier step saves a number by that name.')
    expect((await cases().findOne({ _id: 'tc-1' as never }))?.mcpSteps).toEqual(STEPS)
  })

  it('refuses a second save whose name differs only in capitals and spaces', async () => {
    await writtenTest()
    const steps = [
      { perform: 'Search with AND', expect: [save], schemaVersion: 2 },
      { perform: 'Search again', expect: [{ ...save, name: 'and total ' }], schemaVersion: 2 },
    ]
    await expect(testCaseRepo.applyEdit('tc-1', WS, { mcpSteps: steps as never }, { scriptSent: false }))
      .rejects.toThrow('Step 2 saves a number called "and total", but step 1 already saves one by that name.')
  })
})

// A check the person typed in the run's request, kept as written: marked
// `requested` by the save, kept by a hand edit only while unchanged.
describe.skipIf(!mongoReachable)('a check typed in the run\'s request', () => {
  const pageBody = { kind: 'visible', target: 'the page body', value: true }
  const list = { kind: 'visible', target: 'the employee list', value: true }

  async function savedFromPlan() {
    const { createShreddedTestCase } = await import('../dispatcher.js')
    const { TestCase } = await import('@server/db/models/TestCase.js')
    const shaped = createShreddedTestCase({
      name: 'Add an employee',
      suite: 'PIM',
      // The model sent a mark on the check the person didn't type.
      steps: [{ perform: 'Open PIM', expect: [pageBody as never, { ...list, requested: true } as never] }],
      requestedWeakChecks: ['visible the page body'],
    })
    await TestCase.create({ ...shaped, _id: 'tc-1', planId: 'plan-1', workspaceId: WS, applicationId: 'app-1', variantId: 'v-1', status: 'scripted', testScriptId: 's-1' })
    return (await cases().findOne({ _id: 'tc-1' as never }))!.mcpSteps
  }

  it('is saved marked through real Mongoose, and a mark the model sent is not', async () => {
    const steps = await savedFromPlan()
    expect(steps[0].expect[0].requested).toBe(true)
    expect(steps[0].expect[1].requested).toBeUndefined()
  })

  it('leaves the steps fingerprint as it was, so a review still matches the saved steps', async () => {
    const { fingerprintTestSteps } = await import('../stepsFingerprint.js')
    const steps = await savedFromPlan()
    expect(fingerprintTestSteps(steps)).toBe(fingerprintTestSteps([{ perform: 'Open PIM', expect: [pageBody, list] }]))
  })

  it('keeps its mark through a hand edit that leaves it alone, even when the edit omits the mark', async () => {
    await savedFromPlan()
    await testCaseRepo.applyEdit('tc-1', WS, { name: 'Renamed', mcpSteps: [{ perform: 'Open PIM', expect: [pageBody, list], schemaVersion: 2 }] as never }, { scriptSent: false })
    const steps = (await cases().findOne({ _id: 'tc-1' as never }))!.mcpSteps
    expect(steps[0].expect[0].requested).toBe(true)
    expect(steps[0].expect[1].requested).toBeUndefined()
  })

  it('drops the mark when the check is changed, and never adds one a hand edit sends', async () => {
    await savedFromPlan()
    const edited = [{ perform: 'Open PIM', expect: [{ ...pageBody, target: 'the PIM heading', requested: true }, { ...list, requested: true }], schemaVersion: 2 }]
    await testCaseRepo.applyEdit('tc-1', WS, { mcpSteps: edited as never }, { scriptSent: false })
    const steps = (await cases().findOne({ _id: 'tc-1' as never }))!.mcpSteps
    expect(steps[0].expect.map((a: { requested?: boolean }) => a.requested)).toEqual([undefined, undefined])
  })
})
