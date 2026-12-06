/**
 * buildRunRequest — translate a {templateId, perCallFields} trigger input
 * into a fully-populated TestRunRequest + BrowserConfig that the
 * orchestrator can consume.
 *
 * Replaces `buildReplayRequest`, which
 * accepted {variantId, testCaseIds?, suiteId?} and used hardcoded
 * BrowserConfig constants (chromium / headless:true / 5000ms) for every
 * run regardless of what the operator had configured on the template.
 *
 * The new contract: every trigger path sends exactly
 * { templateId, callbackUrl?, buildTag?, buildMetadata? }. The
 * RunTemplate is the single source of truth for every execution setting.
 * This builder loads the RunTemplate by id, branches on `kind`, and
 * constructs the full TestRunRequest from template fields. The hardcoded
 * constants disappear.
 *
 * For replay templates the test-case selection is also derived from the
 * template's `suiteId` / `testCaseIds` fields, resolved at trigger time
 * so a suite's latest members run.
 *
 * Every path that starts a run builds it here: the in-app and v1
 * triggers, the CI trigger, pipeline runs and the scheduler. The
 * scheduler once kept its own copy, which fell behind and dropped
 * settings such as both pauses. A setting a run needs is added here,
 * never at a caller.
 *
 * Does NOT persist the TestRun row — that's the caller's job, keeping
 * the same separation established by the old buildReplayRequest.
 *
 * Layer: application/ (orchestration), not infrastructure/. Reads from
 * three domain repositories (runTemplate, variant, application, suite).
 */
import { filterIdsInApplication } from '@server/domain/candidateTests/candidateTestRepository.js'
import * as runTemplateRepo from '@server/domain/runTemplates/runTemplateRepository.js'
import * as variantRepo from '@server/domain/variants/variantRepository.js'
import * as applicationRepo from '@server/domain/applications/applicationRepository.js'
import * as suiteRepo from '@server/domain/testSuites/suiteRepository.js'
import { testCaseRepo } from '@server/domain/testCases/index.js'
import { validateCallbackUrl } from '@server/application/ci/validation.js'
import type { TestRunRequest } from '@server/types/index.js'
import type { BrowserConfig } from '@server/infrastructure/playwright/index.js'
import type { AnyRunTemplate, IReplayRunTemplate } from '@server/domain/runTemplates/runTemplateRepository.js'
import { DEFAULT_PLAYWRIGHT_TIMEOUT_MS, effectiveBrowserStepTimeoutMs, MIN_BROWSER_STEP_TIMEOUT_MS } from '@server/domain/runTemplates/timeoutDefaults.js'
import { CAPTURE_MODES, nonBooleanSetting } from '@server/db/models/RunTemplate.js'
import { secondsInWords } from '@ottotester/shared-types'
import { clampTestsPerRun } from '@server/application/budgets/resolver.js'
import { skipRestSuiteProblem } from '@server/application/pipeline/runArtifacts.js'

// ── Input / output types ───────────────────────────────────────────────

/** Per-call fields that ride alongside every trigger, regardless of
 * template kind. Only these fields belong in the trigger body —
 * everything else is owned by the RunTemplate. */
export interface TriggerInput {
  templateId: string
  /** Webhook callback URL override. When set, the workspace's
   * registered webhook integration's URL is replaced by this for
   * THIS run only; the integration's secret still signs the payload.
   * Omitting falls back to the integration's stored URL. Validated
   * against the same `validateCallbackUrl` predicate the CRUD route
   * uses — http/https only, must parse as a URL. */
  callbackUrl?: string
  /** Build identifier (commit SHA / version tag). Persisted on
   * `TestRun.tags.release` and passed through to the webhook payload. */
  buildTag?: string
  /** Free-form metadata from the CI (branch, PR number, provider URL,
   * etc.). Closure-only — surfaces in the webhook payload, not
   * persisted on the TestRun. */
  buildMetadata?: Record<string, unknown>
  /**
   * Per-run target URL override. When set, the resolved
   * `TestRunRequest.targetUrl` is THIS value instead of `variant.baseUrl`.
   * The variant's persisted `baseUrl` is NEVER mutated — the override is
   * scoped to the single run. Used by the deployment_status trigger path
   * so tests hit the URL the deploy platform actually deployed to
   * (`deployment_status.environment_url`), not the customer's stale dev
   * environment URL.
   *
   * Absent / undefined → falls back to `variant.baseUrl` (existing
   * behavior). Checked by `targetUrlProblem` in `buildRunRequest`: it is
   * not only set from a signed webhook. Both run-start routes and the CI
   * pipelines route pass it straight from the caller's request body.
   */
  targetUrlOverride?: string

  /**
   * Per-run candidate picks. When present, THESE are the
   * candidates the planner seeds from, instead of whatever the generation
   * template has saved.
   *
   * Same shape and same promise as `targetUrlOverride` above: scoped to one
   * run, and the template's own `pickedCandidateIds` is NEVER written. That
   * is the whole reason this field exists rather than the UI patching the
   * template before triggering. Accepting a few suggestions on the Proposed
   * tab must not silently change what tonight's scheduled run does, and a
   * saved template is shared by every future trigger of it.
   *
   * Generation runs only — a replay or resume run has no planner phase to
   * seed, so the field is ignored on those branches rather than erroring.
   * An empty array is treated as absent: "the operator picked nothing" and
   * "the operator did not use the picker" want the same behavior, which is
   * to fall back to the template.
   */
  pickedCandidateIds?: string[]

  /**
   * Settings for THIS run only, laid over the template's saved values.
   * Nothing is written back — the template is read, copied, and the copy
   * is what the run uses.
   *
   * This is what makes the manual dialog's two buttons different: Run
   * sends the edits here, Save and run writes them first and sends
   * nothing. Per-call settings were once removed for a good reason — the
   * template had stopped being the source of truth — and the answer to
   * "run once with something different" became "make another template",
   * which is how the list grew. A copy that never persists gives back the
   * one-off without giving back the drift.
   *
   * Only honored for a template in the manual pool. A scheduler or CI
   * template is started by something nobody is watching, so a per-run
   * change to one has no author and no audience; the template pools are
   * what make that distinction expressible. Sending one anyway is a 400
   * rather than a silent drop, matching how removed trigger fields are
   * refused.
   *
   * Identity is not overridable — see `RUN_SETTINGS_NOT_OVERRIDABLE`.
   */
  settingsOverride?: Record<string, unknown>
}

/** Fields a per-run override may never carry. These say
 * WHICH template this is and who owns it, not HOW the run behaves, and
 * letting a request restate them would turn a settings override into a
 * way to run against another workspace's variant. Everything else on the
 * template is a setting and is fair game for one run.
 *
 * A denylist rather than an allowlist on purpose: the settings surface is
 * per-kind and grows (three kinds, roughly thirty fields between them),
 * and an allowlist that someone forgets to extend fails by silently
 * dropping the operator's edit — the exact failure mode that is hardest
 * to notice from the screen. This list, by contrast, is the fixed part. */
/** Settings the builder reads as numbers, with what each one means to a
 * person. Nothing between the browser and here validates a request body —
 * the routes cast it — so a string where a number belongs would travel all
 * the way into the browser config and surface as a run that fails for a
 * reason having nothing to do with the tests.
 *
 * Listed explicitly rather than inferred from the stored row, because the
 * stored row may not carry an optional field at all, and that absence is
 * exactly when there is nothing to compare against. */
const NUMERIC_RUN_SETTINGS: Record<string, string> = {
  playwrightTimeout: 'the time limit per test',
  browserStepTimeout: 'the time limit per browser action',
  assertionTimeout: 'the wait for each check',
  interTestDelayMs: 'the pause between tests',
  slowMotionMs: 'the pause between steps',
  maxTestCases: 'how many tests to write',
}

/**
 * How many unfinished tests one Resume run takes: the stored number, held
 * between 1 and the per-run ceiling.
 *
 * A template with no number is read as 1. Templates saved before the field
 * existed have none, and 1 is what they have always done, so reading a
 * missing value as anything bigger would raise what a scheduled Resume
 * spends without anyone choosing it. New templates store their number when
 * they are created instead.
 *
 * The ceiling is the same one the planner holds a Create run to, read at
 * call time. Without it a template saved through the API with a large
 * number would take that many tests in one run.
 */
/**
 * The browser settings for a run whose agents plan or write: the time
 * limit per test, and the limit per browser action, which is never more
 * than the time limit per test.
 *
 * Settings saved before the action limit existed have none, and a
 * one-run override may lower the per-test limit under the saved action
 * limit. Both land here, where the smaller of the two is used rather than
 * the run refused: a run that worked before the update keeps working.
 */
export function browserConfigForAgents(t: { playwrightTimeout?: number; browserStepTimeout?: number | null }): BrowserConfig {
  const timeout = t.playwrightTimeout || DEFAULT_PLAYWRIGHT_TIMEOUT_MS
  return {
    type: 'chromium',
    headless: true,
    timeout,
    stepTimeout: effectiveBrowserStepTimeoutMs(t.browserStepTimeout, timeout),
  }
}

export function resumeTestsPerRun(stored: number | undefined): number {
  const asked = Number.isFinite(stored) ? Math.floor(stored!) : 1
  return clampTestsPerRun(asked)
}

/** Settings whose shape is known by NAME rather than by what happens to be
 * stored, with what each one means to a person.
 *
 * The general check below compares an override against the value already
 * saved, which is self-maintaining but blind to a field the stored row does
 * not carry. `testCaseIds` is exactly that on a resume template, whose
 * schema has no such field by design — and it is the one an override is
 * most likely to send there, because that is how "Write this test" names
 * one test. Left unchecked, a string where a list belongs
 * reached the resume branch and threw, turning a bad request into a 500. */
const LIST_OF_IDS_RUN_SETTINGS: Record<string, string> = {
  testCaseIds: 'the tests to run',
  // Same hole as testCaseIds, for the same reason: a fresh resume template
  // deliberately leaves `phaseFilter` unset — unset means every phase — so
  // the shape check has nothing to compare against on the one path most
  // likely to send it. "Run and fix" sends it to narrow a run to execute
  // and heal.
  phaseFilter: 'the phases to run',
  // Only Create Tests templates store it, so a resume template has nothing
  // to compare an override against.
  testDataSetIds: 'the Test Data Sets to use',
}

/** The capture settings, checked by name against their three choices. A
 * template saved before one of them existed (video, for one) stores
 * nothing to compare against, and this path never saves, so the schema's
 * own list of choices never sees the value either. An omitted setting
 * keeps the saved one; a blank, null or unknown one is refused. */
const CAPTURE_CHOICE_SETTINGS: Record<string, string> = {
  captureTrace: 'Trace capture',
  captureScreenshot: 'Screenshot capture',
  captureVideo: 'Video capture',
}

export const RUN_SETTINGS_NOT_OVERRIDABLE = [
  '_id',
  'id',
  'kind',
  'pool',
  'workspaceId',
  'variantId',
  'applicationId',
  'isDefault',
  'wasOrphaned',
  'createdAt',
  'updatedAt',
  '__v',
] as const

/** The set of request-body fields that must NOT appear in a v1 trigger
 * body, now that the template owns every setting. Presence of any of
 * these keys triggers a 400 so callers discover the breakage immediately
 * rather than silently sending fields that are now ignored. */
export const REMOVED_TRIGGER_FIELDS = [
  'variantId',
  'suiteId',
  'testCaseIds',
  'browser',
  'browserType',
  'headless',
  'captureTrace',
  'captureScreenshot',
  // Never accepted here, but refused like its siblings: sent beside
  // templateId it would otherwise be ignored without a word.
  'captureVideo',
  'healOnFailure',
  'logLevel',
  'testDataMode',
] as const

export interface BuiltRunRequest {
  request: TestRunRequest
  browserConfig: BrowserConfig
  workspaceId: string
  applicationId: string
  /** The resolved template — useful for callers that need to stamp
   * templateId on the TestRun row (e.g. v1 route pre-create). */
  template: AnyRunTemplate
  /** The suite this run's tests were taken from, or `''` when they were
   * not taken from a suite: All tests, a chosen list of tests, a pinned
   * re-run, or a run that writes or resumes tests. It reflects the
   * one-run settings too, since the Run Suite page picks its suite that
   * way without saving it. Every start path saves this on the run, and
   * the suite filters and the suite's run rules read it from there. */
  suiteId: string
}

/** Thrown by buildRunRequest for 400/404/409/410 domain errors (409: every
 * test selected for a generation run was dropped).
 * The route layer maps httpStatus → HTTP response code and spreads
 * `detail` into the JSON body (so the 410 path can surface
 * { archived, archivedAt, restoreUrl } for CI step failure logs). */
export class TriggerInputError extends Error {
  readonly detail?: Record<string, unknown>

  constructor(
    message: string,
    readonly httpStatus: 400 | 404 | 409 | 410,
    detail?: Record<string, unknown>,
  ) {
    super(message)
    this.detail = detail
  }
}

/** Why a per-run address can't be used, or null when it can. The run's
 * browser opens it in place of the variant's own address, so only a full
 * web address is accepted. Exported for the trigger routes' tests. */
export function targetUrlProblem(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return 'The address to test must be a full web address, starting with http:// or https://.'
  }
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return `"${value}" is not a web address. Use a full address, starting with http:// or https://.`
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return 'The address to test must start with http:// or https://.'
  }
  // Saved tests open pages as the path under this address (`appUrl`), so a
  // `?` or `#` part on it would be dropped from every page but the first.
  if (parsed.search || parsed.hash) {
    return 'The address to test can\'t end with a ? or # part. Use the address the app\'s pages are under, such as https://example.com/app/.'
  }
  return null
}

// ── Per-run settings override ──────────────────────────────────────────

/** Return the template the run should actually use: the stored one when
 * there is no override, or a copy of it carrying the override's values.
 *
 * The stored document is never mutated and never written. That is the
 * whole promise of the Run button — the operator changed something for
 * this run, and the saved settings are exactly where they were.
 *
 * Throws 400 rather than ignoring the override when it cannot be honored,
 * so an operator never watches a run that quietly used different settings
 * than the ones on their screen. */
export function applyRunSettingsOverride(
  stored: AnyRunTemplate,
  override: Record<string, unknown> | undefined,
): AnyRunTemplate {
  if (!override || Object.keys(override).length === 0) return stored

  if (stored.pool !== 'manual') {
    throw new TriggerInputError(
      'These settings can only be changed for a run you start yourself. ' +
        'Scheduled runs and CI runs use their own saved settings.',
      400,
    )
  }

  const blocked = RUN_SETTINGS_NOT_OVERRIDABLE.find((key) => key in override)
  if (blocked) {
    // The message reaches an operator's toast verbatim, so it says what
    // happened in their words; the field name goes in `detail`, where a
    // contributor reading the log can still find it.
    throw new TriggerInputError(
      'One of the settings sent for this run is not something a run can change, so the run was not started.',
      400,
      { field: blocked },
    )
  }

  for (const [key, value] of Object.entries(override)) {
    // A number that is not a number reaches the browser config and comes
    // back as a run that failed for a reason unrelated to the tests.
    const numericLabel = NUMERIC_RUN_SETTINGS[key]
    if (numericLabel !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) {
      throw new TriggerInputError(
        `${numericLabel} has to be a number of at least zero.`,
        400,
        { field: key, received: typeof value },
      )
    }
    // The browser action limit has the floor a saved one has. A run never
    // uses more than the time limit per test, but a one-run value under the
    // floor would get past the check the template save makes.
    if (key === 'browserStepTimeout' && (value as number) < MIN_BROWSER_STEP_TIMEOUT_MS) {
      throw new TriggerInputError(
        `${numericLabel} has to be at least ${secondsInWords(MIN_BROWSER_STEP_TIMEOUT_MS / 1000)}.`,
        400,
        { field: key, received: value as number },
      )
    }

    // Whether OttoTester may replace the person's weak checks is checked by
    // name: a template saved before the setting has nothing to compare
    // against, and only a real `true` may give that permission.
    if (nonBooleanSetting({ [key]: value }) !== undefined) {
      throw new TriggerInputError(
        'One of the settings was sent in the wrong form, so the run was not started.',
        400,
        { field: key, expected: 'boolean', received: typeof value },
      )
    }

    const captureLabel = CAPTURE_CHOICE_SETTINGS[key]
    if (captureLabel !== undefined) {
      if (!(CAPTURE_MODES as readonly unknown[]).includes(value)) {
        throw new TriggerInputError(
          `${captureLabel} has to be Off, On failure or Always.`,
          400,
          { field: key, received: value === null ? 'null' : typeof value },
        )
      }
      continue
    }

    // A list of ids is checked by name, because the stored row may not
    // carry one to compare against.
    const listLabel = LIST_OF_IDS_RUN_SETTINGS[key]
    if (listLabel !== undefined) {
      const ok = Array.isArray(value) && value.every(v => typeof v === 'string' && v.length > 0)
      if (!ok) {
        throw new TriggerInputError(
          `${listLabel} has to be sent as a list.`,
          400,
          { field: key, received: Array.isArray(value) ? 'array with a non-string entry' : typeof value },
        )
      }
      continue
    }

    // Everything else is checked against the value already stored: a
    // setting that is a boolean stays a boolean, a list stays a list. This
    // stays correct as fields are added, which a hand-kept list of every
    // setting would not.
    //
    // What it cannot check is a field the stored row does not carry — an
    // optional nobody has set has nothing to compare against. Nothing
    // downstream checks it either, because this path deliberately never
    // saves and so never reaches the schema's enum and cast validators.
    // The exposure is bounded to one run and to a caller who could have
    // saved the same value first: an unrecognized enum reaches the
    // orchestrator and that run behaves oddly, and the next run does not,
    // because nothing was written. Fields that would do worse than that
    // are checked by name above — the numeric ones, the id lists — and the
    // identity ones are refused outright.
    const current = (stored as unknown as Record<string, unknown>)[key]
    if (current === undefined || current === null || value === undefined || value === null) continue
    const sameShape = Array.isArray(current)
      ? Array.isArray(value)
      : !Array.isArray(value) && typeof current === typeof value
    if (!sameShape) {
      throw new TriggerInputError(
        `One of the settings was sent in the wrong form, so the run was not started.`,
        400,
        { field: key, expected: Array.isArray(current) ? 'array' : typeof current, received: typeof value },
      )
    }
  }

  return { ...stored, ...override } as AnyRunTemplate
}

// ── Suite resolver (shared across replay and resume) ───────────────────

/** Shown when every test a template names is gone. The person reading it
 * pressed Run, or owns the schedule or the CI step, so it says what to do
 * in the settings they can open. */
const NO_CHOSEN_TESTS_LEFT_MESSAGE =
  'None of the tests this template runs exist anymore. Open its settings and choose tests.'

/** Shown when every test a run was pinned to (a failed-only re-run's
 * original failures) is gone. */
const NO_PINNED_TESTS_LEFT_MESSAGE = 'None of the tests this run was asked to run exist anymore.'

/** Shown when none of a suite's tests are this app's. Deleting a test
 * takes it out of its suites, so in practice this means the suite was
 * filled with tests from somewhere else. */
const NO_SUITE_TESTS_LEFT_MESSAGE =
  "None of the tests in this suite are in this app. Open the suite and add this app's tests."

/** The tests among `ids` that still exist in this application, in the
 * order given. A deleted test, or one from another application, is left
 * out. Refused, never widened, when none are left: an empty list would
 * run every test. The one filter for a list of tests named up front, the
 * template's own, a suite's, or a run's pinned one. */
async function existingInApplication(ids: readonly string[], applicationId: string, noneLeft: string): Promise<string[]> {
  const existing = new Set(await testCaseRepo.findIdsByApplication(applicationId, ids))
  const kept = ids.filter(id => existing.has(id))
  if (kept.length === 0) throw new TriggerInputError(noneLeft, 400)
  return kept
}

/** Resolve a replay template's test-case selection at trigger time.
 * Latest-mode: a `suiteId` is resolved to its current membership so the CI trigger
 * always picks up any test cases that were added since the template was
 * last saved. Returns the suite too, but only when the tests came from
 * it: a chosen list wins over the suite field, and All tests is no suite. */
async function resolveTestCaseIds(
  template: IReplayRunTemplate,
  applicationId: string,
  variant: { _id: string; name: string },
): Promise<{ testCaseIds: string[]; suiteId: string }> {
  if (template.testCaseIds && template.testCaseIds.length > 0) {
    // A chosen list keeps only the tests that still exist in this
    // application. Deleting a test deliberately leaves templates alone:
    // emptying a list would turn "these tests" into "all tests", since an
    // empty list falls through to the branch below. So the reader skips
    // the deleted ones instead. The same read keeps out a test from
    // another application, which a one-run override could otherwise name,
    // just as the suite branch checks its variant. The template's order is
    // kept.
    return {
      testCaseIds: await existingInApplication(template.testCaseIds, applicationId, NO_CHOSEN_TESTS_LEFT_MESSAGE),
      suiteId: '',
    }
  }
  if (!template.suiteId || template.suiteId === '__all__') {
    // "All tests" (no suite saved, or the All tests choice): every test on
    // the variant this template runs on, oldest first. Only that variant's:
    // each variant keeps its own tests, and running another variant's here
    // would run them against this variant's address and change their pass
    // or fail state. The scheduler builds its runs here too, so a scheduled
    // run picks the same tests.
    //
    // Resolved to a list here rather than left empty, because an empty
    // list is how a run is told apart from one that writes new tests
    // (`runKindFromTestCaseIds`); an empty "All tests" would be taken for
    // that and refused for having no instructions.
    const ids = await testCaseRepo.findIdsByVariant(variant._id)
    if (ids.length === 0) {
      // Refused rather than started with nothing to run, which would read
      // as a run that passed.
      throw new TriggerInputError(
        `${variant.name} has no tests yet. Create tests for it first, then run this again.`,
        400,
      )
    }
    return { testCaseIds: ids, suiteId: '' }
  }
  // The lookup is not scoped, so a suite from another workspace is held
  // out here, and answered as a missing one.
  const suite = await suiteRepo.findById(template.suiteId)
  if (!suite || suite.workspaceId !== template.workspaceId) {
    throw new TriggerInputError(`suite '${template.suiteId}' not found`, 404)
  }
  // A suite's tests belong to its own variant's app. Without this check a
  // template (or a one-run override) naming another variant's suite runs
  // that other app's tests against this variant.
  if (suite.variantId !== template.variantId) {
    throw new TriggerInputError(
      "That suite belongs to a different variant, so its tests can't run here. Pick one of this variant's suites, or All tests.",
      400,
    )
  }
  if (suite.archivedAt) {
    throw new TriggerInputError(
      `suite '${suite.name}' was archived on ${suite.archivedAt.toISOString()} — restore it or update the template`,
      410,
      {
        archived: true,
        entity: 'suite',
        entityId: suite._id,
        entityName: suite.name,
        archivedAt: suite.archivedAt,
        restoreUrl: `/workspaces/${suite.workspaceId}/suites/${suite._id}/restore`,
      },
    )
  }
  // The suite's list goes through the same filter as a template's own:
  // only this app's tests run. The orchestrator loads tests and scripts
  // by id without looking at whose they are, so a list naming another
  // app's tests (another workspace's included) would run those. An empty
  // suite stays empty, as before.
  const members = suite.testCaseIds ?? []
  if (members.length === 0) return { testCaseIds: [], suiteId: suite._id }
  const testCaseIds = await existingInApplication(members, applicationId, NO_SUITE_TESTS_LEFT_MESSAGE)
  // Refused here, before any start path saves the run, rather than
  // after it is reported as started.
  const problem = await skipRestSuiteProblem(suite, testCaseIds)
  if (problem) throw new TriggerInputError(problem, 400)
  return { testCaseIds, suiteId: suite._id }
}

// ── Main builder ───────────────────────────────────────────────────────

/** What only server code may pass to the builder. Kept out of
 * `TriggerInput` on purpose: the public trigger route hands its request
 * body to the builder as `TriggerInput`, so a field there would be
 * settable by any caller. */
export interface BuildRunOptions {
  /** The tests THIS run runs, in place of the template's selection: a
   * failed-only re-run's original failures. For a replay template the
   * template's own list or suite is not read, so a template edit since
   * (a test taken out of the suite, the suite archived, the list
   * emptied) cannot veto the re-run. For other kinds it replaces the
   * request's test list after the branch. Either way only tests that
   * still exist in the template's application are kept; none left is
   * refused. The template's workspace, variant and application checks
   * still apply. */
  pinnedTestCaseIds?: readonly string[]
}

/** Build a complete TestRunRequest from a templateId-only trigger body.
 * 404s when the template is not found; 400 on validation failures;
 * 410 when a referenced entity was archived. */
export async function buildRunRequest(
  runId: string,
  input: TriggerInput,
  options: BuildRunOptions = {},
): Promise<BuiltRunRequest> {
  if (!input.templateId) {
    throw new TriggerInputError('templateId is required', 400)
  }

  // Per-trigger callbackUrl gets the same trust-boundary checks as the
  // stored-integration CRUD route — shared predicate so the two surfaces
  // can't drift.
  if (input.callbackUrl !== undefined) {
    const v = validateCallbackUrl(input.callbackUrl)
    if (!v.ok) {
      throw new TriggerInputError(v.error, 400)
    }
  }

  // The run's browser opens this address, so it gets a check of its own.
  // Every route that starts a run takes it from the caller's request body,
  // the CI pipelines route and the coding-agent tools included, so it is
  // checked here, where all of them meet, rather than trusted as coming
  // from a signed webhook.
  if (input.targetUrlOverride !== undefined) {
    const problem = targetUrlProblem(input.targetUrlOverride)
    if (problem) throw new TriggerInputError(problem, 400)
  }

  // Single lookup replaces the prior dual-lookup (try ReplayTemplate,
  // fall back to app.templates). All three kinds now share one
  // discriminator model, so one findById resolves the correct shape.
  const stored = await runTemplateRepo.findById(input.templateId)
  if (!stored) {
    throw new TriggerInputError(`template '${input.templateId}' not found`, 404)
  }

  // Per-run settings are laid over the loaded template HERE, before any
  // branch reads it, so all three kinds inherit the behavior from one
  // seam rather than each resolving overrides its own way.
  const template = applyRunSettingsOverride(stored, input.settingsOverride)

  if (!template.variantId) {
    // Soft-orphaned templates have no variantId and cannot be triggered
    // (there's no variant to run against). Surface as 410 Gone so the CI
    // log says "this template is orphaned" rather than "template not found."
    throw new TriggerInputError(
      `template '${input.templateId}' is orphaned — its variant was deleted`,
      410,
      { orphaned: true, templateId: input.templateId },
    )
  }

  // Read unscoped, then held to the template's workspace: the run is
  // filed, billed and run under `variant.workspaceId`, so a template
  // naming another workspace's variant would start a run in that
  // workspace. The routes refuse such a template when it is saved; this
  // keeps one saved before that, or written some other way, from running.
  // Answered as a missing variant, so it says nothing about the other one.
  const variant = await variantRepo.findById(template.variantId)
  if (!variant || variant.workspaceId !== template.workspaceId) {
    throw new TriggerInputError(`variant '${template.variantId}' not found`, 404)
  }
  if (variant.archivedAt) {
    throw new TriggerInputError(
      `variant '${variant.name}' was archived on ${variant.archivedAt.toISOString()} — restore it or update your trigger to reference an active variant`,
      410,
      {
        archived: true,
        entity: 'variant',
        entityId: variant._id,
        entityName: variant.name,
        archivedAt: variant.archivedAt,
        restoreUrl: `/workspaces/${variant.workspaceId}/variants/${variant._id}/restore`,
      },
    )
  }

  // The same for the variant's app, whose tests the run runs.
  const app = await applicationRepo.findById(variant.applicationId)
  if (!app || app.workspaceId !== variant.workspaceId) {
    throw new TriggerInputError(`application for variant '${template.variantId}' not found`, 404)
  }

  const variantShape = {
    id: variant._id,
    name: variant.name,
    baseUrl: variant.baseUrl,
    status: variant.status,
    pathPrefix: variant.pathPrefix,
    browser: variant.browser,
  }

  // Per-run targetUrl resolution. The deployment_status trigger
  // path supplies `targetUrlOverride` so the run targets the URL the
  // platform actually deployed to. Every other trigger source omits it
  // and the run targets the variant's persisted `baseUrl` as before.
  // `variantShape.baseUrl` (above) is NEVER overridden — only the per-
  // run request's `targetUrl` shifts, so any downstream consumer that
  // reads the variant identity still sees the canonical URL.
  const resolvedTargetUrl = input.targetUrlOverride ?? variant.baseUrl

  let request: TestRunRequest
  let browserConfig: BrowserConfig

  const pinned = options.pinnedTestCaseIds
  // Only a replay run that took its tests from a suite has one.
  let suiteId = ''
  if (template.kind === 'replay') {
    const t = template
    // A pinned re-run (failed tests only) names its own tests, so it is
    // not a run of the suite, even when the template has one.
    const selection = pinned
      ? { testCaseIds: await existingInApplication(pinned, app._id, NO_PINNED_TESTS_LEFT_MESSAGE), suiteId: '' }
      : await resolveTestCaseIds(t, app._id, variant)
    const testCaseIds = selection.testCaseIds
    suiteId = selection.suiteId
    request = {
      id: runId,
      applicationId: app._id,
      targetUrl: resolvedTargetUrl,
      variant: variantShape,
      objectName: '',
      fields: [],
      relativePath: '',
      testCaseIds,
      // Replay: execute phase only — no AI planning or generation.
      phases: ['execute'],
      // Only a Create Tests run plans.
      planPrerequisiteTests: false,
      replaceWeakChecks: false,
      captureTrace: t.captureTrace,
      captureScreenshot: t.captureScreenshot ?? 'on-failure',
      // Absent on a template saved before the setting: failures only.
      captureVideo: t.captureVideo ?? 'on-failure',
      logLevel: t.logLevel,
      testDataMode: t.testDataMode,
      // Run-health reporting flags — drive console/network capture.
      reportConsoleErrors: t.reportConsoleErrors,
      reportNetworkErrors: t.reportNetworkErrors,
      healOnFailure: t.healOnFailure,
      createIssueOnFailure: t.createIssueOnFailure,
      assertionTimeout: t.assertionTimeout,
      // Between-tests pause; paces back-to-back specs on replay.
      interTestDelayMs: t.interTestDelayMs,
      // Per-action slow-motion, template-first (falls back
      // to the variant value downstream when unset).
      slowMotionMs: t.slowMotionMs,
      ...(input.buildTag ? { buildTag: input.buildTag } : {}),
    }
    browserConfig = {
      // browser field on RunTemplate is 'chromium'|'firefox'|'webkit',
      // mapping directly to BrowserConfig.type.
      type: t.browser ?? 'chromium',
      headless: true,
      timeout: t.playwrightTimeout || DEFAULT_PLAYWRIGHT_TIMEOUT_MS,
    }
  } else if (template.kind === 'generation') {
    const t = template
    // Per-run picks arrive in the request body, so nothing
    // upstream vouches for them. Keep only the ones that really belong to
    // this app in this workspace. Silent
    // rather than a 400: the realistic cause is a candidate archived or
    // deleted between the operator loading the tab and pressing the button,
    // and failing the whole run over one stale id would be worse than seeding
    // the rest. A genuinely cross-tenant id is filtered out the same way.
    const scopedPicks = input.pickedCandidateIds?.length
      ? await filterIdsInApplication(input.pickedCandidateIds, variant.workspaceId, app._id)
      : []
    // Every id the tester selected was dropped. Running anyway would fall
    // back to the template's own picks, or to none, and a run with neither
    // picks nor an Agent Prompt is refused with a message about a prompt
    // the tester never saw. Say what actually happened instead.
    if (input.pickedCandidateIds?.length && scopedPicks.length === 0) {
      throw new TriggerInputError(
        'None of the selected tests can be created now. They were archived, deleted or replaced. Select them again.',
        409,
      )
    }
    // The template's own picks go through the same filter. They are not
    // checked when the template is saved (it keeps stale picks the way it
    // keeps deleted tests), so this is what keeps another workspace's
    // proposed tests out of the planner. Read only when no per-run pick
    // replaces them; none left means none, as an empty list always has.
    const templatePicks = !scopedPicks.length && t.pickedCandidateIds?.length
      ? await filterIdsInApplication(t.pickedCandidateIds, variant.workspaceId, app._id)
      : []
    request = {
      id: runId,
      applicationId: app._id,
      targetUrl: resolvedTargetUrl,
      variant: variantShape,
      objectName: '',
      fields: [],
      relativePath: '',
      aiInstructions: t.aiInstructions,
      // Carry the user's explicit candidate picks through so the
      // planner phase materializes them into linked TestCases. Omitted
      // when the template has none (no-pick generation runs unchanged).
      //
      // A per-run pick WINS over the template's. The
      // Proposed tab sends its selection with the trigger rather than
      // writing it onto saved settings, so the two can disagree and the
      // one the operator just made is the one that counts. Empty is
      // treated as absent on both sides, so an explicit `[]` falls through
      // to the template rather than silently running with no seeds.
      ...(scopedPicks.length
        ? { pickedCandidateIds: scopedPicks }
        : templatePicks.length
          ? { pickedCandidateIds: templatePicks }
          : {}),
      // Number.isFinite over `|| 1` so a legitimate 0 (legacy
      // sentinel from older templates) survives to the planner clamp
      // and NaN doesn't propagate into prompt-building.
      maxTestCases: Number.isFinite(t.maxTestCases) ? t.maxTestCases! : 1,
      phases: t.phases || ['plan', 'generate', 'execute', 'heal'],
      captureTrace: t.captureTrace || 'on-failure',
      captureVideo: t.captureVideo || 'on-failure',
      logLevel: t.logLevel || 'info',
      testDataMode: t.testDataMode || 'off',
      // The "Add input variations" toggle drives class derivation +
      // multi-row provisioning in the planner phase. Generation only.
      addInputVariations: t.addInputVariations,
      // Picked Test Data Sets, as saved or as the dialog sent them for this
      // run only. Not filtered here: the planner loads them through the
      // variant-scoped read and says in the run log which ones it left out,
      // and the run log doesn't exist yet at this point.
      ...(t.testDataSetIds?.length ? { testDataSetIds: t.testDataSetIds } : {}),
      // "Automatically plan prerequisite tests". `?? true` because a
      // template read skips schema defaults, and a template saved before
      // the setting existed runs with it on. Generation only.
      planPrerequisiteTests: t.planPrerequisiteTests ?? true,
      // "Automatically replace weak checks". Only a real `true` allows it;
      // a template saved before the setting keeps the person's checks.
      replaceWeakChecks: t.replaceWeakChecks === true,
      assertionTimeout: t.assertionTimeout,
      // Between-tests pause; the generation run's execute phase
      // also runs specs back-to-back against the AUT.
      interTestDelayMs: t.interTestDelayMs,
      // Per-action slow-motion, template-first.
      slowMotionMs: t.slowMotionMs,
      // Run-health reporting flags — drive console/network capture.
      reportConsoleErrors: t.reportConsoleErrors,
      reportNetworkErrors: t.reportNetworkErrors,
      stabilityExpectation: t.stabilityExpectation,
      ...(input.buildTag ? { buildTag: input.buildTag } : {}),
    }
    browserConfig = browserConfigForAgents(t)
  } else {
    // kind === 'resume'
    const t = template
    const resumeScopeFromOverride =
      (t as { testCaseIds?: string[] }).testCaseIds?.filter(Boolean) ?? []
    request = {
      id: runId,
      applicationId: app._id,
      targetUrl: resolvedTargetUrl,
      variant: variantShape,
      objectName: '',
      fields: [],
      relativePath: '',
      phases: t.phaseFilter?.length ? t.phaseFilter : ['plan', 'generate', 'execute', 'heal'],
      resumeMode: true,
      resumePhases: t.phaseFilter?.length ? t.phaseFilter : ['generate', 'execute', 'heal'],
      // A resume never plans: it loads the saved plan. Only a Create Tests
      // run reads this.
      planPrerequisiteTests: false,
      replaceWeakChecks: false,
      // A resume limited to specific test cases.
      //
      // Read off the RESOLVED template, which is the stored row with any
      // per-run override laid over it. Resume settings have no
      // `testCaseIds` in their schema and deliberately never will — a
      // saved resume means "finish whatever is unfinished". So this field
      // can only have arrived from an override, which is how "Write this
      // test" names the one test it means, and it is gone the moment the
      // run ends. Absent on every other resume, and the pass then takes
      // the whole variant as before.
      //
      // The cast is the narrow price of that: the type describes what can
      // be SAVED, and this reads something that can only be SENT.
      ...(resumeScopeFromOverride.length ? { resumeTestCaseIds: resumeScopeFromOverride } : {}),
      // Resume batches its generate pass through `selectResumeBatch`, sliced to
      // this value. Omitting it here left the orchestrator's `?? 1` fallback in
      // charge, so a resume template could only ever generate one test case per
      // pass regardless of how many the plan held.
      maxTestCases: resumeTestsPerRun(t.maxTestCases),
      captureTrace: t.captureTrace || 'on-failure',
      captureVideo: t.captureVideo || 'on-failure',
      logLevel: t.logLevel || 'info',
      testDataMode: t.testDataMode || 'off',
      assertionTimeout: t.assertionTimeout,
      // Between-tests pause; resume re-runs specs against the AUT.
      interTestDelayMs: t.interTestDelayMs,
      // Per-action slow-motion, template-first.
      slowMotionMs: t.slowMotionMs,
      // Run-health reporting flags — drive console/network capture.
      reportConsoleErrors: t.reportConsoleErrors,
      reportNetworkErrors: t.reportNetworkErrors,
      ...(input.buildTag ? { buildTag: input.buildTag } : {}),
    }
    browserConfig = browserConfigForAgents(t)
  }

  // A pinned list on a generation or resume template replaces the
  // request's tests after the branch, as the re-run did before it moved
  // here. The replay branch already used it as its selection.
  if (pinned && template.kind !== 'replay') {
    request.testCaseIds = await existingInApplication(pinned, app._id, NO_PINNED_TESTS_LEFT_MESSAGE)
  }

  return {
    request,
    browserConfig,
    workspaceId: variant.workspaceId,
    applicationId: app._id,
    template,
    suiteId,
  }
}
