/**
 * PlanShredder — converts Playwright's nested plan format to individual TestCases.
 *
 * Playwright's planner outputs a nested structure:
 *   plan → suites[] → tests[] → steps[]
 *
 * We "shred" this into individual TestCase documents in MongoDB because:
 * - Query/update individual tests easily
 * - Track status per test (planned, scripted, blocked)
 * - Link directly to TestScript
 * - Keep our metadata (intent, categories, priority)
 * - Support incremental planning (append test cases)
 */

import type { IMcpStep, TestIntent, TestCategoryName, TestCasePriority, TestCaseStatus, TypedAssertion, ObservedLocator } from '@server/db/models/TestPlan.js'
import type { ITestCaseSnapshot } from '@server/db/models/TestPlan.js'
import { renderAssertion, MCP_STEP_SCHEMA_VERSION } from '@server/db/models/TestPlan.js'
import { ASSERTION_CANONICAL_KEYS, checkWordsKey, typedAssertionSchema, observedLocatorSchema } from '@server/db/models/mcpStep.js'
import {
  PLANNED_DATA_FIELD_SOURCES,
  mergeSplitIdentityFields,
  sanitizePlannedClasses,
  sanitizeOwnCopies,
  type IPlannedDataField,
  type IOwnCopy,
  type PlannedDataFieldSource,
} from '@server/db/models/plannedDataField.js'
import type { PlaywrightPlan, PlaywrightPlanTest } from '@server/domain/testPlans/types.js'
// inferPriority lives in its own pure module so candidate tests can reuse
// the exact same P0–P3 mapping without copy-paste.
import { inferPriority } from '@server/domain/testCases/priority.js'
import { stepsWithAppPaths } from '@server/domain/testCases/appAddress.js'
import { normalizeRole, isNoLoginRole } from '@server/db/normalizeRole.js'

/**
 * Normalize a planner step's `expect` array into `TypedAssertion[]`.
 *
 * The planner emits typed assertion objects; this is defense-in-depth
 * for the long tail of inputs — a stray bare string (from an
 * older-shaped tool payload, a hand-edited plan, or a model that
 * ignored the schema) is wrapped as `{ kind: 'freeform', text }` rather
 * than dropped. Already-typed objects pass through untouched; anything
 * genuinely malformed is skipped.
 */
export function normalizeExpect(raw: unknown): TypedAssertion[] {
  if (raw == null) return []
  const items = Array.isArray(raw) ? raw : [raw]
  const out: TypedAssertion[] = []
  for (const item of items) {
    if (typeof item === 'string') {
      // A stray bare string (older payload, hand-edited plan) is wrapped
      // rather than dropped — lossless, mirrors the `migrateMcpStepExpects` migration.
      if (item.trim()) out.push({ kind: 'freeform', text: item })
      continue
    }
    // Every non-string candidate must pass the strict typed-assertion
    // schema. A clause missing a kind-specific field or carrying a stray
    // one is genuinely malformed and skipped — honoring this function's
    // documented contract rather than passing a broken clause downstream.
    const parsed = typedAssertionSchema.safeParse(item)
    if (parsed.success) out.push(parsed.data)
  }
  return out
}

/**
 * Normalize a planner step's `observedLocators` array into validated
 * `ObservedLocator[]`, or `undefined` if the input has no signal.
 *
 * Returns `undefined` rather than `[]` when:
 *   - the raw input is null/undefined (step authored before the field
 *     existed, or step performed no DOM action), OR
 *   - every entry is malformed (unknown `kind`, empty `selector`, etc.)
 *
 * The Mongoose subdoc uses `default: undefined` to preserve the
 * "absent" vs "present-but-empty" distinction — `[]` would persist and
 * erase the signal. Mixing valid + invalid entries yields the valid
 * subset; same posture as `normalizeExpect`'s "drop the bad, keep the
 * good" stance. Each entry is checked against the strict zod
 * `observedLocatorSchema` — single source of truth for shape.
 */
export function normalizeObservedLocators(raw: unknown): ObservedLocator[] | undefined {
  if (raw == null) return undefined
  if (!Array.isArray(raw)) return undefined
  const out: ObservedLocator[] = []
  for (const item of raw) {
    const parsed = observedLocatorSchema.safeParse(item)
    if (parsed.success) out.push(parsed.data)
  }
  return out.length > 0 ? out : undefined
}

/** Flatten a step's typed assertions to plain text for the regex-based
 * inference helpers (intent / categories / role). */
function expectText(expect: TypedAssertion[]): string[] {
  return expect.map(renderAssertion)
}

/**
 * Shape the shredder produces per test case. This is deliberately narrower
 * than TestCaseRow — it omits `_id`, `planId`, `applicationId`, `variantId`,
 * and timestamps because the shredder doesn't know those yet. The caller
 * (mcpWorkflowRunner) supplies them when it calls testCaseRepo.upsertByName.
 */
export interface ShreddedTestCase {
  name: string
  description: string
  workflow: string
  intent: TestIntent
  categories: TestCategoryName[]
  priority: TestCasePriority
  status: TestCaseStatus
  mcpSteps: IMcpStep[]
  suite: string
  role?: string
  /** State-fixture identity. Present only on
   * fixture rows that establish a particular app-state precondition.
   * Validated against the `entity:state` shape at the schema layer. */
  stateId?: string
  /** State-fixture re-run policy. Default `'always'`. */
  rerunPolicy?: 'always' | 'self-skip-if-present'
  /** Transient plan-format-only list of state-fixture identities this
   * row needs as preconditions. The persistence three-pass resolves
   * each entry to a state-fixture _id and writes it into
   * `dependencies[]`; this field itself does NOT persist on the
   * TestCase row. Carried on the shredded shape so the planner can
   * cross-reference state fixtures it's proposing in the same plan
   * (before _ids exist). */
  stateRequires?: string[]
  /** Parallel provenance for each `stateRequires` entry. Captures
   * the planner's reasoning so the operator +
   * auditor can review WHY this test was bound to a given state
   * precondition. Plan-format only — flows into the plan-run audit
   * log alongside the resolution; the durable record is the
   * `dependencies` entry on the persisted TestCase, the provenance
   * is forensic. */
  stateRequiresProvenance?: StateRequiresProvenance[]
  /** Semantic data-field plan. Persists on the
   * TestCase: it is the durable contract the provisioner seeds the Test
   * Data Set from and the generator reads `data.<key>` against. */
  plannedDataFields?: IPlannedDataField[]
  /** The picked Test Data Set this test reads, as the planner named it.
   * Not yet checked against the run's picked Sets: the planner's save
   * keeps it only when it is one of them. */
  chosenDataSetId?: string
  /** Requires whose chain this test runs on its own (ADR 0041). Persists on
   * the TestCase, keyed by label. Kept as sent here: the save keeps only
   * the ones for labels the test is linked to (`requiredOwnCopies`), since a
   * saved test sent again keeps the Requires it has. */
  ownCopies?: IOwnCopy[]
  /** The steps that remove what this test creates, and why there are
   * none when the app gives no way to delete it. */
  cleanupSteps?: IMcpStep[]
  noCleanupReason?: string
  type?: 'test' | 'fixture'
  dependencies?: string[]
  file: string
  seedFile?: string
  snapshots: ITestCaseSnapshot[]
}

/** Provenance entry explaining why the planner bound a regular test
 * to a particular `stateRequires` precondition.
 * Plan-format only — does not persist on the TestCase row. */
export interface StateRequiresProvenance {
  /** The stateId this provenance entry justifies. Matches one of the
   * parallel `stateRequires` entries. */
  stateId: string
  /** Which detection layer surfaced this precondition.
   *
   *   - 'refDoc'    — derived from reference-doc backgroundContext
   *                   (via the proposer prompt)
   *   - 'hint'      — derived from an operator-pinned stateful-entity
   *                   hint on the variant (deferred)
   *   - 'heuristic' — derived from the planner-prompt verb / name
   *                   heuristics
   *   - 'runHistory'— derived from healer `wasConsumed` markers
   *                   (future) */
  source: 'refDoc' | 'hint' | 'heuristic' | 'runHistory'
  /** Calibrates how strong the signal was. `high` when multiple
   * layers corroborated; `low` when only an ambiguous heuristic
   * fired. The auditor + a future 5F analyzer use this to triage
   * proposals without auto-acting. */
  confidence: 'high' | 'medium' | 'low'
  /** Short human-readable explanation. The planner is encouraged
   * to cite the PRD section / heuristic verb / hint id when
   * relevant; operators read this in the plan-run audit log. */
  rationale: string
}

export interface ShredderResult {
  testCases: ShreddedTestCase[]
  overview?: string
  suiteSummary: Array<{ name: string; testCount: number }>
  /** Tests the planner left untagged where more than one configured role
   * could apply and nothing named which. Their role is left UNSET
   * — the shredder never guesses by list order — and the caller surfaces
   * the question naming the test and the candidates. Empty on the common
   * single-role and unambiguous paths. */
  ambiguousRoles: Array<{ testName: string; candidates: string[] }>
}

/** Partition a shredded planner output against the variant's existing
 * regular cases, dropping any case whose name exactly matches one
 * already in the plan. Defense-in-depth for the planner prompt's
 * dedup directive: the prompt instructs the planner to read
 * the existing-cases list and not re-emit them, but if it ignores
 * that instruction, this filter prevents `upsertByName` from silently
 * merging the duplicate over an existing case (which would re-use
 * the existing testCaseId, including its passing TestScript, and
 * the generator would skip the case as "non-failing" — silent
 * failure mode that surfaced after an earlier prompt softening).
 *
 * Fixtures are passed through unchanged — they dedup on a different
 * key (variantId + type='fixture' + role) handled by
 * `upsertFixturePlanByRole` downstream. Only `type !== 'fixture'` entries
 * participate in the name-based exact-match check.
 *
 * The match is intentionally exact-name, not fuzzy — fuzzy risks
 * collapsing legitimate distinct cases ("Login as Admin" vs "Login
 * as Manager"). Exact matches the prompt's framing.
 *
 * Pure function — no IO. Caller passes in the existing-cases list
 * (typically `existingCases` returned by `testCaseRepo.findByPlan`)
 * and acts on the returned `duplicates` (log + surface count).
 */
export interface DispatchPartition {
  toDispatch: ShreddedTestCase[]
  duplicates: ShreddedTestCase[]
}

export function partitionPlannerOutputForDispatch(
  shredded: ShreddedTestCase[],
  existingRegularNames: ReadonlySet<string>,
): DispatchPartition {
  const toDispatch: ShreddedTestCase[] = []
  const duplicates: ShreddedTestCase[] = []
  for (const tc of shredded) {
    if (tc.type !== 'fixture' && existingRegularNames.has(tc.name)) {
      duplicates.push(tc)
    } else {
      toDispatch.push(tc)
    }
  }
  return { toDispatch, duplicates }
}

/**
 * The role and type a plan test is saved with: the planner's role, else
 * one inferred from the test's own words (`inferRole`), and `fixture`
 * when the planner said so or the name reads as a sign-in step
 * (`inferType`). The one rule for this: `shredPlan` saves each test by
 * it, and the plan grader counts tests by it. `inference` is set when a
 * role was inferred, so the caller can report an ambiguous one.
 *
 * A test made from a team's own (`keepsAllChecks`) has neither inferred: it
 * is signed in when its source is, which the planner says with a role, and
 * a check on a "Sign in" link says nothing about that. It is always a test.
 */
export function savedRoleAndType(
  test: Pick<PlaywrightPlanTest, 'name' | 'steps' | 'keepsAllChecks'> & { role?: unknown; type?: unknown },
  availableRoles: readonly string[],
): { role: string | undefined; type: 'test' | 'fixture'; inference: RoleInference | null } {
  // An explicit planner tag always wins; inference runs only when the
  // planner left the role unset.
  const plannerRole = (test as any).role
  const inference: RoleInference | null = plannerRole || test.keepsAllChecks
    ? null
    : inferRole(test.name, test.steps || [], availableRoles)
  const taggedRole = plannerRole || (inference?.kind === 'role' ? inference.role : undefined)
  // The planner sometimes writes a "no login" word (anonymous,
  // guest, public, ...) into `role` for a signed-out test instead of
  // leaving it empty. Treat those as unauthenticated (role UNSET) so the
  // sign-in preflight doesn't mistake the word for a real role with a
  // missing credential and hard-block a test that needs no sign-in —
  // UNLESS the variant actually has a saved credential that RESOLVES to
  // it. The existence check folds with `normalizeRole` (the SAME key
  // credential + fixture-plan resolution uses), NOT the looser
  // `noLoginRoleKey`: matching on the looser key could keep a
  // "signed-out" role for a saved "signed out" credential that
  // resolution can't actually find. `isNoLoginRole` still uses the
  // looser key so every spelling of a no-login word is recognized. Same
  // "leave the role UNSET" posture as the ambiguous case in shredPlan.
  const role =
    typeof taggedRole === 'string' &&
    isNoLoginRole(taggedRole) &&
    !availableRoles.some(r => normalizeRole(r) === normalizeRole(taggedRole))
      ? undefined
      : taggedRole
  // Type inference falls back when the planner forgets `type: "fixture"`
  // on a login-flow test. Without this, the test gets persisted as a
  // regular role-tagged test, dispatcher tries to wire a fixture
  // dependency that doesn't exist, and the generator emits the wrong
  // spec shape (manual login walkthrough instead of fixture body).
  if (test.keepsAllChecks) return { role, type: 'test', inference }
  const plannerType = (test as any).type === 'fixture' ? 'fixture' : undefined
  const inferredType = plannerType ?? inferType(test.name, role)
  return { role, type: inferredType, inference }
}

/**
 * Shred a Playwright plan into individual TestCases.
 *
 * `availableRoles` is optional — when provided (the variant's credential
 * roles), we run the auto-role inference fallback for any test case the
 * planner forgot to tag with a role. Belt-and-suspenders: LLMs regularly
 * skip the `role` field on login-verification tests even when the prompt
 * is emphatic about setting it.
 *
 * `appAddresses` are the variant's saved address and the run's: a step
 * address under either is saved as its path (`createShreddedTestCase`).
 */
export function shredPlan(
  plan: PlaywrightPlan,
  availableRoles: string[] = [],
  appAddresses: ReadonlyArray<string | undefined> = [],
  /** The weak checks the person typed in the run's request, when the
   * template keeps them as written (`findWeakRequestChecks`). */
  requestedWeakChecks: readonly string[] = [],
): ShredderResult {
  const testCases: ShreddedTestCase[] = []
  const suiteSummary: Array<{ name: string; testCount: number }> = []
  // Untagged tests where >1 configured role could apply.
  const ambiguousRoles: Array<{ testName: string; candidates: string[] }> = []

  for (const suite of plan.suites || []) {
    const suiteName = suite.name || 'default'
    const suiteTests = suite.tests || []

    suiteSummary.push({ name: suiteName, testCount: suiteTests.length })

    for (const test of suiteTests) {
      const { role, type: inferredType, inference } = savedRoleAndType(test, availableRoles)
      // More than one configured role could apply and nothing
      // named which. Leave the role UNSET (never guess by list order) and
      // report it so the caller can ask the operator which one.
      if (inference?.kind === 'ambiguous') {
        ambiguousRoles.push({ testName: test.name, candidates: inference.candidates })
      }

      // Extract state-fixture authoring fields from
      // the planner-output JSON. Trim + filter empty entries at this
      // layer (defense in depth) — the planner LLM occasionally pads
      // values with whitespace, and downstream lookups
      // (findFixturePlanByStateId) trim before querying, so a stray
      // ' order:paid ' from the model would otherwise miss the
      // existing-row lookup and trigger a schema-validation failure
      // on create.
      const stateIdRaw = (test as any).stateId
      const stateId: string | undefined = typeof stateIdRaw === 'string' && stateIdRaw.trim()
        ? stateIdRaw.trim()
        : undefined
      const stateRequiresRaw = (test as any).stateRequires
      const stateRequires: string[] | undefined = Array.isArray(stateRequiresRaw)
        ? stateRequiresRaw
            .filter((v: unknown): v is string => typeof v === 'string')
            .map((v: string) => v.trim())
            .filter((v: string) => v.length > 0)
        : undefined
      const rerunPolicyRaw = (test as any).rerunPolicy
      const rerunPolicy: 'always' | 'self-skip-if-present' | undefined =
        rerunPolicyRaw === 'always' || rerunPolicyRaw === 'self-skip-if-present'
          ? rerunPolicyRaw
          : undefined
      // Extract structured provenance for each
      // stateRequires entry. The contract is "parallel array for
      // stateRequires" — so:
      //
      //   - If the test has no stateRequires (or it's empty), drop
      //     provenance entirely. Unrelated provenance carrying
      //     forward would mislead the auditor.
      //   - Filter provenance to entries whose stateId IS in the
      //     stateRequires list. Provenance for unrelated stateIds
      //     is silently dropped (the planner may have emitted them
      //     by mistake).
      //   - Defensive within each retained entry: drop those
      //     missing stateId, invalid source, etc. Default unknown
      //     confidence to 'low' rather than dropping (calibrating
      //     signal strength; losing it would be worse than
      //     downgrading).
      //   - Keep entries even when rationale is empty — the
      //     auditor flags low-quality provenance; not the
      //     shredder's job.
      const stateRequiresProvenanceRaw = (test as any).stateRequiresProvenance
      const stateRequiresSet = new Set(stateRequires ?? [])
      const stateRequiresProvenance: StateRequiresProvenance[] | undefined =
        stateRequiresSet.size > 0 && Array.isArray(stateRequiresProvenanceRaw)
          ? stateRequiresProvenanceRaw
              .filter((entry: unknown): entry is Record<string, unknown> =>
                typeof entry === 'object' && entry !== null,
              )
              .map((entry: Record<string, unknown>): StateRequiresProvenance | null => {
                const stateId = typeof entry.stateId === 'string' ? entry.stateId.trim() : ''
                const source = entry.source
                const confidence = entry.confidence
                const rationale = typeof entry.rationale === 'string' ? entry.rationale : ''
                if (!stateId) return null
                // Only honor provenance for stateIds actually in
                // the parallel stateRequires array.
                if (!stateRequiresSet.has(stateId)) return null
                const validSource: StateRequiresProvenance['source'] | null =
                  source === 'refDoc' || source === 'hint' || source === 'heuristic' || source === 'runHistory'
                    ? source
                    : null
                const validConfidence: StateRequiresProvenance['confidence'] =
                  confidence === 'high' || confidence === 'medium' || confidence === 'low'
                    ? confidence
                    : 'low'
                if (!validSource) return null
                return { stateId, source: validSource, confidence: validConfidence, rationale }
              })
              .filter((entry): entry is StateRequiresProvenance => entry !== null)
          : undefined

      // Semantic data fields. Structural validation
      // only at this seam (the planner `done`-tool's zod schema already
      // rejected an unnameable key upstream): each entry must be an
      // object with a non-empty `key` and a valid `source`. Key
      // SEMANTICS (the field_N hard-fail) are enforced loudly at
      // provisioning — carrying a structurally-valid-but-unnameable key
      // through to that gate is deliberate so the operator-facing
      // diagnostic fires there, not as a silent drop here.
      const plannedDataFieldsRaw: unknown = test.plannedDataFields
      const plannedDataFields: IPlannedDataField[] | undefined =
        Array.isArray(plannedDataFieldsRaw)
          ? plannedDataFieldsRaw
              .filter((f: unknown): f is Record<string, unknown> => typeof f === 'object' && f !== null)
              .map((f: Record<string, unknown>): IPlannedDataField | null => {
                const key = typeof f.key === 'string' ? f.key.trim() : ''
                const source = f.source
                if (!key) return null
                if (!PLANNED_DATA_FIELD_SOURCES.includes(source as PlannedDataFieldSource)) return null
                const field: IPlannedDataField = { key, source: source as PlannedDataFieldSource }
                if (typeof f.value === 'string') field.value = f.value
                // Carry the file/text kind through to provisioning.
                // Only 'file' is meaningful; absent / 'text' / anything else
                // reads as a normal text field.
                if (f.kind === 'file') field.kind = 'file'
                // Where a prerequisite test provides the value (ADR 0041).
                // Text fields only, and never on a field this test hands on
                // itself: `done` refuses both, and this guard drops a `from`
                // that slipped through, rather than saving a field the run
                // can't resolve.
                const from = f.from as { stateId?: unknown; key?: unknown } | undefined
                if (
                  from && typeof from === 'object'
                  && typeof from.stateId === 'string' && from.stateId.trim()
                  && typeof from.key === 'string' && from.key.trim()
                  && field.source !== 'handOn' && field.kind !== 'file'
                ) {
                  field.from = { stateId: from.stateId.trim(), key: from.key.trim() }
                }
                // Carry the create-fresh flag, but ONLY on a
                // non-file `fill`: you never freshen a value the test merely
                // asserts, and a file column is never freshened at runtime
                // (the resolver skips type==='file'), so a fresh flag on one
                // would be a checked-but-no-op state. This deterministic guard
                // sits under the planner's hint, dropping an over-eager flag
                // here. A value from a prerequisite test is that test's, so it
                // isn't freshened here.
                if (f.freshPerRun === true && field.source === 'fill' && field.kind !== 'file' && !field.from) {
                  field.freshPerRun = true
                }
                // Carry VALID input classes, ONLY on a non-file `fill`
                // (classes seed extra Test Data rows for typed values; they're
                // meaningless for assertions and file uploads). The done-tool
                // zod validated shape at the boundary; `sanitizePlannedClasses`
                // is the persistence-layer guard, same defense as key/source.
                if (field.source === 'fill' && field.kind !== 'file' && !field.from) {
                  const classes = sanitizePlannedClasses(f.classes)
                  if (classes) field.classes = classes
                }
                // The picked Set's column this field reads. A value from a
                // prerequisite test reads no column of this test's, so it
                // keeps none.
                if (typeof f.column === 'string' && f.column.trim() && !field.from) {
                  field.column = f.column.trim()
                }
                // From a form's outline: the field's id on the page, and on a
                // test planned for one answer, the answer that opens it.
                if (typeof f.pageId === 'string' && f.pageId.trim()) field.pageId = f.pageId.trim()
                if (typeof f.opensWhen === 'string' && f.opensWhen.trim() && !field.from) {
                  field.opensWhen = f.opensWhen.trim()
                }
                return field
              })
              .filter((f): f is IPlannedDataField => f !== null)
          : undefined

      // Deterministic repair of a split identity: when a `fill`
      // and an `assertion` field are the same entity split across two
      // keys (equal value + matching identity core), collapse to the
      // fill so search/create/verify resolve to ONE value. Runs before
      // provisioning + generation, so the generator sees one field.
      const mergedPlannedDataFields = plannedDataFields
        ? mergeSplitIdentityFields(plannedDataFields)
        : undefined

      const testCase = createShreddedTestCase({
        name: test.name,
        suite: suiteName,
        appAddresses,
        role,
        type: inferredType,
        file: test.file,
        seedFile: suite.seedFile,
        steps: test.steps,
        requestedWeakChecks,
        description: test.description,
        intent: test.intent,
        stateId,
        stateRequires,
        rerunPolicy,
        stateRequiresProvenance,
        plannedDataFields: mergedPlannedDataFields,
        // A sign-in step reads no Test Data Set.
        chosenDataSetId: inferredType !== 'fixture' && typeof test.testDataSetId === 'string' && test.testDataSetId.trim()
          ? test.testDataSetId.trim()
          : undefined,
        // Own copies (ADR 0041): only for labels this test requires, and
        // only on a normal test without a Provides label, which is the one
        // kind the plan check lets ask.
        ownCopies: inferredType !== 'fixture' && !stateId
          ? sanitizeOwnCopies((test as { ownCopies?: unknown }).ownCopies)
          : undefined,
        // Cleanup: only for a normal test, since a sign-in step creates
        // nothing. A test with a Provides label keeps its cleanup too: when
        // another test requires it, the run removes its data once the
        // pass's tests are done (`testPlansCleanup`).
        ...(inferredType !== 'fixture'
          ? { cleanupSteps: (test as { cleanupSteps?: PlannedStep[] }).cleanupSteps, noCleanupReason: (test as { noCleanupReason?: unknown }).noCleanupReason }
          : {}),
      })

      testCases.push(testCase)
    }
  }

  return {
    testCases,
    overview: plan.overview,
    suiteSummary,
    ambiguousRoles,
  }
}

/**
 * A hand edit's steps, with the mark that a check came from the run's
 * request kept only where the check is unchanged: the same step holds a
 * stored check equal to it apart from the mark. A mark the edit sends on
 * any other check is taken off. So editing a test neither drops the marks
 * of the checks it leaves alone nor lets a person's edit add one. Pure.
 */
export function withRequestedMarksKept(stored: readonly IMcpStep[], edited: readonly IMcpStep[]): IMcpStep[] {
  // The same comparison `materialStepsChanged` uses: the check's own
  // fields, never the mark or the generator's notes.
  const keyOf = (a: TypedAssertion) => JSON.stringify(a, ASSERTION_CANONICAL_KEYS)
  return edited.map((step, i) => {
    const marked = new Set((stored[i]?.expect ?? []).filter(a => a.requested === true).map(keyOf))
    if (!Array.isArray(step.expect)) return step
    return {
      ...step,
      expect: step.expect.map(a => {
        const { requested: _sent, ...check } = a
        return marked.has(keyOf(a)) ? { ...check, requested: true } as TypedAssertion : check as TypedAssertion
      }),
    }
  })
}

/** A planned step as `done` sends it, before it is shaped for saving. */
type PlannedStep = {
  perform?: string
  expect: TypedAssertion[]
  // Planner-observed locators threaded through to IMcpStep.
  observedLocators?: ObservedLocator[]
}

/**
 * A step's checks with the mark that a check came from the run's request
 * set by the server alone: on a check whose words are one of
 * `requestedKeys` (`checkWordsKey`), and taken off any other, so a mark
 * the model sends is never saved.
 */
function withRequestedMarks(expect: TypedAssertion[], requestedKeys: ReadonlySet<string>): TypedAssertion[] {
  return expect.map(a => {
    const { requested: _sent, ...check } = a
    return requestedKeys.has(checkWordsKey(renderAssertion(check as TypedAssertion)))
      ? { ...check, requested: true } as TypedAssertion
      : check as TypedAssertion
  })
}

/** Shape planned steps for saving: the one mapping for a test's steps and
 * its cleanup steps. */
function toMcpSteps(steps: readonly PlannedStep[], requestedKeys: ReadonlySet<string> = new Set()): IMcpStep[] {
  return steps.map(s => {
    // Defensively re-validate observed locators at the shred
    // seam so a hand-edited plan or older payload with stray entries
    // can't poison persistence. `normalizeObservedLocators` returns
    // `undefined` rather than `[]` so the Mongoose subdoc's
    // `default: undefined` preserves the "absent" signal.
    const observedLocators = normalizeObservedLocators(s.observedLocators)
    const step: IMcpStep = {
      perform: s.perform,
      // Normalize expect to typed assertions — a stray
      // bare string from an older-shaped payload lands as `freeform`.
      // The mark that a check came from the run's request, set here only.
      expect: withRequestedMarks(normalizeExpect(s.expect), requestedKeys),
      schemaVersion: MCP_STEP_SCHEMA_VERSION,
    }
    if (observedLocators) step.observedLocators = observedLocators
    return step
  })
}

/**
 * Build a single canonical `ShreddedTestCase` from minimal plan data.
 *
 * This is THE one place a TestCase shape is constructed for persistence —
 * it infers `file`, `categories`, `intent`, `priority`, `workflow`, and
 * stamps `status`/`type`/`snapshots`. Both the planner (via `shredPlan`)
 * and the picked-candidate materializer route through here so a
 * test built from a candidate is shaped identically to one the planner
 * produced. Do NOT hand-build the upsert input elsewhere — that drift is
 * exactly what dropped `file` on materialized candidates and broke
 * generation.
 *
 * Step addresses under the app's address are saved as paths ("Navigate to
 * /login"), so the run supplies the address (`stepsWithAppPaths`).
 */
export function createShreddedTestCase(params: {
  name: string
  suite: string
  /** The variant's saved address and the run's. A step address under
   * either is saved as its path; none given saves steps as written. */
  appAddresses?: ReadonlyArray<string | undefined>
  role?: string
  type?: 'test' | 'fixture'
  file?: string
  seedFile?: string
  steps: PlannedStep[]
  description?: string
  intent?: TestIntent
  // Passed through to the shredded shape so the
  // persistence three-pass can resolve state-fixture relationships.
  stateId?: string
  stateRequires?: string[]
  rerunPolicy?: 'always' | 'self-skip-if-present'
  // Structured provenance per state-precondition.
  stateRequiresProvenance?: StateRequiresProvenance[]
  // Semantic data-field plan (persists on the TestCase).
  plannedDataFields?: IPlannedDataField[]
  // The picked Test Data Set this test reads.
  chosenDataSetId?: string
  // ADR 0041 — Requires whose chain this test runs on its own.
  ownCopies?: IOwnCopy[]
  // The steps that remove what this test creates, or why it can't be.
  cleanupSteps?: PlannedStep[]
  noCleanupReason?: unknown
  /** The weak checks the person typed in the run's request, when the
   * template keeps them as written. A step check with the same words is
   * saved with `requested: true`; no other check is. */
  requestedWeakChecks?: readonly string[]
}): ShreddedTestCase {
  const appAddresses = params.appAddresses ?? []
  const mcpSteps = stepsWithAppPaths(toMcpSteps(params.steps, new Set((params.requestedWeakChecks ?? []).map(checkWordsKey))), appAddresses)
  // A test plans either its cleanup or why there is none, never both.
  const noCleanupReason = typeof params.noCleanupReason === 'string' && params.noCleanupReason.trim()
    ? params.noCleanupReason.trim()
    : undefined
  const cleanupSteps = !noCleanupReason && Array.isArray(params.cleanupSteps) && params.cleanupSteps.length > 0
    ? stepsWithAppPaths(toMcpSteps(params.cleanupSteps), appAddresses)
    : undefined

  // Prefer planner-emitted intent — more reliable than the
  // regex fallback because the planner knows what it intended to test,
  // whereas inferIntent only sees the name + step text after the fact.
  // Fall back to inference when the planner omits the field, preserving
  // backward compat with older plans whose JSON shape didn't
  // include intent yet.
  const intent = params.intent ?? inferIntent(params.name, mcpSteps)

  // Infer categories from content
  const categories = inferCategories(params.name, mcpSteps)

  // Default to P1, let users adjust
  const priority: TestCasePriority = inferPriority(params.name, intent)

  return {
    name: params.name,
    // The prompt rubric requires the planner to articulate the defect
    // this test would catch. Older plans omit the field and persist as
    // '' (no regression for existing data; the rubric only applies to
    // new generations).
    description: typeof params.description === 'string' ? params.description : '',
    workflow: params.suite,
    intent,
    categories,
    priority,
    status: 'planned',
    mcpSteps,
    suite: params.suite,
    role: params.role && params.role.trim() ? params.role.trim() : undefined,
    stateId: params.stateId,
    rerunPolicy: params.rerunPolicy,
    stateRequires: params.stateRequires && params.stateRequires.length > 0 ? params.stateRequires : undefined,
    stateRequiresProvenance: params.stateRequiresProvenance && params.stateRequiresProvenance.length > 0
      ? params.stateRequiresProvenance
      : undefined,
    plannedDataFields: params.plannedDataFields && params.plannedDataFields.length > 0
      ? params.plannedDataFields
      : undefined,
    chosenDataSetId: params.chosenDataSetId || undefined,
    ownCopies: params.ownCopies && params.ownCopies.length > 0 ? params.ownCopies : undefined,
    cleanupSteps,
    noCleanupReason,
    type: params.type ?? 'test',
    file: params.file || generateFilePath(params.suite, params.name),
    seedFile: params.seedFile,
    snapshots: [],
  }
}

/** The outcome of inferring a credential role for a test the planner left
 * untagged. Ambiguity is an explicit state, not a silent pick: it
 * carries the candidate roles so the caller can name them. */
export type RoleInference =
  | { kind: 'role'; role: string }
  | { kind: 'none' }
  | { kind: 'ambiguous'; candidates: string[] }

/** Infer a credential role when the planner forgot to set it on a test.
 *
 * Resolution (deterministic; the caller applies an explicit
 * planner tag BEFORE calling this, so this only runs on untagged tests):
 *  1. No configured roles → `none`.
 *  2. Count the DISTINCT configured roles NAMED in the test text (a
 *     configured role NAME matched as a word, folded with the shared
 *     `normalizeRole` — never a semantic synonym: "the applicant",
 *     "logged-in user" and "primary user" do not count).
 *       - exactly one → that role.
 *       - two or more → `ambiguous`. Naming several roles ("Applicant
 *         creates a request, Reviewer approves it") is treated exactly
 *         like naming none: there is no basis to prefer one.
 *  3. Nothing named, and the test doesn't look like it needs a signed-in
 *     user → `none` (a genuine public/unauthenticated test).
 *  4. Nothing named, the test DOES look authenticated:
 *       - exactly one configured role → that role (the long-standing
 *         single-role convenience, unchanged).
 *       - two or more → `ambiguous`.
 *
 * This used to return the FIRST configured role whose name appeared
 * in the text, so a test mentioning two roles silently resolved by array
 * order — signing in as the wrong persona with no signal. Correctness here
 * is enforced in code; the planner prompt asking for an explicit tag is a
 * secondary optimization, never the guarantee.
 *
 * Exported for testing. */
export function inferRole(
  name: string,
  steps: Array<{ perform?: string; expect: TypedAssertion[] }> | undefined,
  availableRoles: readonly string[],
): RoleInference {
  // Distinct configured roles, folded so two spellings of one
  // role can never read as two candidates. First spelling wins for display.
  const distinct: string[] = []
  const seenKeys = new Set<string>()
  for (const role of availableRoles) {
    const key = normalizeRole(role)
    if (!key || seenKeys.has(key)) continue
    seenKeys.add(key)
    distinct.push(role)
  }
  if (distinct.length === 0) return { kind: 'none' }

  const haystack = [
    name,
    ...(steps || []).flatMap(s => [s.perform || '', ...expectText(normalizeExpect(s.expect))]),
  ].join(' ').toLowerCase()

  // Every configured role NAMED in the text — collect them all rather than
  // returning the first hit, which is what made the old behavior
  // order-dependent.
  const named = distinct.filter(role => {
    const needle = normalizeRole(role)
    const wordRe = new RegExp(`\\b${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`)
    return wordRe.test(haystack)
  })
  if (named.length === 1) return { kind: 'role', role: named[0]! }
  if (named.length > 1) return { kind: 'ambiguous', candidates: named }

  const mentionsAuth = /\b(log[ -]?in|sign[ -]?in|authenticate|credential|password|mfa)\b/.test(haystack)
  if (!mentionsAuth) return { kind: 'none' }
  if (distinct.length === 1) return { kind: 'role', role: distinct[0]! }
  return { kind: 'ambiguous', candidates: distinct }
}

/** Promote a test to type='fixture' when the planner clearly intended
 * one but forgot to tag it. Triggers when:
 *  - The test has a `role` (regular tests with no role can't be fixtures)
 *  - The name matches a login-flow shape ("Login as X", "Sign in as X")
 *
 * False positives are cheap (a regular test mis-labeled as fixture
 * runs as a sign-in step, for the tests that need it). False negatives are
 * expensive (the generator emits a phantom-passing manual login
 * walkthrough). Bias toward calling it a fixture when the name says
 * so. Returns 'test' as default. Exported for testing. */
export function inferType(name: string, role: string | undefined): 'test' | 'fixture' {
  if (!role) return 'test'
  const n = name.trim().toLowerCase()
  if (/^(?:login|log[ -]in|sign[ -]?in) (?:as|with)\b/.test(n)) return 'fixture'
  if (/^(?:login|log[ -]in|sign[ -]?in)\s*$/i.test(n)) return 'fixture'
  return 'test'
}

/**
 * Infer test intent from name and steps.
 */
export function inferIntent(name: string, steps: IMcpStep[]): TestIntent {
  const nameLower = name.toLowerCase()
  const allText = [nameLower, ...steps.flatMap(s => [s.perform || '', ...expectText(s.expect)])].join(' ').toLowerCase()

  // Negative test indicators
  if (
    nameLower.includes('invalid') ||
    nameLower.includes('fail') ||
    nameLower.includes('error') ||
    nameLower.includes('wrong') ||
    nameLower.includes('bad') ||
    allText.includes('should fail') ||
    allText.includes('error message') ||
    allText.includes('validation error')
  ) {
    return 'negative'
  }

  // Edge case indicators
  if (
    nameLower.includes('edge') ||
    nameLower.includes('boundary') ||
    nameLower.includes('empty') ||
    nameLower.includes('max') ||
    nameLower.includes('min') ||
    nameLower.includes('limit')
  ) {
    return 'edge-case'
  }

  // Validation indicators — fold into negative. Kept after the
  // edge check so "validate max length" still classifies edge-first.
  if (
    nameLower.includes('validation') ||
    nameLower.includes('validate') ||
    nameLower.includes('required') ||
    nameLower.includes('format')
  ) {
    return 'negative'
  }

  // Error-handling indicators — fold into negative.
  if (
    nameLower.includes('error handling') ||
    nameLower.includes('exception') ||
    nameLower.includes('timeout') ||
    nameLower.includes('network')
  ) {
    return 'negative'
  }

  // Default to happy-path
  return 'happy-path'
}

/**
 * Infer test categories from name and steps.
 */
export function inferCategories(name: string, steps: IMcpStep[]): TestCategoryName[] {
  const categories: Set<TestCategoryName> = new Set()
  const nameLower = name.toLowerCase()
  const allText = [nameLower, ...steps.flatMap(s => [s.perform || '', ...expectText(s.expect)])].join(' ').toLowerCase()

  // CRUD indicators
  if (
    allText.includes('create') ||
    allText.includes('add') ||
    allText.includes('new') ||
    allText.includes('save') ||
    allText.includes('edit') ||
    allText.includes('update') ||
    allText.includes('delete') ||
    allText.includes('remove')
  ) {
    categories.add('crud')
  }

  // Search indicators
  if (
    allText.includes('search') ||
    allText.includes('find') ||
    allText.includes('filter') ||
    allText.includes('query') ||
    allText.includes('lookup')
  ) {
    categories.add('search')
  }

  // Navigation indicators
  if (
    allText.includes('navigate') ||
    allText.includes('go to') ||
    allText.includes('click') ||
    allText.includes('link') ||
    allText.includes('menu') ||
    allText.includes('tab')
  ) {
    categories.add('navigation')
  }

  // UI indicators
  if (
    allText.includes('display') ||
    allText.includes('visible') ||
    allText.includes('show') ||
    allText.includes('hide') ||
    allText.includes('modal') ||
    allText.includes('dialog')
  ) {
    categories.add('ui')
  }

  // Default to ui if nothing detected
  if (categories.size === 0) {
    categories.add('ui')
  }

  return Array.from(categories)
}

/**
 * Generate a file path from suite and test name.
 */
function generateFilePath(suite: string, name: string): string {
  const sanitizedSuite = sanitize(suite)
  const sanitizedName = sanitize(name)
  return `tests/${sanitizedSuite}/${sanitizedName}.spec.ts`
}

/**
 * Sanitize a string for use in file paths.
 */
function sanitize(str: string): string {
  return str
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .substring(0, 50)
}

