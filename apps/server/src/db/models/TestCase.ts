/**
 * TestCase — English/markdown specification of what to test.
 *
 * Extracted from the `TestPlan.testCases[]` embedded array.
 * Each row has its own identity, lifecycle, and status transitions, so it
 * belongs in its own collection rather than embedded in the parent plan.
 * The actual Playwright code lives in a separate TestScript document,
 * linked via `testScriptId`.
 */
import mongoose, { Schema, Document } from 'mongoose'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'
import type {
  TestIntent,
  TestCaseStatus,
  TestCasePriority,
  TestCategoryName,
  IMcpStep,
  ITestCaseSnapshot,
} from './TestPlan.js'
import { TYPED_ASSERTION_KINDS, NUMBER_MEASURES, NUMBER_COMPARE_OPS, MCP_STEP_SCHEMA_VERSION, OBSERVED_LOCATOR_KINDS } from './TestPlan.js'
import {
  PLANNED_DATA_FIELD_SOURCES,
  PLANNED_DATA_FIELD_KINDS,
  PLANNED_DATA_CLASS_ORIGINS,
  PLANNED_DATA_CLASS_CONFIDENCES,
  type IPlannedDataField,
  type IPlannedDataFieldFrom,
  type IPlannedDataClass,
  type IOwnCopy,
  type IOwnCopyDetail,
} from './plannedDataField.js'
import { ROLE_KEY_COLLATION } from '@server/db/normalizeRole.js'
import { isReservedSpecFile, isUnsafeSpecFile, RESERVED_SPEC_FILE_MESSAGE, UNSAFE_SPEC_FILE_MESSAGE } from './reservedSpecFile.js'
import type { RecordedSignInNavigation } from '@server/types/index.js'

/** Why a test case is in `status: 'blocked'`. `sign-in` = the
 * sign-in preflight stopped it and it can be recovered with "Try again"
 * once the cause is fixed; `generation` = the generator could not produce a
 * spec (a different failure recovery never touches); `prerequisite` = a
 * test it needs to run first was deleted (ADR 0041), cleared only when a
 * later plan saves a test that sets the same thing up. Absent on rows
 * blocked before this field existed — those are classified by their
 * reason text. */
export type BlockedKind = 'sign-in' | 'generation' | 'prerequisite'

/** A prerequisite test this test linked to that was deleted: the label it
 * provided and its name. Links are ids, so without this nothing would say
 * what the test is missing or which later test can take its place. */
export interface IDeletedPrerequisite {
  stateId: string
  name: string
}

/** A check of a saved test that is in the team's code: the words it is saved
 * with, which is how the two are matched, and the code with each name in it
 * written out. */
export interface ISavedSourceCheck {
  words: string
  code: string
  /** Whether it runs, and fails the test, every time the test does. Absent
   * where that isn't known. */
  runs?: 'always' | 'sometimes'
  /** Whether the team's code swallows its failure (a `catch` that doesn't
   * throw it again). Absent on one saved before this was kept, which the
   * script checks read as possibly caught (`teamScriptChecks`). */
  swallowed?: boolean
}

/** One captured sign-in wall — the field locators + submit locator the
 * planner used on a single login page. Credential VALUES
 * are never stored here; only the public DOM locators. */
export interface ISignInWalkStep {
  selectors: {
    username?: string
    password?: string
    totp?: string
    token?: string
  }
  submit?: string
}

/** A saved, replayable record of how to sign in for this fixture's role.
 * Captured during planning by
 * `fill_login_step` and persisted on the fixture plan so a later run can
 * REPLAY the login in place instead of re-walking the form.
 * Distinct from the curated-library path (`sourceLibraryId`): this is the
 * per-app, machine-captured recipe for an ordinary form login.
 *
 *   - `loginUrl`   — the sign-in page address (matched host+path at replay).
 *   - `reachedUrl` — the post-login landing URL; the success oracle for
 *                    replay ("did we get here?"). Absent if the walk never
 *                    confirmed a post-login page.
 *   - `steps`      — ordered walls (one per `fill_login_step` call) for
 *                    multi-page logins (email → password → MFA).
 *
 * Additive-optional: absent on curated-library fixtures, hand-authored
 * rows, and every older plan. No migration. */
export interface ISignInWalk {
  loginUrl: string
  reachedUrl?: string
  steps: ISignInWalkStep[]
}

/**
 * Plain-data shape of a test case row. Use this for query return values
 * and for type-only references where a Mongoose Document isn't needed.
 */
export interface TestCaseRow {
  _id: string                  // UUID
  workspaceId: string          // FK to Workspace._id, indexed
  planId: string               // FK to TestPlan._id, indexed
  applicationId: string        // denormalized for efficient filter-by-app
  variantId: string            // denormalized for efficient filter-by-variant

  name: string
  description: string
  workflow: string

  intent: TestIntent
  categories: TestCategoryName[]
  priority: TestCasePriority
  status: TestCaseStatus

  /** Structured steps — `perform` (action prose) and `expect[]` (per-step
   * assertions). The single, canonical representation of a test's plan
   * content. */
  mcpSteps: IMcpStep[]

  /** Semantic data-field plan — one entry per piece of
   * data this test types in or checks, each carrying the stable `key`
   * the planner named it. The key is the column name in this test's
   * Test Data Set AND the `data.<key>` the generated spec reads, so the
   * identity is fixed at plan time rather than scraped from emitted
   * code. Provisioning seeds the set from THIS list (not a script
   * scrape), which is what lets a fully-parameterized spec still get a
   * correctly-named, populated set. Additive-optional: absent on
   * fixtures (no data-driven reads), on hand-authored rows, and on
   * every older plan. Survives regeneration because it
   * lives on the TestCase, not on a regenerated artifact. */
  plannedDataFields?: IPlannedDataField[]

  /** Suite name for grouping (e.g., "Login", "Search") */
  suite?: string

  /** Auth-fixture identity (e.g., 'admin', 'Applicant'). The lookup key
   * for auth-fixture resolution: the planner's two-pass persistence
   * finds the fixture by `(variantId, type='fixture', role)` and links
   * the dependent test via `dependencies`. Three load-bearing semantics
   * live in this value:
   *
   *   1. user-identity label (admin / Applicant / reviewer)
   *   2. storageState path component (`.auth/${role}.json`)
   *   3. credentials-manifest key (`AUTH_${ROLE}_USERNAME` env vars)
   *
   * Distinct from `stateId` — state-fixture identity uses its own field
   * because the concepts are orthogonal (auth identity is NOT entity
   * state). Asymmetric field names reflect asymmetric semantics; a
   * generic `fixtureKey` would hide that distinction. */
  role?: string

  /** The saved login this row signs in as, by the login's fixed `id`. Set
   * when the row is created and its role matches a login, along with
   * `role` set to that login's fixed key, so renaming the login's role cuts
   * nothing loose. Absent on a row whose role matched no login. */
  loginId?: string

  /** The state this row provides to other tests, its Provides label
   * (e.g. 'employee:active', 'order:paid'). The lookup key for a
   * Requires, mirroring `role` for sign-in steps.
   *
   * Shape is enforced as `entity:state` — a single colon, both sides
   * matching /^[a-z][a-z0-9-]*$/. Validated by `isValidStateId` and
   * parsed by `parseStateId` from the `domain/testCases/stateId.ts`
   * module — call sites MUST use the parser rather than splitting the
   * string ad hoc, so a future evolution that surfaces `entity` and
   * `state` as separate stored fields is a single-call-site change.
   *
   * Present on a prerequisite test (a normal test, `type='test'`) or on
   * an older data setup step (`type='fixture'`) that makes a particular
   * app state. A test that needs the state doesn't carry the label — it
   * links to the provider through the standard `dependencies` array,
   * resolved at plan time the same way sign-in links are. See ADR 0041.
   *
   * Indexed via a partial unique on `(variantId, stateId)` so at most one
   * row of either type provides a label per variant. */
  stateId?: string

  /** State-fixture re-run policy.
   *
   *   - 'always' (default): dispatcher invokes the fixture on every
   *     dispatch. Per-run uniqueness (slice 5A) handles the dominant
   *     case (each run uses a fresh user, so re-running the fixture
   *     re-establishes the state cheaply).
   *
   *   - 'self-skip-if-present': dispatcher still invokes the fixture,
   *     but the fixture's spec contains its own detection-and-short-
   *     circuit logic ('if subscription already exists, return
   *     early'). Platform does NOT probe for state presence — the
   *     fixture decides.
   *
   * Two-value enum (not boolean) so a future third policy like
   * 'skip-if-recent' or 'manual' extends without breaking the
   * contract. */
  rerunPolicy?: 'always' | 'self-skip-if-present'

  /** Discriminates fixture rows from regular test rows. Default 'test'.
   * Fixtures are reusable pre-conditions (auth fixtures keyed by
   * `role`, state fixtures keyed by `stateId`) that dependent tests
   * declare via `dependencies[]`. Playwright's setup-project pattern
   * sequences fixtures before dependents at run time. */
  type?: 'test' | 'fixture'

  /** TestCase IDs this row depends on. Populated automatically by the
   * planner via role→fixture and stateRequires→fixture lookups;
   * user-editable. At run time, listed fixtures must pass before this
   * test runs; their side effects (a saved storageState file for auth,
   * established app state for state fixtures) are consumed via
   * Playwright primitives + app persistence.
   *
   * Single runtime contract — auth-fixture _ids and state-fixture _ids
   * land here together; the dispatcher makes no distinction. */
  dependencies?: string[]

  /** Prerequisite tests this test linked to that were deleted (ADR 0041).
   * The delete takes the dead id out of `dependencies` and records the
   * label and name here. While any is left anywhere in a test's chain the
   * test doesn't run, and when a plan saves a test with the same label,
   * the entry becomes a link to it again. Absent on rows created before
   * this field existed, and on every row nothing was deleted from. */
  deletedPrerequisites?: IDeletedPrerequisite[]

  /** Requires whose chain this test runs on its own (ADR 0041), each
   * with any details for the tests in that chain. Keyed by label, not by
   * link id, so it reads the same however the providers are saved. Only
   * on a normal test without a Provides label; the plan check refuses
   * anything else. Absent on a test that shares every chain, which is
   * the default. */
  ownCopies?: IOwnCopy[]

  /** The steps that remove what this test creates, run after the test
   * whether it passed or failed. Planned for a test that creates
   * data nothing else uses; absent on one that creates nothing, and on a
   * test with a Provides label, whose data the tests that require it
   * still need. */
  cleanupSteps?: IMcpStep[]
  /** Why this test's data can't be removed, when the app gives no way to
   * delete it. Set instead of `cleanupSteps`, so no cleanup runs
   * and the plan says why. */
  noCleanupReason?: string

  /** Healer fast-path flag. Set to `true` when the
   * healer's two-signal precondition-consumed classifier fired on a
   * recent failure — the failure looked like a uniqueness-conflict
   * rejection (status code + duplicate-pattern text) AND the test
   * was not intent='negative'. When set, the next planner run reads
   * this as detection layer #4 ('runHistory') and re-plans the test
   * with a state fixture or per-run-unique data instead of inline
   * setup. Cleared by the planner once the test is re-planned (the
   * remediation is in flight) so a single misclassification doesn't
   * pin the test to perpetual "wasConsumed" status. */
  wasConsumed?: boolean

  /** Human-readable diagnosis the healer wrote when it set
   * `wasConsumed: true`. Surfaces both matched signals + the
   * recommended remediation so an operator reading the run report
   * can audit the classification without re-running. Cleared
   * alongside `wasConsumed`. Absent on test cases whose failures
   * never tripped the fast-path. */
  wasConsumedDiagnosis?: string

  /** ISO-8601 timestamp of the run that most recently fired the
   * fast-path classification for this TestCase. Forensic — lets
   * the planner show "previously detected consumed-precondition
   * pattern at <date>" in the audit log. */
  wasConsumedFlaggedAt?: Date

  /** Source CandidateTest this row was adopted from.
   *
   * Stamped when the planner adopts a retrieved candidate into the
   * plan and persists it as a TestCase. Unstamped on hand-authored
   * tests and on older TestCases whose source can't be inferred
   * (the `backfillCandidateTestId` backfill catches what it can via
   * the retrieval log; the rest stay null). Indexed sparse so the
   * Candidates tab's per-(app, variant) join isn't a collection scan.
   *
   * Optionality is intentional and load-bearing:
   *   - Older rows have no source attribution → null
   *   - Hand-authored rows legitimately have no source candidate → null
   *   - Backfilled rows whose retrieval log was ambiguous → null
   * The Candidates tab's badge tier ("Not scripted" / "Scripted" /
   * "Verified") naturally folds the null case into "Not scripted"
   * for the candidate — which is honest: we can't prove the link. */
  candidateTestId?: string

  /** The original test this one is a copy of, on another variant of the
   * same app, made by the copy-to-another-variant action. Always the
   * original: a copy of a copy names the test the first copy came from. A
   * later copy of the same original, from any variant, replaces this one
   * rather than adding a second, even after a rename on either side. Set on
   * every copy, inserted or replaced. Absent on every test that was not
   * copied. */
  copiedFromTestCaseId?: string

  /** The Test Data Set this test reads, chosen by the planner from the Sets
   * the tester picked on the Create Tests template. The generator explores
   * with its first row, and provisioning links the test to it rather than
   * making a new Set. Once the link exists, the link decides what the test
   * reads. Absent on every test from a run with no picked Set. */
  chosenDataSetId?: string

  /** The test keeps every check of the test it was made from. Set when the
   * planner writes it from a picked proposed test that came from a team's
   * existing tests, and never cleared afterwards, so the rule holds even
   * when that proposed test is later changed or deleted. While set, the
   * generator's limit on checks per step doesn't apply. Absent on every
   * other test. */
  keepsAllChecks?: boolean

  /** The checks of this test that are in the team's code, with that code: on
   * a test with `keepsAllChecks`, so a script is held to the assertion the
   * team wrote. Found by its words, so a check a person changes is theirs.
   * Absent where the code isn't known. */
  sourceChecks?: ISavedSourceCheck[]

  /** When this TestCase was copy-selected from the system fixture
   * library, the source SystemFixture id (e.g. 'loginGov'). Stamped at
   * copy time and never modified — the spec may diverge through user
   * edits or healer activity, but the origin is permanent. UI displays
   * "originally from <name> v<n>" to be honest about divergence. */
  sourceLibraryId?: string

  /** Library version at copy time. Combined with sourceLibraryId,
   * lets a future "library updated, want to upgrade?" UX detect when
   * a newer template is available. Phase 2. */
  sourceLibraryVersion?: number
  /** Content-only fingerprint of the curated sign-in helper's
   * runnable source at copy time. Lets run-start tell an untouched copy
   * (fingerprint still matches the live script) from a hand-edited one, so
   * an out-of-date auto-matched copy is re-copied without clobbering an
   * edit. Source-only on purpose — see `fingerprintScriptSource`. */
  signInHelperFingerprint?: string
  /** Set at run-start when an EDITED, out-of-date curated copy is
   * kept instead of upgraded: the newer catalog version the operator could
   * move to. Cleared whenever the copy is (re-)materialized. */
  signInHelperUpgradeAvailable?: number

  /** How this fixture plan's curated helper was URL-matched — audit, and
   * the gate the post-execution write-back reads. Present only on
   * URL-matched copies (absent for explicit per-credential pins). The
   * orchestrator memoizes `signInSourceUrl` back to `scan.authCandidates`
   * AFTER the fixture authenticates green, gated on `signInMatchedVia`
   * being a fresh-discovery source — so a landed-but-failed login is
   * never written back. Flat fields mirror the `sourceLibrary*`
   * convention just above. */
  signInSourceUrl?: string
  signInMatchedVia?: string
  signInMatchConfidence?: 'high' | 'low'
  signInMatchReason?: string
  signInResolvedAt?: Date

  /** The app's sign-in ENTRY url the planner navigated to that INITIATED
   * the sign-in (e.g. `https://staging.app.example/api/auth/login`) — NOT
   * the post-redirect IdP authorize url (`signInSourceUrl` stamps that).
   * Stamped by the login-wall observer when it matches a curated
   * sign-in helper during planning: the observer sees both the requested
   * (pre-redirect) url and the resolved (post-redirect) url, and the
   * requested one is the entry.
   *
   * Why the entry and not the IdP url: the orchestrator threads this into
   * `AUTH_<ROLE>_LOGIN_URL` so the curated helper navigates here at run
   * time. The entry re-mints a fresh OIDC transaction each run and returns
   * to the app (the helper's final assertion requires leaving the IdP
   * host). The post-redirect IdP authorize url carries one-time state that
   * won't replay. Additive, no migration; absent for explicit per-
   * credential pins (those rely on the operator-typed `loginUrl`). */
  signInEntryUrl?: string

  /** Saved replayable login for this fixture's role. Captured by
   * `fill_login_step` during planning and read back at replay time
   * so the planner can sign in by replaying these steps instead
   * of re-walking the form. Present only on fixtures whose login was
   * walked by hand (no curated `sourceLibraryId`); absent on curated and
   * older rows. Additive, no migration. */
  signInWalk?: ISignInWalk
  /** The recorded path from the app to the sign-in provider, so a
   * later run can repeat it instead of navigating to an address someone had
   * to work out by hand. Distinct from `signInWalk`, which is how the form
   * is filled once the provider is reached. */
  signInNavigation?: RecordedSignInNavigation

  /** Output file path for generated test (e.g., "tests/login/success.spec.ts") */
  file?: string

  /** Custom seed file content for this test case */
  seedFile?: string

  /** Page snapshots captured during planning — used by scripter */
  snapshots: ITestCaseSnapshot[]

  /** Link to TestScript when implementation is written */
  testScriptId?: string
  writtenAt?: Date
  blockedReason?: string
  blockedAt?: Date
  /** Why it was blocked — see `BlockedKind`. */
  blockedKind?: BlockedKind

  /** Generation lifecycle tracking */
  generationAttempts?: number
  lastGenerationAttemptAt?: Date
  lastGenerationRunId?: string

  /** Retrieval embedding for semantic dedup — mirrors the
   * Hint / CandidateTest embedding fields. The vector embeds the
   * test's `name + description + steps` text (see
   * `domain/testCases/retrieval/embed.ts`). Used at plan time to drop a
   * newly-planned test that's semantically equivalent (cosine ≥
   * threshold) to one already in the variant, catching near-duplicates
   * that the exact-name partition misses.
   *
   * Tri-state, same contract as CandidateTest:
   *   - vector present, `pendingEmbed: false` → embed succeeded.
   *   - vector absent, `pendingEmbed: true`  → embed attempted + failed
   *     (or a legacy row awaiting backfill); the boot backfill retries.
   *   - vector absent, `pendingEmbed` falsy   → never attempted (the
   *     create path embeds best-effort; absence just means no dedup
   *     signal, which is safe — the test still persists).
   * Not indexed: in-process cosine over a variant's `{variantId}`-
   * filtered active cases is sub-millisecond at our scale, and Mongo
   * indexes float arrays poorly anyway (same call as CandidateTest). */
  vector?: number[]
  embeddingModel?: string
  embeddingDimensions?: number
  embeddedAt?: Date
  pendingEmbed?: boolean

  createdAt: Date
  updatedAt: Date
}

export interface ITestCase extends Document<string>, TestCaseRow {}

const TestCaseSnapshotSchema = new Schema<ITestCaseSnapshot>({
  stepIndex: { type: Number, required: true },
  url: { type: String, required: true },
  snapshot: { type: String, required: true },
  capturedAt: { type: Date, default: Date.now },
}, { _id: false })

/** One captured sign-in wall (locators only, no values). */
const SignInWalkStepSchema = new Schema<ISignInWalkStep>({
  selectors: {
    username: { type: String },
    password: { type: String },
    totp: { type: String },
    token: { type: String },
  },
  submit: { type: String },
}, { _id: false })

/** The saved replayable login for a fixture's role. */
const SignInWalkSchema = new Schema<ISignInWalk>({
  loginUrl: { type: String, required: true },
  reachedUrl: { type: String },
  steps: { type: [SignInWalkStepSchema], default: [] },
}, { _id: false })

/**
 * How OttoTester REACHED the sign-in provider, as opposed to
 * `signInWalk` above, which is how it filled the form once there.
 *
 * The distinction is the whole point of the feature: both curated helpers and
 * saved walks start from a sign-in address someone had to know, and for a
 * click-then-redirect app nobody can know it. This records the clicks instead.
 *
 * `steps` is deliberately a closed set of locator shapes (see
 * `RecordedSignInStep`) rather than stored code — a step has nowhere to put a
 * credential, so one cannot be recorded even by accident.
 */
const RecordedSignInLocatorSchema = new Schema({
  type: { type: String, enum: ['role', 'text'], required: true },
  // `RecordedSignInStep` is a discriminated union in TypeScript, but Mongoose
  // has no union type — declared plainly, the schema would happily store
  // `{ type: 'role' }` with no role or name, which then renders as
  // `getByRole('undefined', ...)` in a generated spec. These conditional
  // `required` functions carry the union's constraint into the database, so
  // the persisted shape cannot disagree with the type.
  role: { type: String, required(this: { type?: string }) { return this.type === 'role' } },
  name: { type: String, required(this: { type?: string }) { return this.type === 'role' } },
  text: { type: String, required(this: { type?: string }) { return this.type === 'text' } },
  exact: { type: Boolean },
}, { _id: false })

const RecordedSignInStepSchema = new Schema({
  action: { type: String, enum: ['click'], required: true },
  locator: { type: RecordedSignInLocatorSchema, required: true },
}, { _id: false })

const SignInNavigationSchema = new Schema({
  // Immutable identity for this capture. The stale write is
  // conditional on it, so an older run cannot mark a newer recording stale.
  // A recording without one predates the field and is treated as unusable
  // (re-captured on the next planning run) rather than replayed blind.
  recordingId: { type: String, required: true },
  startUrl: { type: String, required: true },
  steps: { type: [RecordedSignInStepSchema], default: [] },
  // A recording is not replayed when the detected provider no longer matches
  // — the path to Okta is not the path to Login.gov.
  providerKey: { type: String, required: true },
  capturedAt: { type: Date, required: true },
  // The app page a successful sign-in landed on (origin+path). Positive
  // evidence for the session-reuse check. Optional: absent on older recordings.
  landingUrl: { type: String },
  schemaVersion: { type: Number, required: true },
  // Set when a replay failed. Skipped while stale, cleared on re-capture, and
  // kept rather than deleted so the failure stays visible for diagnosis.
  staleAt: { type: Date },
}, { _id: false })

/**
 * Persisted shape of the per-assertion generation context.
 * Sibling sub-schema to `TypedAssertionSchema` below.
 *
 * `valuesSnapshot`-like fields use `Mixed` here because the
 * `derivedFrom` array is heterogeneous across `source` and the strict
 * shape is enforced by the zod schema upstream. The persisted subdoc
 * is loose (matching the TypedAssertion convention); strict validation
 * happens at the planner / generator boundary.
 */
const TypedAssertionGenContextSchema = new Schema({
  observedValue: { type: String },
  derivedFrom: { type: [Schema.Types.Mixed], default: undefined },
}, { _id: false })

/**
 * Persisted shape of one typed assertion.
 *
 * A discriminated union doesn't map cleanly onto a Mongoose array
 * subdoc — Mongoose has no native discriminated-union subdoc primitive
 * that round-trips a heterogeneous `value` (boolean | string | number).
 * We settle on a LOOSE persisted subdoc: every field optional except
 * `kind`, with `value` typed `Mixed` so booleans, strings, and numbers
 * all persist. The STRICT validation authority is the zod
 * `typedAssertionSchema` at the planner `done`-tool boundary (and
 * `runValidators` on the TestCase PUT route, which exercises the
 * `kind` enum here). This subdoc just stores what the strict layer
 * already vetted; it does not re-enforce per-kind field presence.
 *
 * `generationContext` is additive-optional, written
 * by the generator after script emission when an assertion's literal
 * value came from input data. `default: undefined` so absence
 * round-trips as `undefined` (the "this assertion was never given
 * input-derivation metadata" signal) rather than as an empty object.
 */
const TypedAssertionSchema = new Schema({
  kind: { type: String, required: true, enum: TYPED_ASSERTION_KINDS },
  target: { type: String },
  value: { type: Schema.Types.Mixed },
  pattern: { type: String },
  // The parameter a `url_param_equals` check reads. Named here for the same
  // reason as the number fields below.
  param: { type: String },
  text: { type: String },
  // Number checks (`number_saved` / `number_compare`). Listed here
  // because strict mode drops any field this subdoc does not name, with
  // no error, on every write. Not `required`: the zod schema enforces
  // per-kind presence, and `findSavedNumberProblems` the rules between
  // steps.
  measure: { type: String, enum: NUMBER_MEASURES },
  name: { type: String },
  op: { type: String, enum: NUMBER_COMPARE_OPS },
  against: { type: String },
  generationContext: { type: TypedAssertionGenContextSchema, default: undefined },
  // A check the person typed in the run's request, kept as written
  // (`requested` in `mcpStep.ts`). Listed because strict mode drops an
  // unnamed field on every write; `default: undefined` so absence stays
  // absent.
  requested: { type: Boolean, default: undefined },
}, { _id: false })

/** Persisted shape of one planner-observed locator.
 *
 * Additive-optional field on `McpStepSchema` — `default: undefined`
 * (NOT `default: []`) so the absence of the field on existing rows
 * round-trips as `undefined`, preserving the "this step was authored
 * before the field existed (or the step performed no DOM action)"
 * signal. A persisted empty array would erase that distinction. The
 * strict validation authority is the zod `observedLocatorSchema` at
 * the planner `done`-tool boundary; this subdoc is the second
 * defense-in-depth layer (the `kind` enum is enforced here too via
 * `runValidators`, sharing `OBSERVED_LOCATOR_KINDS` as the single
 * source of truth with the zod schema). */
const ObservedLocatorSchema = new Schema({
  kind: { type: String, required: true, enum: OBSERVED_LOCATOR_KINDS },
  selector: { type: String, required: true },
}, { _id: false })

const McpStepSchema = new Schema<IMcpStep>({
  perform: { type: String },
  expect: { type: [TypedAssertionSchema], default: [] },
  schemaVersion: { type: Number, default: MCP_STEP_SCHEMA_VERSION },
  observedLocators: { type: [ObservedLocatorSchema], default: undefined },
}, { _id: false })

/** Persisted subdoc for a planned data field. The
 * authoritative key/value/source shape + key validity oracle live in
 * `plannedDataField.ts` (Mongoose-free); this subdoc is the
 * defense-in-depth persistence layer. `source` shares
 * `PLANNED_DATA_FIELD_SOURCES` as the single source of truth with the
 * zod schema. `default: undefined` on the array field preserves the
 * "absent" signal (no empty `[]` for fixtures / older rows). */
/** One input class subdoc. `default: undefined` on the parent
 * array preserves the "absent, not empty" signal. */
const PlannedDataClassSchema = new Schema<IPlannedDataClass>({
  key: { type: String, required: true },
  label: { type: String, required: true },
  value: { type: String, required: true },
  origin: { type: String, required: true, enum: PLANNED_DATA_CLASS_ORIGINS },
  confidence: { type: String, required: true, enum: PLANNED_DATA_CLASS_CONFIDENCES },
}, { _id: false })

/** Where a planned field's value comes from (ADR 0041): a label in the
 * test's own chain and a key the test providing it declares. */
const PlannedDataFieldFromSchema = new Schema<IPlannedDataFieldFrom>({
  stateId: { type: String, required: true },
  key: { type: String, required: true },
}, { _id: false })

/** One detail value for an own copy (ADR 0041). */
const OwnCopyDetailSchema = new Schema<IOwnCopyDetail>({
  stateId: { type: String, required: true },
  key: { type: String, required: true },
  // Not required: Mongoose refuses an empty string for a required field.
  value: { type: String, default: '' },
}, { _id: false })

/** A test's request for its own run of one Requires' chain (ADR 0041). */
const OwnCopySchema = new Schema<IOwnCopy>({
  stateId: { type: String, required: true },
  details: { type: [OwnCopyDetailSchema], default: undefined },
}, { _id: false })

const PlannedDataFieldSchema = new Schema<IPlannedDataField>({
  key: { type: String, required: true },
  value: { type: String },
  source: { type: String, required: true, enum: PLANNED_DATA_FIELD_SOURCES },
  // File-upload fields provision a file-type column. Optional;
  // absent reads as 'text' (additive, no migration).
  kind: { type: String, enum: PLANNED_DATA_FIELD_KINDS },
  // A create-fresh identifier. Provisioning turns on the
  // column's "new value each run" flag. Optional/additive, no migration;
  // absent = static. Required in the sub-doc schema or Mongoose strips it.
  freshPerRun: { type: Boolean },
  // Derived VALID input classes (one extra Test Data row each).
  // `default: undefined` keeps the "absent, not empty" signal.
  classes: { type: [PlannedDataClassSchema], default: undefined },
  // The prerequisite test this value comes from (ADR 0041). Optional and
  // additive; declared here or Mongoose strips it. `handOn` needs no field
  // of its own: it is a `source` value, in the enum above.
  from: { type: PlannedDataFieldFromSchema, default: undefined },
  // The picked Test Data Set's column this field reads. Optional and
  // additive; declared here or Mongoose strips it.
  column: { type: String },
  // From a form's outline: the field's id on the page, and the answer that
  // opens it on a test planned for that answer. Optional and additive;
  // declared here or Mongoose strips them.
  pageId: { type: String },
  opensWhen: { type: String },
}, { _id: false })

const TestCaseSchema = new Schema<ITestCase>({
  _id: { type: String },                      // caller-supplied (preserves existing ids during migration)
  workspaceId: WORKSPACE_ID_FIELD,
  planId: { type: String, required: true, index: true },
  applicationId: { type: String, required: true, index: true },
  variantId: { type: String, required: true, index: true },

  name: { type: String, required: true },
  description: { type: String, default: '' },
  workflow: { type: String, default: '' },

  intent: {
    type: String,
    // Three kinds (validation/error-handling were folded into
    // negative). Legacy rows may still carry the old values; the enum is
    // not re-validated on read, and the frontend folds them to Negative
    // on display. No back-fill by decision.
    enum: ['happy-path', 'negative', 'edge-case'],
    default: 'happy-path',
  },
  categories: [{
    type: String,
    enum: ['crud', 'search', 'accessibility', 'readability', 'performance', 'navigation', 'ui'],
  }],
  priority: {
    type: String,
    enum: ['P0', 'P1', 'P2', 'P3'],
    default: 'P1',
  },
  status: {
    type: String,
    enum: ['planned', 'scripted', 'blocked'],
    default: 'planned',
  },

  mcpSteps: { type: [McpStepSchema], required: true, default: () => [] },
  // Semantic data-field plan. `default: undefined` so a
  // row with no data fields (fixtures, older plans) carries no
  // empty array, matching the additive-optional reads elsewhere.
  plannedDataFields: { type: [PlannedDataFieldSchema], default: undefined },
  suite: { type: String },
  role: { type: String },
  // Additive: absent on rows created before it existed. A startup update
  // fills it from the role's matching login.
  loginId: { type: String },
  // State-fixture identity. Schema-level regex
  // validation enforces the `entity:state` shape; parseStateId in
  // domain/testCases/stateId.ts is the only sanctioned splitter
  // (CI grep gate enforces).
  stateId: {
    type: String,
    validate: {
      validator: (v: string | undefined | null) =>
        v == null || /^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*$/.test(v),
      message: (props: { value: unknown }) =>
        `stateId ${JSON.stringify(props.value)} must match 'entity:state' (lowercase, alphanumeric + hyphens, single colon)`,
    },
  },
  rerunPolicy: {
    type: String,
    enum: ['always', 'self-skip-if-present'],
  },
  type: { type: String, enum: ['test', 'fixture'], default: 'test' },
  dependencies: { type: [String], default: [] },
  // Additive: absent unless a prerequisite test this one linked to was
  // deleted (ADR 0041).
  deletedPrerequisites: {
    type: [{ _id: false, stateId: { type: String, required: true }, name: { type: String, required: true } }],
    default: undefined,
  },

  // Own copies of a Requires' chain (ADR 0041). Optional and additive,
  // so no data update; `default: undefined` keeps it off rows that share.
  ownCopies: { type: [OwnCopySchema], default: undefined },
  // Cleaning up what a test creates. Optional and additive, so no
  // data update; absent on a test that plans no cleanup.
  cleanupSteps: { type: [McpStepSchema], default: undefined },
  noCleanupReason: String,
  // Healer fast-path markers. Additive; absent on
  // every existing row, set only when the two-signal classifier
  // fires on a failure. Cleared by the planner after re-plan.
  wasConsumed: { type: Boolean },
  wasConsumedDiagnosis: { type: String },
  wasConsumedFlaggedAt: { type: Date },
  // Source-CandidateTest FK. Sparse index below means
  // the field-presence join is index-driven rather than a
  // full collection scan. No `required` — see the TestCaseRow
  // docstring for the three legitimate null cases.
  candidateTestId: { type: String },
  copiedFromTestCaseId: { type: String },
  // The picked Test Data Set this test reads. Optional; additive.
  chosenDataSetId: { type: String },
  // Keeps every check of the test it was made from. Optional; additive.
  keepsAllChecks: { type: Boolean },
  // The team's code of its checks. Optional; additive.
  sourceChecks: {
    type: [new Schema<ISavedSourceCheck>({ words: { type: String, required: true }, code: { type: String, required: true }, runs: { type: String, enum: ['always', 'sometimes'] }, swallowed: { type: Boolean } }, { _id: false })],
    default: undefined,
  },
  sourceLibraryId: { type: String },
  sourceLibraryVersion: { type: Number },
  signInHelperFingerprint: { type: String },
  signInHelperUpgradeAvailable: { type: Number },
  // Sign-in match audit + write-back gate (URL-matched copies
  // only; absent for explicit pins). Additive, no migration.
  signInSourceUrl: { type: String },
  signInMatchedVia: { type: String },
  signInMatchConfidence: { type: String },
  signInMatchReason: { type: String },
  signInResolvedAt: { type: Date },
  // The sign-in ENTRY url (pre-redirect) threaded into
  // AUTH_<ROLE>_LOGIN_URL at run time. Additive, no migration.
  signInEntryUrl: { type: String },
  // Saved replayable login (locators only). `default: undefined`
  // so untouched/curated rows persist no empty subdoc. Additive, no migration.
  signInWalk: { type: SignInWalkSchema, default: undefined },
  // Additive and optional; absent on every existing row, so no
  // migration. Absence means "we never recorded how sign-in was reached",
  // which is exactly the pre-feature behavior.
  signInNavigation: { type: SignInNavigationSchema, default: undefined },
  // The seed's own path, and a path that leaves the run folder, are refused
  // here as well as in the repository, so a write that validates, an
  // import's check included, can't save them either.
  file: {
    type: String,
    validate: [
      { validator: (file: unknown) => !isReservedSpecFile(file), message: RESERVED_SPEC_FILE_MESSAGE },
      { validator: (file: unknown) => !isUnsafeSpecFile(file), message: UNSAFE_SPEC_FILE_MESSAGE },
    ],
  },
  seedFile: { type: String },

  snapshots: { type: [TestCaseSnapshotSchema], default: [] },

  // Retrieval embedding for semantic dedup — see TestCaseRow
  // for the tri-state contract. Same field shape + "not indexed"
  // rationale as CandidateTest/Hint. Additive + optional, so existing
  // rows validate; the boot backfill stamps them.
  vector: { type: [Number], default: undefined },
  embeddingModel: { type: String },
  embeddingDimensions: { type: Number },
  embeddedAt: { type: Date },
  pendingEmbed: { type: Boolean, default: false },

  testScriptId: String,
  writtenAt: Date,
  blockedReason: String,
  blockedAt: Date,
  blockedKind: { type: String, enum: ['sign-in', 'generation', 'prerequisite'] },

  generationAttempts: { type: Number, default: 0 },
  lastGenerationAttemptAt: Date,
  lastGenerationRunId: String,

  // `createdAt` / `updatedAt` are NOT declared here. They are maintained by
  // Mongoose via the `timestamps` option below.
  //
  // They used to be plain fields with `default: Date.now`, which meant every
  // write had to remember to bump `updatedAt` by hand. Of the 23 write
  // operations against this model, roughly 8 did — so the field held the date
  // of whichever write happened to remember, and `listByCandidateIds` (which
  // picks the most recent TestCase per candidate) was reading a value that was
  // usually stale. Writes also happen outside the repository, in
  // `routes/testCases.ts` and `routes/testPlans.ts`, so no repository-level
  // convention could have covered it either.
  //
  // The option covers every path, including bare `updateOne` calls that say
  // nothing about timestamps. `CandidateTest` has always done it this way.
}, { timestamps: true })

// Compound indexes for common filter patterns.
TestCaseSchema.index({ planId: 1, status: 1 })
TestCaseSchema.index({ applicationId: 1, variantId: 1, status: 1 })
// Supports `caseRepository.findIdsByApplication`: filter by
// applicationId, sorted by createdAt. It answers which of the tests a run
// template names are still in the app.
TestCaseSchema.index({ applicationId: 1, createdAt: 1 })
// Supports `caseRepository.findIdsByVariant`, what a Run Tests template
// set to "All tests" runs: filter by variantId, sorted by createdAt for a
// stable run order, so Mongo reads the variant's tests in order instead of
// sorting them in memory on every such run. Built at startup with the
// model's other indexes (`TestCase.syncIndexes()` in `db/connection.ts`).
TestCaseSchema.index({ variantId: 1, createdAt: 1 })

// Auth-fixture role lookup index — supports the case-insensitive
// find-by-role for sign-in fixtures (scoped to auth fixtures). NON-UNIQUE
// on purpose: a state fixture may legitimately
// carry a role too — it "runs AS" that role (e.g. a `leave:pending` state
// fixture that runs as Admin) — so `(variantId, type='fixture', role)` is
// NOT unique; the sign-in fixture and a state fixture can share a role. A
// partial-UNIQUE index can't express "auth fixtures only" because partial
// filters cannot match `stateId` ABSENT (`$exists:false` is disallowed
// there), which is exactly why an earlier unique form wrongly collided the
// two and failed to build. So uniqueness of the AUTH fixture per role is
// enforced at the application layer (`upsertFixturePlanByRole`
// find-then-upsert on the normalized role), and `findFixturePlanByRole`
// scopes its read to `stateId` absent so it returns the sign-in fixture,
// never a state fixture that happens to share the role.
//
// `ROLE_KEY_COLLATION` (strength 2) folds case — and, because stored roles
// are trimmed, surrounding whitespace — mirroring `normalizeRole`; the read
// queries under the same collation so its lookups hit this index. Built via
// `TestCase.syncIndexes()` in `db/connection.ts` (materializes even where
// `autoIndex` is off).
TestCaseSchema.index(
  { variantId: 1, type: 1, role: 1 },
  {
    partialFilterExpression: {
      type: 'fixture',
      role: { $exists: true, $type: 'string' },
    },
    collation: ROLE_KEY_COLLATION,
    name: 'variantId_1_type_1_role_1_ci',
  },
)

// Provides-label uniqueness — at most one row per label per variant, a
// prerequisite test or a data setup step alike, so a Requires always has
// one answer (ADR 0041). Partial filter so only rows with a label are
// constrained; sign-in steps and unlabeled tests are unaffected.
//
// It replaces `variantId_1_type_1_stateId_1_unique`, which covered setup
// steps only. `TestCase.syncIndexes()` at startup drops that one, since
// the schema no longer declares it, and then builds this one. No normal
// test carried a label before, so nothing existing collides.
TestCaseSchema.index(
  { variantId: 1, stateId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      stateId: { $exists: true, $type: 'string' },
    },
    name: 'variantId_1_stateId_1_unique',
  },
)

// Source-CandidateTest FK lookup. Sparse so only the
// rows that DO have a candidateTestId participate — older rows
// and hand-authored rows (which legitimately have no source
// candidate) are not indexed. The Candidates tab's per-(app, variant)
// read endpoint joins TestCase → CandidateTest on this
// field; the sparse index is the difference between an indexed
// lookup and a scan as the corpus grows.
TestCaseSchema.index(
  { candidateTestId: 1 },
  { sparse: true, name: 'candidateTestId_1_sparse' },
)

// A copy finds the target's earlier copy of each source test by this pair.
// Partial rather than sparse: a sparse COMPOUND index keeps every row that
// has either field, and every row has variantId, so sparse would index all
// of them. The partial filter keeps only copied tests.
TestCaseSchema.index(
  { variantId: 1, copiedFromTestCaseId: 1 },
  {
    partialFilterExpression: { copiedFromTestCaseId: { $exists: true } },
    name: 'variantId_1_copiedFromTestCaseId_1_partial',
  },
)

export const TestCase = mongoose.model<ITestCase>('TestCase', TestCaseSchema)
