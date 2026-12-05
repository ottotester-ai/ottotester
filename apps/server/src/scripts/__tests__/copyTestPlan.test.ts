/**
 * The plan copy's guard rails.
 *
 * The copy takes whole documents and rewrites only what identifies them, so
 * there is no field list to test. What IS worth pinning is the predicate that
 * makes copy-everything safe, and the dependency remap — every test points at
 * the sign-in fixture by id, and carrying those across would resolve to the
 * SOURCE variant's fixture.
 */
import { describe, it, expect } from 'vitest'
import { assertCopyable, buildCopies } from '@server/domain/testCases/index.js'

const fixture = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  _id: 'fix-1',
  name: 'Login as Admin',
  type: 'fixture',
  role: 'Admin',
  file: 'tests/_fixtures/login-as-admin.spec.ts',
  status: 'planned',
  ...over,
})

const test1 = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  _id: 'tc-1',
  name: 'Filter system users by ESS role shows matching results',
  type: 'test',
  role: 'Admin',
  file: 'tests/system-users/filter-by-ess-role.spec.ts',
  status: 'scripted',
  dependencies: ['fix-1'],
  mcpSteps: [{ action: 'navigate' }],
  categories: ['search'],
  ...over,
})

const test2 = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  _id: 'tc-2',
  name: 'Search for non-existent username shows No Records Found',
  type: 'test',
  role: 'Admin',
  file: 'tests/system-users/search-nonexistent-user.spec.ts',
  status: 'planned',
  dependencies: ['fix-1'],
  plannedDataFields: [{ key: 'nonexistentUsername', value: 'nonexistentuser123', source: 'fill' }],
  ...over,
})

const plan = () => [fixture(), test1(), test2()]

describe('assertCopyable', () => {
  it('accepts the real control plan — a sign-in fixture plus two tests', () => {
    expect(() => assertCopyable(plan(), 3)).not.toThrow()
  })

  it('requires a sign-in fixture', () => {
    // A fresh variant only ever runs a generate-only resume, which never plans
    // a fixture. Without one copied in, every test fails to authenticate.
    // Dependencies cleared so the fixture check is what fires — with them the
    // more specific unresolvable-dependency error trips first, which is right.
    expect(() => assertCopyable(
      [test1({ dependencies: [] }), test2({ dependencies: [] })], 2,
    )).toThrow(/no sign-in fixture/)
  })

  it('rejects a dependency pointing outside the copied plan', () => {
    // Inside the set is remappable; outside resolves to the source variant.
    expect(() => assertCopyable([fixture(), test1({ dependencies: ['somewhere-else'] }), test2()], 3))
      .toThrow(/not in the copied plan/)
  })

  it('counts ROWS, not tests — the fixture is part of the count', () => {
    // A two-test control plan is three rows. Saying "test cases" here misreads
    // as a two-row expectation.
    expect(() => assertCopyable(plan(), 2)).toThrow(/3 row\(s\), expected exactly 2/)
  })

  for (const field of ['stateId', 'seedFile'] as const) {
    it(`rejects ${field} — it references something outside the plan`, () => {
      expect(() => assertCopyable([fixture(), test1({ [field]: 'x' }), test2()], 3)).toThrow(new RegExp(field))
    })
  }

  it('accepts an inline planned data field but rejects one bound elsewhere', () => {
    expect(() => assertCopyable(plan(), 3)).not.toThrow()
    expect(() => assertCopyable(
      [fixture(), test1(), test2({ plannedDataFields: [{ key: 'u', source: 'sharedSet' }] })], 3,
    )).toThrow(/not an inline fill value/)
  })

  it('rejects a case with no file — the generator derives the spec path from it', () => {
    // No file, so the generator reports done having written nothing.
    expect(() => assertCopyable([fixture(), test1({ file: undefined }), test2()], 3)).toThrow(/no file/)
  })
})

describe('buildCopies', () => {
  const copies = buildCopies(plan(), 'plan-new', 'var-new', 'app-new', 'ws-new')
  const byName = (n: RegExp) => copies.find(c => n.test(String(c.name)))!

  it('rewrites every identifying field', () => {
    for (const c of copies) {
      expect(c.planId).toBe('plan-new')
      expect(c.variantId).toBe('var-new')
      expect(c.applicationId).toBe('app-new')
      expect(String(c._id)).toMatch(/[0-9a-f-]{36}/)
    }
    expect(new Set(copies.map(c => c._id)).size).toBe(3)
  })

  it('remaps dependencies onto the COPIED fixture, not the source one', () => {
    // The bug this prevents: a copied test authenticating against the source
    // variant's fixture, which the resume in this variant will never run.
    const copiedFixtureId = byName(/Login as Admin/)._id
    expect(copiedFixtureId).not.toBe('fix-1')
    for (const t of [byName(/Filter system users/), byName(/non-existent/)]) {
      expect(t.dependencies).toEqual([copiedFixtureId])
    }
  })

  it('carries the fixture through as a fixture, with its role', () => {
    const f = byName(/Login as Admin/)
    expect(f.type).toBe('fixture')
    expect(f.role).toBe('Admin')
  })

  it('resets every status to planned, which is what resume selects on', () => {
    for (const c of copies) expect(c.status).toBe('planned')
  })

  it('carries inline data fields and everything else untouched', () => {
    const t = byName(/non-existent/)
    expect(t.plannedDataFields).toEqual([{ key: 'nonexistentUsername', value: 'nonexistentuser123', source: 'fill' }])
    expect(byName(/Filter system users/).file).toBe('tests/system-users/filter-by-ess-role.spec.ts')
    expect(byName(/Filter system users/).categories).toEqual(['search'])
  })

  it('drops pointers to the source variant’s generated artifacts', () => {
    const [c] = buildCopies([fixture({ scriptId: 'old', testScriptId: 'old', healingHistory: [{}] })], 'p', 'v', 'a', 'w')
    expect(c.scriptId).toBeUndefined()
    expect(c.testScriptId).toBeUndefined()
    expect(c.healingHistory).toBeUndefined()
  })

  it("drops the link to the source variant's saved login", () => {
    const [c] = buildCopies([fixture({ loginId: 'login-source' })], 'p', 'v', 'a', 'w')
    expect(c!.loginId).toBeUndefined()
    expect(c!.role).toBe('Admin')
  })

  it('stamps the TARGET workspace rather than carrying the source one', () => {
    // The route checks both ends are in one workspace, so today these agree.
    // Stamped anyway: a caller that skipped the check must still not be able
    // to land a row carrying another tenant's id.
    const [c] = buildCopies([fixture({ workspaceId: 'ws-source' })], 'p', 'v', 'a', 'ws-target')

    expect(c!.workspaceId).toBe('ws-target')
  })

  it('does not mutate the source documents', () => {
    const src = plan()
    buildCopies(src, 'p', 'v', 'a', 'w')
    expect(src[0]._id).toBe('fix-1')
    expect(src[1].dependencies).toEqual(['fix-1'])
  })

  it('saves a copy of a test with an older intent as negative, and leaves the three kinds alone', () => {
    const copies = buildCopies([
      fixture({ _id: 'a', intent: 'validation' }),
      fixture({ _id: 'b', intent: 'error-handling' }),
      fixture({ _id: 'c', intent: 'edge-case' }),
      fixture({ _id: 'd', intent: 'happy-path' }),
    ], 'p', 'v', 'a', 'w')
    expect(copies.map(c => c.intent)).toEqual(['negative', 'negative', 'edge-case', 'happy-path'])
  })

  it('leaves out a sign-in recording with no recording id, and keeps one that has it', () => {
    const recording = { startUrl: 'https://app.example.test/', steps: [], providerKey: 'okta', capturedAt: new Date(), schemaVersion: 1 }
    const [old, current] = buildCopies([
      fixture({ _id: 'a', signInNavigation: recording }),
      fixture({ _id: 'b', signInNavigation: { ...recording, recordingId: 'rec-1' } }),
    ], 'p', 'v', 'a', 'w')
    expect(old!.signInNavigation).toBeUndefined()
    expect(current!.signInNavigation).toMatchObject({ recordingId: 'rec-1' })
  })

  it("drops the source's block, generation, suggestion and picked Test Data Set fields", () => {
    const [c] = buildCopies([fixture({
      candidateTestId: 'cand-source', blockedReason: 'x', blockedAt: new Date(), blockedKind: 'generation',
      generationAttempts: 3, lastGenerationRunId: 'run', wasConsumed: true, writtenAt: new Date(),
      chosenDataSetId: 'set-on-source',
    })], 'p', 'v', 'a', 'w')
    for (const f of ['candidateTestId', 'blockedReason', 'blockedAt', 'blockedKind', 'generationAttempts', 'lastGenerationRunId', 'wasConsumed', 'writtenAt', 'chosenDataSetId']) {
      expect(c![f], f).toBeUndefined()
    }
  })
})

describe('buildCopies, copying into a variant that has tests', () => {
  const idMap = new Map([['fix-1', 'fix-target'], ['tc-1', 'tc-target']])
  const planIds = new Map([['tc-1', 'plan-of-tc-target']])
  const copies = buildCopies(plan(), 'plan-default', 'v', 'a', 'w', { idMap, planIds, recordSource: true })
  const byName = (n: RegExp) => copies.find(c => n.test(String(c.name)))!

  it('takes ids from the map and makes fresh ones for the rest', () => {
    expect(byName(/Login as Admin/)._id).toBe('fix-target')
    expect(byName(/Filter system users/)._id).toBe('tc-target')
    expect(byName(/non-existent/)._id).toMatch(/[0-9a-f-]{36}/)
  })

  it('points dependencies at the mapped ids', () => {
    for (const c of copies.filter(c => c.type !== 'fixture')) expect(c.dependencies).toEqual(['fix-target'])
  })

  it('keeps a mapped plan and puts the rest in the default plan', () => {
    expect(byName(/Filter system users/).planId).toBe('plan-of-tc-target')
    expect(byName(/non-existent/).planId).toBe('plan-default')
  })

  it('records the source test each copy came from', () => {
    expect(byName(/Filter system users/).copiedFromTestCaseId).toBe('tc-1')
  })

  it('records the original test when the source is itself a copy', () => {
    const [c] = buildCopies([fixture({ copiedFromTestCaseId: 'tc-original' })], 'p', 'v', 'a', 'w', { recordSource: true })
    expect(c!.copiedFromTestCaseId).toBe('tc-original')
  })

  it('leaves copiedFromTestCaseId off a plan copy', () => {
    for (const c of buildCopies(plan(), 'p', 'v', 'a', 'w')) expect(c.copiedFromTestCaseId).toBeUndefined()
  })
})
