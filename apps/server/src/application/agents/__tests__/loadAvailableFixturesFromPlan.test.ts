/**
 * loadAvailableFixturesFromPlan — unit tests for the helper extracted
 * from `runGeneratorPhase`.
 *
 * The helper is the single source of truth for "what fixtures are
 * usable for this run?" — consumed by:
 *   - the pre-phase snapshot (initial `availableFixtures` value)
 *   - the within-phase refresh that runs before each regular test,
 *     so fixtures scripted earlier in the same phase become visible
 *     and the per-test preflight stops mis-blocking them
 *
 * Pins the four-way filter behavior:
 *   - null planId → []
 *   - only fixtures with status='scripted' AND non-empty file AND
 *     non-empty role appear in the menu
 *   - regular tests (type='test') are excluded even if they share the
 *     plan
 *   - the returned shape is the lean {id, file, role, name} tuple the
 *     generator's downstream code (LLM prompt, preflight) consumes —
 *     callers don't have to know about the rest of TestCaseRow
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TestCaseRow } from '@server/db/models/TestCase.js'

const findByPlanMock = vi.fn<(
  planId: string,
  opts?: { status?: string },
) => Promise<TestCaseRow[]>>()

vi.mock('@server/domain/testCases/index.js', () => ({
  testCaseRepo: { findByPlan: (...args: unknown[]) =>
    findByPlanMock(...args as Parameters<typeof findByPlanMock>) },
}))

const { loadAvailableFixturesFromPlan } = await import('../generator.js')

function makeTestCase(overrides: Partial<TestCaseRow> = {}): TestCaseRow {
  return {
    _id: overrides._id ?? 'tc-x',
    workspaceId: 'ws-1',
    applicationId: 'app-1',
    variantId: 'var-1',
    planId: 'plan-1',
    name: overrides.name ?? 'A test',
    type: overrides.type ?? 'fixture',
    role: overrides.role ?? 'Admin',
    file: overrides.file ?? 'tests/_fixtures/login-as-admin.spec.ts',
    status: overrides.status ?? 'scripted',
    description: '',
    mcpSteps: '',
    dependencies: [],
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as TestCaseRow
}

beforeEach(() => {
  findByPlanMock.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('loadAvailableFixturesFromPlan', () => {
  it('returns [] when planId is null (no plan to scope to)', async () => {
    const result = await loadAvailableFixturesFromPlan(null)
    expect(result).toEqual([])
    expect(findByPlanMock).not.toHaveBeenCalled()
  })

  it('calls findByPlan with status="scripted" so pending/blocked fixtures are excluded at query time', async () => {
    findByPlanMock.mockResolvedValue([])
    await loadAvailableFixturesFromPlan('plan-1')
    expect(findByPlanMock).toHaveBeenCalledWith('plan-1', { status: 'scripted' })
  })

  it('returns the lean {id, file, role, name} shape for valid fixtures', async () => {
    findByPlanMock.mockResolvedValue([
      makeTestCase({
        _id: 'fix-admin',
        type: 'fixture',
        role: 'Admin',
        file: 'tests/_fixtures/login-as-admin.spec.ts',
        name: 'Login as Admin',
      }),
    ])
    const result = await loadAvailableFixturesFromPlan('plan-1')
    expect(result).toEqual([
      {
        id: 'fix-admin',
        file: 'tests/_fixtures/login-as-admin.spec.ts',
        role: 'Admin',
        name: 'Login as Admin',
      },
    ])
  })

  it('excludes test cases that are not type="fixture" (regular tests sharing the plan)', async () => {
    // A regular test row that happens to have a `file` and `role` set
    // (which it normally would) MUST NOT show up in the fixtures menu.
    // The status='scripted' findByPlan filter doesn't gate on type, so
    // the helper's own filter must.
    findByPlanMock.mockResolvedValue([
      makeTestCase({ _id: 'fix-admin', type: 'fixture' }),
      makeTestCase({
        _id: 'regular-1',
        type: 'test',
        file: 'tests/admin-search.spec.ts',
        role: 'Admin',
      }),
    ])
    const result = await loadAvailableFixturesFromPlan('plan-1')
    expect(result).toHaveLength(1)
    expect(result[0]?.id).toBe('fix-admin')
  })

  it('excludes fixture rows missing a file path (partial/legacy data)', async () => {
    findByPlanMock.mockResolvedValue([
      makeTestCase({ _id: 'fix-good', type: 'fixture', file: 'tests/_fixtures/x.spec.ts' }),
      makeTestCase({ _id: 'fix-no-file', type: 'fixture', file: undefined }),
      makeTestCase({ _id: 'fix-empty-file', type: 'fixture', file: '' }),
    ])
    const result = await loadAvailableFixturesFromPlan('plan-1')
    expect(result.map(r => r.id)).toEqual(['fix-good'])
  })

  it('excludes fixture rows missing a role (a role-less fixture has no credential context)', async () => {
    findByPlanMock.mockResolvedValue([
      makeTestCase({ _id: 'fix-good', type: 'fixture', role: 'Admin' }),
      makeTestCase({ _id: 'fix-no-role', type: 'fixture', role: undefined }),
      makeTestCase({ _id: 'fix-empty-role', type: 'fixture', role: '' }),
    ])
    const result = await loadAvailableFixturesFromPlan('plan-1')
    expect(result.map(r => r.id)).toEqual(['fix-good'])
  })

  it('preserves insertion order so the menu the LLM sees is deterministic', async () => {
    findByPlanMock.mockResolvedValue([
      makeTestCase({ _id: 'first', type: 'fixture', role: 'Admin', name: 'First' }),
      makeTestCase({ _id: 'second', type: 'fixture', role: 'User', name: 'Second' }),
      makeTestCase({ _id: 'third', type: 'fixture', role: 'Guest', name: 'Third' }),
    ])
    const result = await loadAvailableFixturesFromPlan('plan-1')
    expect(result.map(r => r.id)).toEqual(['first', 'second', 'third'])
  })
})
