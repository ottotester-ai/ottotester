/**
 * Iteration-budget resolver — single seam where the pipeline asks
 * "how many AgentRunner iterations does this phase get for this org?"
 *
 * Resolution model (org > AppSettings > env > built-in, with env
 * acting as a CEILING on the ORG TIER ONLY):
 *   1. Org settings via UI = the active value. Operators experiment
 *      here without touching env or restarting. An org admin can
 *      request anything via the UI, so env clamps THIS tier — the
 *      runaway-experiment guard.
 *   2. AppSettings doc (Global Admin → Budgets) = the app-wide
 *      default a superadmin picked. Sits above env so a Global Admin
 *      value actually takes effect even though `.env.example` ships
 *      the per-agent iteration settings set by
 *      default — which would otherwise shadow this tier. The
 *      Global Admin → Budgets page is superadmin-only — the same
 *      trust tier as whoever sets the env vars and runs deploys — so
 *      a superadmin value above env is a deliberate, authorized act,
 *      NOT a runaway. The env ceiling does NOT clamp this tier.
 *   3. Env var if set = the fallback when neither org nor AppSettings
 *      expresses a preference. ALSO the safety ceiling for the org
 *      tier above. It is no longer a cap on the Global Admin value.
 *   4. Built-in `DEFAULT_RUN_BUDGETS` = the floor when nothing above
 *      has a value.
 *
 * Because `??` collapses tier provenance, the resolver cannot apply
 * the ceiling to a `??`-cascaded value — "is this number from the org
 * or from AppSettings?" is unanswerable after the cascade. Each
 * resolver therefore branches per tier:
 *   org set       → applyEnvCeiling(orgValue, env)   — clamped
 *   AppSettings   → appSettingsValue                 — NOT clamped
 *   neither       → env ?? builtIn                   — unchanged
 *
 * Planner is special: every tier of it, env included, is a rate per
 * test, and the run's limit is that rate × `maxTestCases`. The env
 * ceiling is applied to the org's rate before multiplying, so it caps
 * the org at the same steps per test it grants by default. Env was
 * once a fixed total for the whole run, which left a run of several
 * tests with one test's worth of steps. Healer and generator caps are
 * flat per-AgentRunner-invocation numbers.
 *
 * What runs use when the org sets nothing comes from one helper,
 * {@link resolveOrgDefaultRunBudgets}, which the org Settings read
 * also uses to fill its form, so the screen cannot show one number
 * while runs use another.
 *
 * Org doc is upserted on first read — fresh orgs get an empty row;
 * the resolver supplies built-ins/env until the user chooses values
 * via Settings → Run budgets. (No `$setOnInsert: { runBudgets: ... }`
 * prefill, so "user chose 5" is distinguishable from "row has no
 * preference and we should fall through.")
 *
 * This enforcement path is UNCHANGED by the entitlement
 * gating of the Run Budgets editor. Gating the `runBudgets.configure`
 * feature hides the *configuration surface* (the Org Settings tab +
 * its routes) only; this resolver still runs on every pipeline phase
 * for every org and applies the resolved caps with their defaults.
 * An org that can't see the editor simply never has a `runBudgets`
 * preference set, so the resolver falls through to env/built-ins —
 * exactly today's behavior for an org that never visited the tab.
 * Do NOT add a feature check here: enforcement must never be disabled.
 */
import * as orgSettingsRepo from '@server/domain/orgs/settings/orgSettingsRepository.js'
import {
  DEFAULT_RUN_BUDGETS,
  type IOrganizationSettings,
  type IRunBudgets,
} from '@server/domain/orgs/settings/orgSettingsRepository.js'
import { resolveDefaultRunBudgets } from '@server/db/models/AppSettings.js'

/** Get-or-create the settings doc for `orgId`. Atomic upsert — two
 * concurrent first-time readers both observe the same row instead of
 * racing into duplicate-key errors. New rows materialize with NO
 * `runBudgets` populated; resolver falls through to env/built-in.
 *
 * Thin wrapper over `orgSettingsRepo.getOrCreateByOrgId` so the existing
 * `getOrCreateOrgSettings` re-export from `application/budgets/index.ts`
 * (consumed by `routes/orgs.ts`) keeps its call signature. */
export async function getOrCreateOrgSettings(orgId: string): Promise<IOrganizationSettings> {
  return orgSettingsRepo.getOrCreateByOrgId(orgId)
}

/** Reject anything that isn't a clean positive integer string —
 * `parseInt` would silently coerce "1.5" → 1 and "10foo" → 10, which
 * would deploy a different cap than the operator typed. On malformed
 * input we return null and the resolver falls through to the next
 * tier, which is safer than running with a corrupted value. */
function parseStrictPositiveInt(raw: string | undefined): number | null {
  if (raw === undefined) return null
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const n = Number(trimmed)
  return Number.isInteger(n) && n > 0 ? n : null
}

function parseEnvInt(name: string): number | null {
  return parseStrictPositiveInt(process.env[name])
}

/** Apply env as a ceiling on top of an ORG-TIER desired value.
 * Env-as-cap is the operator's safety net against the org tier
 * specifically: an org admin can request anything via the UI, but
 * env-set values clamp that number so a runaway experiment can't
 * burn the deployment. It is NOT applied to the AppSettings (Global
 * Admin) tier — a superadmin setting a budget above env is a
 * deliberate, authorized act. Env unset = no cap. */
function applyEnvCeiling(desired: number, envCap: number | null): number {
  return envCap !== null ? Math.min(desired, envCap) : desired
}

/** AppSettings-doc (Global Admin → Budgets) value for the given
 * budget field, or `null` when the operator hasn't pinned it.
 *
 * The cascade tier this fills is: org > **AppSettings** > env >
 * built-in. It returns ONLY the AppSettings-doc value — the `?? env`
 * and `?? DEFAULT_RUN_BUDGETS[field]` tiers are applied by the call
 * sites after it. Previously this helper bundled "AppSettings-doc
 * ?? built-in", which placed it *below* env in the cascade and made
 * a Global Admin value structurally unreachable whenever the env
 * var was set — the standard deployment, since `.env.example` ships
 * those vars. Keeping it unbundled lets env sit between the
 * AppSettings doc and the built-in floor.
 *
 * A value returned here is also exempt from the env ceiling: the
 * resolver branches on tier provenance and applies `applyEnvCeiling`
 * to the org tier only, never to an AppSettings value. */
function appSettingsDefault(
  field: 'iterationsPerTestCase' | 'iterationsPerScript' | 'iterationsPerHeal',
): number | null {
  return resolveDefaultRunBudgets()[field].value
}

type RunBudgetField = keyof IRunBudgets

/** The env var that is both the default and the org-tier ceiling for
 * each field, one per agent. Each name says which agent it limits and
 * what it counts, because the old names said neither and were misread:
 * the planner's was taken for a run total. */
const ENV_FOR_FIELD: Record<RunBudgetField, string> = {
  iterationsPerTestCase: 'MAX_PLANNER_PER_TEST_ITERATIONS',
  iterationsPerScript: 'MAX_GENERATOR_PER_TEST_ITERATIONS',
  iterationsPerHeal: 'MAX_HEALER_PER_ATTEMPT_ITERATIONS',
}

/** Where a resolved budget came from. */
export type RunBudgetSource = 'org' | 'globalAdmin' | 'server' | 'builtIn'

/** What one field resolves to when the org has no value of its own:
 * the Global Admin default, else the env var, else the built-in. The
 * single place that order lives, shared by the run resolvers below
 * and by {@link resolveOrgDefaultRunBudgets}. */
function unsetOrgValue(field: RunBudgetField): { value: number; source: Exclude<RunBudgetSource, 'org'> } {
  const globalAdmin = appSettingsDefault(field)
  if (globalAdmin != null) return { value: globalAdmin, source: 'globalAdmin' }
  return belowGlobalAdmin(field)
}

/** What one field falls to with no Global Admin value either: the env
 * var, else the built-in. */
function belowGlobalAdmin(field: RunBudgetField): { value: number; source: 'server' | 'builtIn' } {
  const env = parseEnvInt(ENV_FOR_FIELD[field])
  if (env != null) return { value: env, source: 'server' }
  return { value: DEFAULT_RUN_BUDGETS[field], source: 'builtIn' }
}

/** One field's value for an org that sets none, where it comes from, and
 * what it would be with the Global Admin value cleared. */
export interface OrgDefaultRunBudget {
  value: number
  source: Exclude<RunBudgetSource, 'org'>
  ifGlobalAdminCleared: { value: number; source: 'server' | 'builtIn' }
}

/** Each field's {@link OrgDefaultRunBudget}. The Global Admin Budgets
 * page shows these, so it names the value runs use and what an empty box
 * falls back to from the same order the runs use, rather than guessing
 * "the built-in default" when the server's setting comes first. */
export function resolveOrgDefaultRunBudgetSources(): Record<RunBudgetField, OrgDefaultRunBudget> {
  const one = (field: RunBudgetField): OrgDefaultRunBudget => ({
    ...unsetOrgValue(field),
    ifGlobalAdminCleared: belowGlobalAdmin(field),
  })
  return {
    iterationsPerTestCase: one('iterationsPerTestCase'),
    iterationsPerScript: one('iterationsPerScript'),
    iterationsPerHeal: one('iterationsPerHeal'),
  }
}

/** Each field's value when the org sets none, which is what runs use
 * for an org that never saved the Run budgets form. The org Settings
 * read fills its unset fields from this and shows it as each field's
 * default. Filling them with the built-ins instead showed a lower
 * number than runs use, and saving the form then pinned it. */
export function resolveOrgDefaultRunBudgets(): IRunBudgets {
  return {
    iterationsPerTestCase: unsetOrgValue('iterationsPerTestCase').value,
    iterationsPerScript: unsetOrgValue('iterationsPerScript').value,
    iterationsPerHeal: unsetOrgValue('iterationsPerHeal').value,
  }
}

/** What to store when an org saves its Run budgets form.
 *
 * The form shows every field filled in, inherited ones included, and
 * sends them all back. Storing an inherited value as the org's own would
 * freeze it, and the server setting caps an org's own value but not a
 * Global Admin one, so an untouched save could lower a run's limit (a
 * Global Admin 12 per test under a server setting of 10 would drop from
 * 12 to 10). So a field is stored only when the org already had its own
 * value or the admin changed it from the default. Otherwise it stays
 * unset and keeps following the default. */
export function runBudgetsToStore(
  submitted: IRunBudgets,
  current: IRunBudgets | undefined,
  defaults: IRunBudgets,
): IRunBudgets {
  const out: IRunBudgets = {}
  for (const field of Object.keys(ENV_FOR_FIELD) as RunBudgetField[]) {
    const value = submitted[field]
    if (value == null) continue
    if (current?.[field] != null || value !== defaults[field]) out[field] = value
  }
  return out
}

/** The budget settings' old names. Neither is read as a fallback. The
 * planner one was a total for the whole run, so carrying its value over
 * would silently turn "10 for the whole run" into "10 per test". The
 * shared one fed both the generator and the healer, so it has no single
 * new name to carry over to. */
const RETIRED_BUDGET_SETTINGS: ReadonlyArray<{ name: string; was: string; instead: string }> = [
  {
    name: 'MAX_PLANNER_ITERATIONS',
    was: 'It was a total for the whole run.',
    instead: `${ENV_FOR_FIELD.iterationsPerTestCase} (planner steps per test)`,
  },
  {
    name: 'MAX_AGENT_ITERATIONS',
    was: 'It was shared by the generator and the healer.',
    instead:
      `${ENV_FOR_FIELD.iterationsPerScript} (generator steps per test) and ` +
      `${ENV_FOR_FIELD.iterationsPerHeal} (healer steps per attempt)`,
  },
]

/** Say once, at startup, for each old budget setting that is still set,
 * that it is ignored and what to set instead. Returns how many it warned
 * about. Called from the server's boot sequence, so a deployment that kept
 * an old name finds out on its next restart rather than from runs that
 * stop early. */
export function warnRetiredRunBudgetSettings(): number {
  let warned = 0
  for (const setting of RETIRED_BUDGET_SETTINGS) {
    if (!process.env[setting.name]?.trim()) continue
    console.warn(
      `[settings] ${setting.name} is no longer read and is ignored. ${setting.was} ` +
        `Set ${setting.instead} instead.`,
    )
    warned++
  }
  return warned
}

/** One flat per-invocation budget (generator or healer): the org's
 * value capped by env, else the unset-org value. The env ceiling
 * clamps the org tier only — a superadmin's Global Admin value is
 * authorized to exceed it. */
async function resolveFlatBudget(
  orgId: string,
  field: 'iterationsPerScript' | 'iterationsPerHeal',
): Promise<number> {
  const settings = await getOrCreateOrgSettings(orgId)
  const orgValue = settings.runBudgets?.[field]
  if (orgValue != null) {
    // Org tier — clamped to the env ceiling (runaway-experiment guard).
    return applyEnvCeiling(orgValue, parseEnvInt(ENV_FOR_FIELD[field]))
  }
  return unsetOrgValue(field).value
}

/** The planner's step limit for one run, with how it was worked out,
 * so the planner can log it. */
export interface PlannerBudget {
  /** The limit: `perTest × tests`, plus `prerequisiteRoom` tests' worth. */
  steps: number
  perTest: number
  tests: number
  /** How many tests' worth of extra steps the limit holds for prerequisite
   * tests: one per test asked for when the run plans them automatically,
   * else 0. Shared room, not a budget for each prerequisite test. */
  prerequisiteRoom: number
  source: RunBudgetSource
  /** The org's own per-test value, when the env ceiling lowered it to
   * `perTest`. Absent when nothing was lowered. */
  orgPerTestBeforeCap?: number
}

/** Planner budget: a per-test rate × `maxTestCases`, at every tier.
 *
 * The org's rate is capped by env before multiplying, so env limits
 * the org to the steps per test it grants by default, never to one
 * test's worth for the whole run. A superadmin's Global Admin rate is
 * not capped. `maxTestCases` is already clamped to the hard cap
 * at the planner call site; a value below 1 counts as 1.
 *
 * With `planPrerequisiteTests` on (a Create Tests template's
 * "Automatically plan prerequisite tests", ADR 0041) the limit doubles:
 * one more test's worth of steps per test asked for, shared, since the
 * planner's limit is fixed before it knows how many prerequisite tests it
 * will add. The cap rule is unchanged: it lowers the org's per-test number
 * before anything is multiplied. */
export async function resolvePlannerBudget(
  orgId: string,
  maxTestCases: number,
  /** Required, so no caller gets a limit without the extra room by
   * leaving it out: a Create Tests run passes its template's setting. */
  planPrerequisiteTests: boolean,
): Promise<PlannerBudget> {
  const tests = Math.max(1, maxTestCases)
  const prerequisiteRoom = planPrerequisiteTests ? tests : 0
  const settings = await getOrCreateOrgSettings(orgId)
  const orgPerTest = settings.runBudgets?.iterationsPerTestCase

  if (orgPerTest != null) {
    // Org tier — clamped to the env ceiling (runaway-experiment guard).
    const perTest = applyEnvCeiling(orgPerTest, parseEnvInt(ENV_FOR_FIELD.iterationsPerTestCase))
    return {
      steps: perTest * (tests + prerequisiteRoom),
      perTest,
      tests,
      prerequisiteRoom,
      source: 'org',
      ...(perTest < orgPerTest ? { orgPerTestBeforeCap: orgPerTest } : {}),
    }
  }
  const unset = unsetOrgValue('iterationsPerTestCase')
  return { steps: unset.value * (tests + prerequisiteRoom), perTest: unset.value, tests, prerequisiteRoom, source: unset.source }
}

/** The words for a limit's extra room, for example ", plus room for 3
 * prerequisite tests", or nothing when it has none. Shared by the run log
 * line and the out-of-steps reason, so the two say the same thing. */
export function prerequisiteRoomWords(budget: Pick<PlannerBudget, 'prerequisiteRoom'>): string {
  const room = budget.prerequisiteRoom
  return room > 0 ? `, plus room for ${room} prerequisite ${room === 1 ? 'test' : 'tests'}` : ''
}

/** Plain words for where the per-test number came from. The run log is
 * read by testers, so these name the screen or the server, not the env
 * var; `.env.example` maps "the server's setting" to the variable. */
const SOURCE_WORDS: Record<RunBudgetSource, string> = {
  org: "set in this organization's Run budgets",
  globalAdmin: 'set as the Global Admin default',
  server: "set by the server's setting",
  builtIn: 'the built-in default',
}

/** The planner's log line for its limit, for example
 * "Planner limit 30 steps: 10 per test × 3 tests, set by the server's
 * setting". A run that stops at its limit is otherwise hard to explain
 * from the log alone. */
export function describePlannerBudget(budget: PlannerBudget): string {
  const tests = `${budget.tests} ${budget.tests === 1 ? 'test' : 'tests'}`
  const line = `Planner limit ${budget.steps} steps: ${budget.perTest} per test × ${tests}${prerequisiteRoomWords(budget)}, ${SOURCE_WORDS[budget.source]}`
  return budget.orgPerTestBeforeCap != null
    ? `${line}, lowered from ${budget.orgPerTestBeforeCap} per test to the server's limit`
    : line
}

/** Generator budget: per-AgentRunner-invocation. Org chooses, then
 * the AppSettings (Global Admin) default, then env, then built-in. */
export async function resolveGeneratorBudget(orgId: string): Promise<number> {
  return resolveFlatBudget(orgId, 'iterationsPerScript')
}

/** Healer budget: per-AgentRunner-invocation. Org chooses, then the
 * AppSettings (Global Admin) default, then env, then built-in. */
export async function resolveHealerBudget(orgId: string): Promise<number> {
  return resolveFlatBudget(orgId, 'iterationsPerHeal')
}

/** Built-in ceiling on AI-planned test cases per run.
 *
 * The floor everything falls back to, not the value in force — read
 * {@link resolveMaxTestCasesHardCap} for that. */
export const DEFAULT_MAX_TEST_CASES_HARD_CAP = 5

/**
 * The ceiling in force, from `MAX_TEST_CASES_HARD_CAP`.
 *
 * This was a literal here and a second literal in the browser bundle,
 * so changing it meant editing two files and shipping a build, and
 * editing one of them was worse than editing neither: raise it on the
 * server and the input still refuses the bigger number; raise it in the
 * browser and the run quietly clamps back down.
 *
 * The server is now the only place the number lives. The browser asks
 * for it (`GET /test-runs/limits`) and holds no fallback of its own —
 * a second 5 in the bundle is the duplicate this removed.
 *
 * Read at call time, like the other run knobs, so a change takes effect
 * without a rebuild. A missing, unparseable, or below-1 value falls
 * back to the built-in rather than to 0, which would plan nothing at
 * all and look like a hang.
 */
export function resolveMaxTestCasesHardCap(): number {
  // `parseEnvInt`, not `parseInt`. The loose one takes the leading
  // digits of "10foo" and the whole part of "1.5", so a typo would run
  // a different ceiling than the operator typed and say nothing. The
  // strict parser above exists for that reason; this reuses it rather
  // than repeating a weaker version of it.
  return parseEnvInt('MAX_TEST_CASES_HARD_CAP') ?? DEFAULT_MAX_TEST_CASES_HARD_CAP
}

/**
 * A run's test count held between 1 and the ceiling in force. The one
 * place both the planner and Resume clamp, so the two cannot drift.
 *
 * Callers read their own number first, on purpose. Resume reads a missing
 * value as 1 and drops any fraction; the planner does neither. Folding
 * those into here would change what one of them does.
 */
export function clampTestsPerRun(asked: number): number {
  return Math.min(Math.max(asked, 1), resolveMaxTestCasesHardCap())
}
