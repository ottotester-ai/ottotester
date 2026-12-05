/**
 * Resolver tests — org > AppSettings > env > built-in precedence,
 * with env acting as a ceiling on the ORG TIER ONLY.
 * Mongoose model is mocked so the suite stays unit-shaped (no Mongo
 * connection); the contract being verified is:
 *   - org's chosen value wins (the UI is the experimentation surface)
 *   - the AppSettings (Global Admin) value wins over a set env var
 *     — env must not shadow the Global Admin tier
 *   - env caps an ORG-tier value (operator's safety net against a
 *     runaway org-admin experiment)
 *   - env does NOT cap an AppSettings (Global Admin) value — that
 *     page is superadmin-only, a value above env is authorized
 *   - built-in default applies only when nothing above is set
 *   - the planner is a rate per test at every tier, env included:
 *     the run gets that rate × maxTestCases, and env caps the org's
 *     rate, not the run total
 *   - the unset-org values the Settings form shows are the ones runs use
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { DEFAULT_RUN_BUDGETS, type IRunBudgets } from '@server/domain/orgs/settings/orgSettingsRepository.js'
import type { ResolvedRunBudgets } from '@server/db/models/AppSettings.js'

vi.mock('@server/domain/orgs/settings/orgSettingsRepository.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/domain/orgs/settings/orgSettingsRepository.js')>()
  return {
    ...actual,
    getOrCreateByOrgId: vi.fn(),
  }
})

vi.mock('@server/db/models/AppSettings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/db/models/AppSettings.js')>()
  return {
    ...actual,
    resolveDefaultRunBudgets: vi.fn(),
  }
})

import {
  resolvePlannerBudget,
  describePlannerBudget,
  resolveOrgDefaultRunBudgets,
  resolveOrgDefaultRunBudgetSources,
  runBudgetsToStore,
  warnRetiredRunBudgetSettings,
  resolveGeneratorBudget,
  resolveHealerBudget,
  clampTestsPerRun,
} from '@server/application/budgets/resolver.js'
import { getOrCreateByOrgId } from '@server/domain/orgs/settings/orgSettingsRepository.js'
import { resolveDefaultRunBudgets } from '@server/db/models/AppSettings.js'

const ORG_ID = 'org-1'

/** The planner setting's old name, which was a run total. It must be
 * ignored, never read as a fallback. */
const OLD_PLANNER_SETTING = 'MAX_PLANNER_ITERATIONS'

/** The setting the generator and healer used to share. Also ignored. */
const OLD_SHARED_SETTING = 'MAX_AGENT_ITERATIONS'

const BUDGET_SETTINGS = [
  'MAX_PLANNER_PER_TEST_ITERATIONS',
  'MAX_GENERATOR_PER_TEST_ITERATIONS',
  'MAX_HEALER_PER_ATTEMPT_ITERATIONS',
  OLD_PLANNER_SETTING,
  OLD_SHARED_SETTING,
]

/** No AppSettings doc value pinned for any budget field — the
 * default state the existing tests assume. */
const NO_APP_SETTINGS: ResolvedRunBudgets = {
  iterationsPerTestCase: { value: null, source: 'unset' },
  iterationsPerScript: { value: null, source: 'unset' },
  iterationsPerHeal: { value: null, source: 'unset' },
}

beforeEach(() => {
  vi.mocked(getOrCreateByOrgId).mockReset()
  vi.mocked(resolveDefaultRunBudgets).mockReset()
  vi.mocked(resolveDefaultRunBudgets).mockReturnValue(NO_APP_SETTINGS)
  for (const name of BUDGET_SETTINGS) delete process.env[name]
})

afterEach(() => {
  for (const name of BUDGET_SETTINGS) delete process.env[name]
  vi.restoreAllMocks()
})

function mockOrgWithBudgets(runBudgets: Partial<IRunBudgets>) {
  vi.mocked(getOrCreateByOrgId).mockResolvedValue({
    runBudgets,
  } as any)
}

function mockOrgEmpty() {
  // Fresh org row — no runBudgets fields set.
  vi.mocked(getOrCreateByOrgId).mockResolvedValue({} as any)
}

/** Pin one or more AppSettings (Global Admin) budget fields. Fields
 * left out stay `{ value: null, source: 'unset' }`. */
function mockAppSettingsBudgets(
  budgets: Partial<Record<keyof ResolvedRunBudgets, number>>,
) {
  vi.mocked(resolveDefaultRunBudgets).mockReturnValue({
    iterationsPerTestCase:
      budgets.iterationsPerTestCase != null
        ? { value: budgets.iterationsPerTestCase, source: 'doc' }
        : { value: null, source: 'unset' },
    iterationsPerScript:
      budgets.iterationsPerScript != null
        ? { value: budgets.iterationsPerScript, source: 'doc' }
        : { value: null, source: 'unset' },
    iterationsPerHeal:
      budgets.iterationsPerHeal != null
        ? { value: budgets.iterationsPerHeal, source: 'doc' }
        : { value: null, source: 'unset' },
  })
}

describe('resolvePlannerBudget', () => {
  it('uses org per-test-case × maxTestCases when set, no env', async () => {
    mockOrgWithBudgets({ iterationsPerTestCase: 3 })
    const budget = await resolvePlannerBudget(ORG_ID, 4, false)
    expect(budget).toEqual({ steps: 12, perTest: 3, tests: 4, prerequisiteRoom: 0, source: 'org' })
  })

  it('treats the server setting as steps per test when nothing else is set', async () => {
    process.env.MAX_PLANNER_PER_TEST_ITERATIONS = '10'
    mockOrgEmpty()
    const budget = await resolvePlannerBudget(ORG_ID, 3, false)
    expect(budget).toEqual({ steps: 30, perTest: 10, tests: 3, prerequisiteRoom: 0, source: 'server' })
  })

  it('uses the built-in 5 per test when nothing is set', async () => {
    mockOrgEmpty()
    const budget = await resolvePlannerBudget(ORG_ID, 3, false)
    expect(budget).toEqual({
      steps: DEFAULT_RUN_BUDGETS.iterationsPerTestCase * 3,
      perTest: DEFAULT_RUN_BUDGETS.iterationsPerTestCase,
      tests: 3,
      prerequisiteRoom: 0,
      source: 'builtIn',
    })
    expect(budget.steps).toBe(150)
  })

  it('keeps an org value below the server setting, per test', async () => {
    process.env.MAX_PLANNER_PER_TEST_ITERATIONS = '10'
    mockOrgWithBudgets({ iterationsPerTestCase: 8 })
    const budget = await resolvePlannerBudget(ORG_ID, 3, false)
    expect(budget).toEqual({ steps: 24, perTest: 8, tests: 3, prerequisiteRoom: 0, source: 'org' })
  })

  it('lowers an org value above the server setting to it, per test, not for the whole run', async () => {
    process.env.MAX_PLANNER_PER_TEST_ITERATIONS = '10'
    mockOrgWithBudgets({ iterationsPerTestCase: 12 })
    const budget = await resolvePlannerBudget(ORG_ID, 3, false)
    expect(budget).toEqual({ steps: 30, perTest: 10, tests: 3, prerequisiteRoom: 0, source: 'org', orgPerTestBeforeCap: 12 })
  })

  it('does NOT clamp a Global Admin value above the server setting', async () => {
    process.env.MAX_PLANNER_PER_TEST_ITERATIONS = '10'
    mockOrgEmpty()
    mockAppSettingsBudgets({ iterationsPerTestCase: 12 })
    const budget = await resolvePlannerBudget(ORG_ID, 3, false)
    expect(budget).toEqual({ steps: 36, perTest: 12, tests: 3, prerequisiteRoom: 0, source: 'globalAdmin' })
  })

  it('uses a Global Admin value below the server setting over it', async () => {
    process.env.MAX_PLANNER_PER_TEST_ITERATIONS = '40'
    mockOrgEmpty()
    mockAppSettingsBudgets({ iterationsPerTestCase: 4 })
    const budget = await resolvePlannerBudget(ORG_ID, 5, false)
    expect(budget.steps).toBe(20)
  })

  it('still lowers an org value above the server setting when a Global Admin value is set', async () => {
    process.env.MAX_PLANNER_PER_TEST_ITERATIONS = '10'
    mockOrgWithBudgets({ iterationsPerTestCase: 12 })
    mockAppSettingsBudgets({ iterationsPerTestCase: 2 })
    // Org wins as the active tier, and the server setting caps it per test.
    const budget = await resolvePlannerBudget(ORG_ID, 3, false)
    expect(budget.steps).toBe(30)
  })

  it('prefers org per-test-case over an AppSettings per-test-case', async () => {
    mockOrgWithBudgets({ iterationsPerTestCase: 2 })
    mockAppSettingsBudgets({ iterationsPerTestCase: 9 })
    const budget = await resolvePlannerBudget(ORG_ID, 3, false)
    expect(budget.steps).toBe(6)
  })

  it('clamps maxTestCases >= 1 so a 0 request still gets one slot', async () => {
    mockOrgWithBudgets({ iterationsPerTestCase: 5 })
    const budget = await resolvePlannerBudget(ORG_ID, 0, false)
    expect(budget).toEqual({ steps: 5, perTest: 5, tests: 1, prerequisiteRoom: 0, source: 'org' })
  })

  it.each(['1.5', '10foo', '  ', '-3', '0x10', '1e2', '0'])(
    'treats malformed env value %j as unset',
    async (bad) => {
      process.env.MAX_PLANNER_PER_TEST_ITERATIONS = bad
      mockOrgWithBudgets({ iterationsPerTestCase: 6 })
      // Env malformed → no cap → org wins straight: 6 × 5 = 30.
      const budget = await resolvePlannerBudget(ORG_ID, 5, false)
      expect(budget.steps).toBe(30)
    },
  )
})

describe('runBudgetsToStore', () => {
  const defaults = { iterationsPerTestCase: 12, iterationsPerScript: 25, iterationsPerHeal: 25 }

  it('stores nothing for an untouched form on an org that set nothing', () => {
    expect(runBudgetsToStore(defaults, {}, defaults)).toEqual({})
    expect(runBudgetsToStore(defaults, undefined, defaults)).toEqual({})
  })

  it('stores only the field the admin changed', () => {
    expect(runBudgetsToStore({ ...defaults, iterationsPerScript: 30 }, {}, defaults)).toEqual({ iterationsPerScript: 30 })
  })

  it('keeps a value the org already set, even when it equals the default', () => {
    expect(runBudgetsToStore(defaults, { iterationsPerTestCase: 12 }, defaults)).toEqual({ iterationsPerTestCase: 12 })
  })

  it('keeps an inherited Global Admin limit after an untouched save', async () => {
    process.env.MAX_PLANNER_PER_TEST_ITERATIONS = '10'
    mockAppSettingsBudgets({ iterationsPerTestCase: 12 })
    const shown = resolveOrgDefaultRunBudgets()
    mockOrgWithBudgets(runBudgetsToStore(shown, {}, shown))
    expect((await resolvePlannerBudget(ORG_ID, 3, false)).steps).toBe(36)
  })
})

describe('the old setting names', () => {
  it('ignores the old planner name: the limit comes from the next tier', async () => {
    process.env[OLD_PLANNER_SETTING] = '10'
    mockOrgEmpty()
    const budget = await resolvePlannerBudget(ORG_ID, 3, false)
    expect(budget).toEqual({ steps: 150, perTest: 50, tests: 3, prerequisiteRoom: 0, source: 'builtIn' })
    expect(resolveOrgDefaultRunBudgets().iterationsPerTestCase).toBe(50)
  })

  it('ignores the old shared name for the generator and the healer', async () => {
    process.env[OLD_SHARED_SETTING] = '20'
    mockOrgEmpty()
    expect(await resolveGeneratorBudget(ORG_ID)).toBe(50)
    expect(await resolveHealerBudget(ORG_ID)).toBe(10)
  })

  it('does not let the old shared name cap an org value', async () => {
    process.env[OLD_SHARED_SETTING] = '2'
    mockOrgWithBudgets({ iterationsPerScript: 30, iterationsPerHeal: 12 })
    expect(await resolveGeneratorBudget(ORG_ID)).toBe(30)
    expect(await resolveHealerBudget(ORG_ID)).toBe(12)
  })

  it('does not cap an org value', async () => {
    process.env[OLD_PLANNER_SETTING] = '2'
    mockOrgWithBudgets({ iterationsPerTestCase: 8 })
    expect((await resolvePlannerBudget(ORG_ID, 3, false)).steps).toBe(24)
  })

  it('warns once at startup for each old name that is set, naming the settings to use', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    process.env[OLD_PLANNER_SETTING] = '10'
    process.env[OLD_SHARED_SETTING] = '20'
    expect(warnRetiredRunBudgetSettings()).toBe(2)
    expect(warn.mock.calls.map((c) => c[0])).toEqual([
      '[settings] MAX_PLANNER_ITERATIONS is no longer read and is ignored. It was a total for the whole run. ' +
        'Set MAX_PLANNER_PER_TEST_ITERATIONS (planner steps per test) instead.',
      '[settings] MAX_AGENT_ITERATIONS is no longer read and is ignored. It was shared by the generator and the healer. ' +
        'Set MAX_GENERATOR_PER_TEST_ITERATIONS (generator steps per test) and ' +
        'MAX_HEALER_PER_ATTEMPT_ITERATIONS (healer steps per attempt) instead.',
    ])
  })

  it('warns only for the old name that is set', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    process.env[OLD_SHARED_SETTING] = '20'
    expect(warnRetiredRunBudgetSettings()).toBe(1)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]![0])).toContain('MAX_AGENT_ITERATIONS')
  })

  it('warns about nothing when only the new names are set', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    process.env.MAX_PLANNER_PER_TEST_ITERATIONS = '10'
    process.env.MAX_GENERATOR_PER_TEST_ITERATIONS = '40'
    process.env.MAX_HEALER_PER_ATTEMPT_ITERATIONS = '25'
    expect(warnRetiredRunBudgetSettings()).toBe(0)
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('resolvePlannerBudget with "Automatically plan prerequisite tests"', () => {
  it('doubles the limit when selected, as shared room for prerequisite tests', async () => {
    mockOrgEmpty()
    mockAppSettingsBudgets({ iterationsPerTestCase: 50 })
    expect(await resolvePlannerBudget(ORG_ID, 3, true)).toEqual({ steps: 300, perTest: 50, tests: 3, prerequisiteRoom: 3, source: 'globalAdmin' })
    expect(await resolvePlannerBudget(ORG_ID, 3, false)).toEqual({ steps: 150, perTest: 50, tests: 3, prerequisiteRoom: 0, source: 'globalAdmin' })
  })

  it('caps the org number per test before doubling, and leaves the Global Admin default uncapped', async () => {
    process.env.MAX_PLANNER_PER_TEST_ITERATIONS = '40'
    mockOrgWithBudgets({ iterationsPerTestCase: 50 })
    expect((await resolvePlannerBudget(ORG_ID, 3, true)).steps).toBe(240)

    mockOrgEmpty()
    mockAppSettingsBudgets({ iterationsPerTestCase: 50 })
    expect((await resolvePlannerBudget(ORG_ID, 3, true)).steps).toBe(300)
  })
})

describe('describePlannerBudget', () => {
  it('names the room for prerequisite tests', () => {
    expect(describePlannerBudget({ steps: 300, perTest: 50, tests: 3, prerequisiteRoom: 3, source: 'globalAdmin' })).toBe(
      'Planner limit 300 steps: 50 per test × 3 tests, plus room for 3 prerequisite tests, set as the Global Admin default',
    )
  })

  it('names the limit, the per-test number, the test count and where the number came from', () => {
    expect(describePlannerBudget({ steps: 30, perTest: 10, tests: 3, prerequisiteRoom: 0, source: 'server' })).toBe(
      "Planner limit 30 steps: 10 per test × 3 tests, set by the server's setting",
    )
  })

  it('says "test" for one test', () => {
    expect(describePlannerBudget({ steps: 5, perTest: 5, tests: 1, prerequisiteRoom: 0, source: 'builtIn' })).toBe(
      'Planner limit 5 steps: 5 per test × 1 test, the built-in default',
    )
  })

  it('says when the server lowered the org value', () => {
    expect(
      describePlannerBudget({ steps: 30, perTest: 10, tests: 3, prerequisiteRoom: 0, source: 'org', orgPerTestBeforeCap: 12 }),
    ).toBe(
      "Planner limit 30 steps: 10 per test × 3 tests, set in this organization's Run budgets, lowered from 12 per test to the server's limit",
    )
  })
})

describe('resolveOrgDefaultRunBudgets', () => {
  it('gives the built-ins when nothing is set: 50 per test for the planner and generator, 10 per heal', () => {
    expect(resolveOrgDefaultRunBudgets()).toEqual(DEFAULT_RUN_BUDGETS)
    expect(DEFAULT_RUN_BUDGETS).toEqual({ iterationsPerTestCase: 50, iterationsPerScript: 50, iterationsPerHeal: 10 })
  })

  it('gives the server settings over the built-ins', () => {
    process.env.MAX_PLANNER_PER_TEST_ITERATIONS = '10'
    process.env.MAX_GENERATOR_PER_TEST_ITERATIONS = '40'
    process.env.MAX_HEALER_PER_ATTEMPT_ITERATIONS = '25'
    expect(resolveOrgDefaultRunBudgets()).toEqual({
      iterationsPerTestCase: 10,
      iterationsPerScript: 40,
      iterationsPerHeal: 25,
    })
  })

  it('gives Global Admin values over the server settings, field by field', () => {
    process.env.MAX_PLANNER_PER_TEST_ITERATIONS = '10'
    process.env.MAX_GENERATOR_PER_TEST_ITERATIONS = '40'
    process.env.MAX_HEALER_PER_ATTEMPT_ITERATIONS = '25'
    mockAppSettingsBudgets({ iterationsPerTestCase: 12, iterationsPerHeal: 7 })
    expect(resolveOrgDefaultRunBudgets()).toEqual({
      iterationsPerTestCase: 12,
      iterationsPerScript: 40,
      iterationsPerHeal: 7,
    })
  })

  it('matches what a run uses for an org that set nothing', async () => {
    process.env.MAX_PLANNER_PER_TEST_ITERATIONS = '10'
    process.env.MAX_GENERATOR_PER_TEST_ITERATIONS = '40'
    process.env.MAX_HEALER_PER_ATTEMPT_ITERATIONS = '25'
    mockOrgEmpty()
    const defaults = resolveOrgDefaultRunBudgets()
    expect((await resolvePlannerBudget(ORG_ID, 1, false)).steps).toBe(defaults.iterationsPerTestCase)
    expect(await resolveGeneratorBudget(ORG_ID)).toBe(defaults.iterationsPerScript)
    expect(await resolveHealerBudget(ORG_ID)).toBe(defaults.iterationsPerHeal)
  })
})

describe('resolveOrgDefaultRunBudgetSources', () => {
  it('names each value, where it comes from, and what clearing the Global Admin value would leave', () => {
    process.env.MAX_PLANNER_PER_TEST_ITERATIONS = '10'
    process.env.MAX_GENERATOR_PER_TEST_ITERATIONS = '40'
    mockAppSettingsBudgets({ iterationsPerTestCase: 12 })
    expect(resolveOrgDefaultRunBudgetSources()).toEqual({
      iterationsPerTestCase: { value: 12, source: 'globalAdmin', ifGlobalAdminCleared: { value: 10, source: 'server' } },
      iterationsPerScript: { value: 40, source: 'server', ifGlobalAdminCleared: { value: 40, source: 'server' } },
      iterationsPerHeal: { value: 10, source: 'builtIn', ifGlobalAdminCleared: { value: 10, source: 'builtIn' } },
    })
  })

  it('gives the same values runs use for an org that set nothing', () => {
    process.env.MAX_PLANNER_PER_TEST_ITERATIONS = '10'
    mockAppSettingsBudgets({ iterationsPerHeal: 7 })
    const sources = resolveOrgDefaultRunBudgetSources()
    const defaults = resolveOrgDefaultRunBudgets()
    expect(sources.iterationsPerTestCase.value).toBe(defaults.iterationsPerTestCase)
    expect(sources.iterationsPerScript.value).toBe(defaults.iterationsPerScript)
    expect(sources.iterationsPerHeal.value).toBe(defaults.iterationsPerHeal)
  })
})

describe('resolveGeneratorBudget', () => {
  it('uses org iterationsPerScript when set, no env', async () => {
    mockOrgWithBudgets({ iterationsPerScript: 12 })
    const budget = await resolveGeneratorBudget(ORG_ID)
    expect(budget).toBe(12)
  })

  it('caps org value at env when env is lower', async () => {
    process.env.MAX_GENERATOR_PER_TEST_ITERATIONS = '20'
    mockOrgWithBudgets({ iterationsPerScript: 50 })
    const budget = await resolveGeneratorBudget(ORG_ID)
    expect(budget).toBe(20)
  })

  it('keeps org value when env is higher', async () => {
    process.env.MAX_GENERATOR_PER_TEST_ITERATIONS = '99'
    mockOrgWithBudgets({ iterationsPerScript: 12 })
    const budget = await resolveGeneratorBudget(ORG_ID)
    expect(budget).toBe(12)
  })

  it('uses the AppSettings value over a set env var', async () => {
    process.env.MAX_GENERATOR_PER_TEST_ITERATIONS = '25'
    mockOrgEmpty()
    mockAppSettingsBudgets({ iterationsPerScript: 18 })
    // Org unset → AppSettings wins over env. Env ceiling 25 not
    // binding. Result: 18.
    const budget = await resolveGeneratorBudget(ORG_ID)
    expect(budget).toBe(18)
  })

  it('does NOT clamp an AppSettings value above the env ceiling', async () => {
    process.env.MAX_GENERATOR_PER_TEST_ITERATIONS = '20'
    mockOrgEmpty()
    mockAppSettingsBudgets({ iterationsPerScript: 40 })
    // Org unset → AppSettings (Global Admin) 40 wins. Env ceiling 20
    // does NOT cap the superadmin tier. Result: 40.
    const budget = await resolveGeneratorBudget(ORG_ID)
    expect(budget).toBe(40)
  })

  it('prefers the org value over an AppSettings value', async () => {
    mockOrgWithBudgets({ iterationsPerScript: 12 })
    mockAppSettingsBudgets({ iterationsPerScript: 30 })
    const budget = await resolveGeneratorBudget(ORG_ID)
    expect(budget).toBe(12)
  })

  it('still clamps an org value above env even with an AppSettings value set', async () => {
    process.env.MAX_GENERATOR_PER_TEST_ITERATIONS = '20'
    mockOrgWithBudgets({ iterationsPerScript: 50 })
    mockAppSettingsBudgets({ iterationsPerScript: 18 })
    // Org wins as the active tier. Env ceiling 20 binds it. Result: 20.
    const budget = await resolveGeneratorBudget(ORG_ID)
    expect(budget).toBe(20)
  })

  it('falls back to env when org has no preference', async () => {
    process.env.MAX_GENERATOR_PER_TEST_ITERATIONS = '25'
    mockOrgEmpty()
    const budget = await resolveGeneratorBudget(ORG_ID)
    expect(budget).toBe(25)
  })

  it('falls back to default when org and env unset', async () => {
    mockOrgEmpty()
    const budget = await resolveGeneratorBudget(ORG_ID)
    expect(budget).toBe(DEFAULT_RUN_BUDGETS.iterationsPerScript)
  })

  it.each(['1.5', '10foo', '  ', '-3', '0x10', '1e2', '0'])(
    'treats a malformed MAX_GENERATOR_PER_TEST_ITERATIONS value %j as unset',
    async (bad) => {
      process.env.MAX_GENERATOR_PER_TEST_ITERATIONS = bad
      mockOrgWithBudgets({ iterationsPerScript: 12 })
      // Env malformed → parseStrictPositiveInt returns null → no cap →
      // the org value passes straight through.
      const budget = await resolveGeneratorBudget(ORG_ID)
      expect(budget).toBe(12)
    },
  )
})

describe('resolveHealerBudget', () => {
  it('uses org iterationsPerHeal when set, no env', async () => {
    mockOrgWithBudgets({ iterationsPerHeal: 15 })
    const budget = await resolveHealerBudget(ORG_ID)
    expect(budget).toBe(15)
  })

  it('caps org value at env when env is lower', async () => {
    process.env.MAX_HEALER_PER_ATTEMPT_ITERATIONS = '8'
    mockOrgWithBudgets({ iterationsPerHeal: 25 })
    const budget = await resolveHealerBudget(ORG_ID)
    expect(budget).toBe(8)
  })

  it('keeps org value when env is higher', async () => {
    process.env.MAX_HEALER_PER_ATTEMPT_ITERATIONS = '50'
    mockOrgWithBudgets({ iterationsPerHeal: 15 })
    const budget = await resolveHealerBudget(ORG_ID)
    expect(budget).toBe(15)
  })

  it('uses the AppSettings value over a set env var', async () => {
    process.env.MAX_HEALER_PER_ATTEMPT_ITERATIONS = '25'
    mockOrgEmpty()
    mockAppSettingsBudgets({ iterationsPerHeal: 14 })
    // Org unset → AppSettings wins over env. Env ceiling 25 not
    // binding. Result: 14.
    const budget = await resolveHealerBudget(ORG_ID)
    expect(budget).toBe(14)
  })

  it('does NOT clamp an AppSettings value above the env ceiling', async () => {
    process.env.MAX_HEALER_PER_ATTEMPT_ITERATIONS = '8'
    mockOrgEmpty()
    mockAppSettingsBudgets({ iterationsPerHeal: 30 })
    // Org unset → AppSettings (Global Admin) 30 wins. Env ceiling 8
    // does NOT cap the superadmin tier. Result: 30.
    const budget = await resolveHealerBudget(ORG_ID)
    expect(budget).toBe(30)
  })

  it('prefers the org value over an AppSettings value', async () => {
    mockOrgWithBudgets({ iterationsPerHeal: 15 })
    mockAppSettingsBudgets({ iterationsPerHeal: 40 })
    const budget = await resolveHealerBudget(ORG_ID)
    expect(budget).toBe(15)
  })

  it('still clamps an org value above env even with an AppSettings value set', async () => {
    process.env.MAX_HEALER_PER_ATTEMPT_ITERATIONS = '8'
    mockOrgWithBudgets({ iterationsPerHeal: 25 })
    mockAppSettingsBudgets({ iterationsPerHeal: 14 })
    // Org wins as the active tier. Env ceiling 8 binds it. Result: 8.
    const budget = await resolveHealerBudget(ORG_ID)
    expect(budget).toBe(8)
  })

  it('falls back to env when org has no preference', async () => {
    process.env.MAX_HEALER_PER_ATTEMPT_ITERATIONS = '7'
    mockOrgEmpty()
    const budget = await resolveHealerBudget(ORG_ID)
    expect(budget).toBe(7)
  })

  it('falls back to default when org and env unset', async () => {
    mockOrgEmpty()
    const budget = await resolveHealerBudget(ORG_ID)
    expect(budget).toBe(DEFAULT_RUN_BUDGETS.iterationsPerHeal)
  })

  it.each(['1.5', '10foo', '  ', '-3', '0x10', '1e2', '0'])(
    'treats a malformed MAX_HEALER_PER_ATTEMPT_ITERATIONS value %j as unset',
    async (bad) => {
      process.env.MAX_HEALER_PER_ATTEMPT_ITERATIONS = bad
      mockOrgWithBudgets({ iterationsPerHeal: 15 })
      // Env malformed → parseStrictPositiveInt returns null → no cap →
      // the org value passes straight through.
      const budget = await resolveHealerBudget(ORG_ID)
      expect(budget).toBe(15)
    },
  )
})

describe('clampTestsPerRun', () => {
  afterEach(() => { delete process.env.MAX_TEST_CASES_HARD_CAP })

  it('holds a count between 1 and the ceiling in force', () => {
    process.env.MAX_TEST_CASES_HARD_CAP = '8'
    expect(clampTestsPerRun(0)).toBe(1)
    expect(clampTestsPerRun(3)).toBe(3)
    expect(clampTestsPerRun(50)).toBe(8)
  })

  it('leaves a fraction alone, which only Resume drops before calling it', () => {
    // The planner passes its number as it is; changing that here would
    // change what the planner does.
    expect(clampTestsPerRun(2.5)).toBe(2.5)
  })
})
