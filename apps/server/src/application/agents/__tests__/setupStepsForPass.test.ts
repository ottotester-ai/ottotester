/**
 * Which setup steps a generator pass carries, and what a test skipped for
 * a missing one is told.
 *
 * The case that matters is a Resume scoped to one test with a limit of
 * one, whose sign-in step is blocked and outside that scope. The plan
 * sweep adds only planned tests, so without `withLinkedSignInSteps` the
 * sign-in step never joins the pass and the test is skipped for want of
 * it, every time. The repository is stood in for here; the repair's own
 * rules run against a real database in
 * `relinkSignInDependencies.integration.test.ts`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const repo = vi.hoisted(() => ({
  relinkSignInDependencies: vi.fn(async (): Promise<string[]> => []),
  findByIds: vi.fn(async (_ids: string[]): Promise<unknown[]> => []),
  findFixturePlanByRole: vi.fn(async (): Promise<unknown> => null),
}))
vi.mock('@server/domain/testCases/index.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  testCaseRepo: repo,
}))

const { withLinkedSignInSteps } = await import('@server/application/fixtures/service.js')
const { capTestsKeepingDependencies, describeMissingSetupSteps } = await import('@server/application/agents/generator.js')

const V = { variantId: 'variant-1' }
const signIn = { ...V, _id: 'fx-1', name: 'Login as Workspace Admin', type: 'fixture', role: 'Workspace Admin', status: 'blocked' }
const stateStep = { ...V, _id: 'st-1', name: 'Set up a team', type: 'fixture', role: 'Workspace Admin', stateId: 'team:exists', status: 'blocked' }
const elsewhere = { variantId: 'variant-2', _id: 'fx-9', name: 'Login on another variant', type: 'fixture', role: 'Workspace Admin', status: 'blocked' }
const rename = { ...V, _id: 'tc-1', name: 'Rename a team', type: 'test', role: 'Workspace Admin', dependencies: ['fx-1'], status: 'planned' }
const rows = new Map<string, unknown>([[signIn._id, signIn], [stateStep._id, stateStep], [elsewhere._id, elsewhere], [rename._id, rename]])

beforeEach(() => {
  Object.values(repo).forEach(f => f.mockReset())
  repo.relinkSignInDependencies.mockResolvedValue([])
  repo.findByIds.mockImplementation(async (ids: string[]) => ids.map(id => rows.get(id)).filter(Boolean))
  repo.findFixturePlanByRole.mockResolvedValue(null)
})

describe('withLinkedSignInSteps', () => {
  it('brings a blocked sign-in step into a Resume scoped to one test with a limit of one', async () => {
    const log = vi.fn()
    const list = await withLinkedSignInSteps('variant-1', [rename as never], new Set(), log)
    expect(list.map(tc => tc._id)).toEqual(['tc-1', 'fx-1'])
    // The cap counts tests only and keeps the steps a kept test links to.
    const kept = capTestsKeepingDependencies(list, 1, vi.fn())
    expect(kept.map(tc => tc._id)).toEqual(['tc-1', 'fx-1'])
    expect(log).toHaveBeenCalledWith('debug', 'Also writing 1 sign-in step(s) the tests in this pass need')
  })

  it('reads a repaired test again, so its new link is the one followed', async () => {
    const stale = { ...rename, dependencies: ['gone'] }
    repo.relinkSignInDependencies.mockResolvedValue(['tc-1'])
    const log = vi.fn()
    const list = await withLinkedSignInSteps('variant-1', [stale as never], new Set(), log)
    expect(list.map(tc => tc._id)).toEqual(['tc-1', 'fx-1'])
    expect(list[0]!.dependencies).toEqual(['fx-1'])
    expect(log).toHaveBeenCalledWith('debug', 'Re-linked 1 test(s) to the current sign-in step for their role')
  })

  it('adds no sign-in step that already has a script, and no state step', async () => {
    const both = { ...rename, dependencies: ['fx-1', 'st-1'] }
    const list = await withLinkedSignInSteps('variant-1', [both as never], new Set(['fx-1']), vi.fn())
    expect(list.map(tc => tc._id)).toEqual(['tc-1'])
  })

  it('never brings in a step from another variant, even when a test links to it', async () => {
    const linkedAway = { ...rename, dependencies: ['fx-9'] }
    const list = await withLinkedSignInSteps('variant-1', [linkedAway as never], new Set(), vi.fn())
    expect(list.map(tc => tc._id)).toEqual(['tc-1'])
  })

  it('leaves a list whose steps are already in it unchanged', async () => {
    const list = [rename as never, signIn as never]
    expect(await withLinkedSignInSteps('variant-1', list, new Set(), vi.fn())).toEqual(list)
  })
})

describe('describeMissingSetupSteps', () => {
  const gone = { fixtureId: '1de20722-c7bf-44c1-b9f9-468b3cedb5f3', file: '<unknown>', expectedPath: '<unknown>' }

  it('names the role and New Test when the sign-in step is gone and none exists for the role', async () => {
    const reason = await describeMissingSetupSteps('variant-1', { role: 'Wrokspace Admin' }, [gone], new Map())
    expect(reason).toBe(
      'This test needs setup steps that are not ready — its sign-in step for "Wrokspace Admin" no longer exists ' +
        '(New Test on the Tests page builds a new one; Resume Tests does not).',
    )
    expect(reason).not.toContain(gone.fixtureId)
  })

  it('does not guess the kind of a gone step when the role has a sign-in step', async () => {
    repo.findFixturePlanByRole.mockResolvedValue(signIn)
    const reason = await describeMissingSetupSteps('variant-1', { role: 'Workspace Admin' }, [gone, { ...gone, fixtureId: 'other' }], new Map())
    expect(reason).toBe('This test needs setup steps that are not ready — 2 setup steps it needs no longer exist.')
  })

  it('does not name the sign-in step when two links are gone, even if the role has none', async () => {
    const reason = await describeMissingSetupSteps('variant-1', { role: 'Wrokspace Admin' }, [gone, { ...gone, fixtureId: 'other' }], new Map())
    expect(reason).toBe('This test needs setup steps that are not ready — 2 setup steps it needs no longer exist.')
    expect(repo.findFixturePlanByRole).not.toHaveBeenCalled()
  })

  it('treats a linked step from another variant as gone', async () => {
    repo.findFixturePlanByRole.mockResolvedValue(signIn)
    const reason = await describeMissingSetupSteps('variant-1', { role: 'Workspace Admin' }, [{ ...gone, fixtureId: 'fx-9' }], new Map())
    expect(reason).toBe('This test needs setup steps that are not ready — a setup step it needs no longer exists.')
    expect(reason).not.toContain('Login on another variant')
  })

  it('names a step that exists but is not ready, and quotes a failure from this run', async () => {
    const reason = await describeMissingSetupSteps(
      'variant-1',
      { role: 'Workspace Admin' },
      [{ fixtureId: 'st-1', file: '<unknown>', expectedPath: '<unknown>' }, { fixtureId: 'fx-1', file: '<unknown>', expectedPath: '<unknown>' }],
      new Map([['fx-1', { name: 'Login as Workspace Admin', reason: 'the login was refused' }]]),
    )
    expect(reason).toBe(
      'This test needs setup steps that are not ready — "Set up a team" is not available in this run; ' +
        '"Login as Workspace Admin" could not be written: the login was refused.',
    )
  })
})
