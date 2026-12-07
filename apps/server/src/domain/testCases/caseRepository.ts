/**
 * TestCaseRepository — persistence for individual test case specs.
 *
 * Replaces the embedded `TestPlan.testCases[]` array and the corresponding
 * testCase-touching methods on `TestPlanRepository`.
 *
 * Every mutating method is a direct `updateOne({_id}, ...)` against the
 * testcases collection — no positional operators, no parent-document
 * rewrites, no whole-plan validation at save time.
 */
import { randomUUID } from 'crypto'
import { TestCase, type TestCaseRow, type ISignInWalk, type BlockedKind, type IDeletedPrerequisite } from '@server/db/models/TestCase.js'
import type { TestCaseEmbeddingResult } from './retrieval/embed.js'
import { linkLabels, readChainRows, rowsNeeding, deletedPrerequisitesIn } from './stateFixtureGraph.js'
import { isSignInStep, listInWords } from '@ottotester/shared-types'
import { isValidStateId, stateIdInWords } from './stateId.js'
import { withRequestedMarksKept } from './dispatcher.js'
import { Application } from '@server/db/models/index.js'
import * as testScriptRepo from '@server/domain/testScripts/scriptRepository.js'
import * as suiteRepo from '@server/domain/testSuites/suiteRepository.js'
import { removeCanonicalFromMain, syncApplicationToMain, upsertCanonicalOnMain } from '@server/infrastructure/git/appRepo.js'
import type { CommitAuthor } from '@server/infrastructure/git/gitClient.js'
import type {
  TestIntent,
  TestCaseStatus,
  TestCasePriority,
  TestCategoryName,
  IMcpStep,
  ITestCaseSnapshot,
} from '@server/db/models/TestPlan.js'
import { ASSERTION_CANONICAL_KEYS, findSavedNumberProblems, type TypedAssertionGenerationContext } from '@server/db/models/mcpStep.js'
import { isValidDataFieldKey, type IPlannedDataField, type IOwnCopy } from '@server/db/models/plannedDataField.js'
import type { RecordedSignInNavigation } from '@server/types/index.js'
import { findCredentialForRole, loginKeyFor, normalizeRole, ROLE_KEY_COLLATION } from '@server/db/normalizeRole.js'
import { resolveLoginForRole } from '@server/domain/credentials/credentialsRepository.js'
import { overwriteUpdate } from '@server/db/overwriteRow.js'
import { isReservedSpecFile, isUnsafeSpecFile, RESERVED_SPEC_FILE_MESSAGE, SEED_SPEC_FILE, UNSAFE_SPEC_FILE_MESSAGE } from '@server/db/models/reservedSpecFile.js'

/** Origin+path only, http(s) only, or undefined. Defense-in-depth at
 * the landing-URL write seam: even though the caller strips, enforcing it here
 * means no future caller can persist a full auth URL (its query carries state
 * and one-time codes). */
function toLandingOriginPath(raw: string): string | undefined {
  try {
    const u = new URL(raw)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined
    return `${u.origin}${u.pathname}`
  } catch {
    return undefined
  }
}

/** Input shape for creating a new TestCase via the repository. */
export interface CreateTestCaseInput {
  _id?: string                    // optional: preserve existing id (used by migration + shredder)
  workspaceId: string             // required — TestCase model rejects writes without it
  planId: string
  applicationId: string
  variantId: string
  name: string
  description?: string
  workflow?: string
  intent?: TestIntent
  categories?: TestCategoryName[]
  priority?: TestCasePriority
  status?: TestCaseStatus
  mcpSteps?: IMcpStep[]
  /** Semantic data-field plan. Persisted verbatim;
   * the provisioner seeds the Test Data Set from this and the generator
   * reads `data.<key>` against it. Absent on fixtures and older rows. */
  plannedDataFields?: IPlannedDataField[]
  suite?: string
  role?: string
  /** State-fixture identity. Validated as
   * `entity:state` at the schema layer; use `formatStateId` from
   * `domain/testCases/stateId.ts` to compose. Set only on
   * fixture rows that establish app-state preconditions. */
  stateId?: string
  /** State-fixture re-run policy. Default `'always'`. */
  rerunPolicy?: 'always' | 'self-skip-if-present'
  type?: 'test' | 'fixture'
  dependencies?: string[]
  /** Requires whose chain this test runs on its own (ADR 0041). On an
   * update, an empty list clears them and leaving it out keeps them. */
  ownCopies?: IOwnCopy[]
  /** The steps that remove what this test creates, and why there are none
   * when the app can't delete it. On an update, an empty list or
   * an empty reason clears it, and leaving it out keeps it. */
  cleanupSteps?: IMcpStep[]
  noCleanupReason?: string
  /** Source CandidateTest this row was adopted from.
   * Stamped at create time by the planner when adopting a retrieved
   * candidate. Unstamped for hand-authored rows and for rows whose
   * source can't be inferred. See `TestCaseRow.candidateTestId` for
   * the full lifecycle. */
  candidateTestId?: string
  /** The picked Test Data Set this test reads (`TestCaseRow.chosenDataSetId`).
   * On an update, leaving it out keeps the saved one, and an empty string
   * clears it. */
  chosenDataSetId?: string
  /** `TestCaseRow.keepsAllChecks`. Only `true` is written; a save that
   * leaves it out keeps what the row has. */
  keepsAllChecks?: boolean
  /** `TestCaseRow.sourceChecks`. On an update, leaving it out keeps the saved
   * ones, and an empty list clears them. */
  sourceChecks?: TestCaseRow['sourceChecks']
  /** Stamped at copy-on-select time when a library fixture seeds this row. */
  sourceLibraryId?: string
  sourceLibraryVersion?: number
  /** Content-only fingerprint of the copied helper source, saved so
   * run-start can tell an untouched copy from a hand-edited one. */
  signInHelperFingerprint?: string
  /** Sign-in match audit + write-back gate — stamped on URL-matched
   * copies (absent for explicit pins). See TestCaseRow for the contract. */
  signInSourceUrl?: string
  signInMatchedVia?: string
  signInMatchConfidence?: 'high' | 'low'
  signInMatchReason?: string
  signInResolvedAt?: Date
  /** The app's sign-in ENTRY url (pre-redirect) the orchestrator
   * threads into AUTH_<ROLE>_LOGIN_URL. Stamped by the login-wall observer
   * on a URL match. See TestCaseRow.signInEntryUrl for the entry-vs-IdP
   * contract. */
  signInEntryUrl?: string
  /** Optional pre-resolved testScriptId — when copy-on-select creates
   * the TestScript first, the upsert can mark this row 'scripted' and
   * link to it in one shot. */
  testScriptId?: string
  file?: string
  seedFile?: string
  snapshots?: ITestCaseSnapshot[]
  /** Pre-computed embedding for semantic dedup, tri-state like
   * CandidateTest. Normally supplied by the planner (reusing the vector
   * it computed during its dedup pass) so create doesn't re-embed.
   * Omitted by other creators — the boot backfill embeds those rows. */
  embedding?: TestCaseEmbeddingResult | null
}

/** One planned data field of a saved provider, as the plan check and the
 * planner's prompt read it (ADR 0041): enough to say whether another test
 * can take its value with a `from`, without the value itself. */
export interface ProviderFieldDescriptor {
  key: string
  source: IPlannedDataField['source']
  kind: 'text' | 'file'
  /** Whether this field takes its own value from a prerequisite test. A
   * `from` can't point at it: it names the test that first types in or
   * hands on the value instead. */
  hasFrom: boolean
  /** Where that value comes from, so the plan check can check the field as
   * it is saved. Absent when it has none, or the plan sent a malformed one. */
  from?: { stateId: string; key: string }
}

/** A saved row's planned data fields as descriptors, without their values.
 * The one mapping, for the saved providers and the saved tests a plan sends
 * again alike. */
export function fieldDescriptorsOf(fields: readonly IPlannedDataField[] | undefined): ProviderFieldDescriptor[] {
  return (fields ?? []).map(f => ({
    key: f.key,
    source: f.source,
    kind: f.kind === 'file' ? 'file' : 'text',
    hasFrom: Boolean(f.from),
    ...(f.from ? { from: { stateId: f.from.stateId, key: f.from.key } } : {}),
  }))
}

/** A saved row that provides a label, as the plan check and the planner's
 * prompt read it. `requires` holds the labels of the rows it links to;
 * `fields` describes the data fields it declares. `unlinkedRequires` holds
 * the labels of prerequisite tests it linked to that were deleted, which a
 * later test with the label is linked in for (ADR 0041). */
export interface ProviderRow {
  _id: string
  name: string
  type: 'test' | 'fixture'
  stateId: string
  file?: string
  /** The role it signs in as, and that role's saved login: which sign-in
   * step runs before it. */
  role?: string
  loginId?: string
  dependencies: string[]
  requires: string[]
  unlinkedRequires: string[]
  fields: ProviderFieldDescriptor[]
  /** Its cleanup plan, so the run's chains can ask whether it cleans up
   * (`testPlansCleanup`). */
  cleanupSteps?: IMcpStep[]
  noCleanupReason?: string
}

/** A row that links to a provider, as the run groups read it. */
export type DependentRow = Pick<TestCaseRow, '_id' | 'name' | 'type' | 'stateId' | 'role' | 'loginId' | 'dependencies' | 'file' | 'ownCopies'>

/** A test that needs another to run first (`findTestsNeeding`). */
export type TestNeeding = Pick<TestCaseRow, '_id' | 'name'>

/** The reason a test is blocked when tests it needs to run first are
 * deleted (ADR 0041), shown in its Blocked box: every deleted test still
 * missing from its chain (`deletedPrerequisitesIn`), each label said
 * plainly, never the label itself. */
export function prerequisiteDeletedReason(notes: ReadonlyArray<IDeletedPrerequisite>): string {
  const names = listInWords(notes.map(n => `"${n.name}"`))
  // A note is only ever written for a valid label, so the words are there;
  // the fallback keeps the sentence whole if one isn't.
  const things = listInWords(notes.map(n => stateIdInWords(n.stateId) ?? 'the same thing'))
  return notes.length === 1
    ? `This test needs ${names} to run first, and that test was deleted. It won't run until another test sets up ${things}. Create Tests can plan one.`
    : `This test needs ${names} to run first, and those tests were deleted. It won't run until other tests set up ${things}. Create Tests can plan them.`
}

interface FindByPlanOptions {
  status?: TestCaseStatus | TestCaseStatus[]
  /** Also require this workspace. Routes pass it as a second tenancy
   * check on top of the plan lookup. */
  workspaceId?: string
}

// `isSignInStep` moved to @ottotester/shared-types so the screens use the same rule; re-exported here so callers don't change.
export { isSignInStep }

/** Whether a row provides a state other tests can require: it has a
 * Provides label, whether it is a prerequisite test or an older data setup
 * step (ADR 0041). The one copy of this check. */
export function providesState(tc: { stateId?: string }): boolean {
  return Boolean(tc.stateId)
}

/** Whether a row is a prerequisite test: a normal test that provides a
 * state. Unlike a setup step it counts as a test and reports its own pass
 * or fail (ADR 0041). The one copy of this check. */
export function isPrerequisiteTest(tc: { type?: string; stateId?: string }): boolean {
  return tc.type !== 'fixture' && providesState(tc)
}

/** An edit refused because a prerequisite it names isn't a test of the
 * edited test's own variant: missing, or in another variant or
 * workspace. The route answers 404, matched by `name`. */
export class PrerequisiteNotFoundError extends Error {
  constructor() {
    super("A test this one requires wasn't found in this variant. Pick its prerequisites again.")
    this.name = 'PrerequisiteNotFoundError'
  }
}

/** Refuse a save that gives a test the seed's own file, or a file outside
 * the tests folder (`reservedSpecFile.ts`). Every write in this repository
 * that can set a test's file calls it first, since an update skips the
 * schema's own check. Named `ValidationError` so a route answers 400, as it
 * does for Mongoose's own refusals. */
function refuseBadSpecFile(file: unknown): void {
  const message = isReservedSpecFile(file) ? RESERVED_SPEC_FILE_MESSAGE
    : isUnsafeSpecFile(file) ? UNSAFE_SPEC_FILE_MESSAGE : null
  if (!message) return
  const err = new Error(message)
  err.name = 'ValidationError'
  throw err
}

export class TestCaseRepository {
  /**
   * The first field this install's test model refuses a value in, or null
   * when it takes them all. A field the model doesn't know is not refused:
   * a save leaves it out. For an import, whose tests can come from a newer
   * install, where a value the model refuses, such as a check kind added
   * later, holds the test back rather than dropping the check. The fields
   * must include the ones a stored test needs, such as its variant.
   */
  fieldRefused(fields: Record<string, unknown>): string | null {
    const err = new TestCase(fields).validateSync()
    if (!err) return null
    const first = Object.values(err.errors)[0]
    return first?.path ?? 'a field'
  }

  /**
   * The role and login a row created for `role` stores. When the role
   * matches a saved login, the row holds that login's fixed key as its role
   * and the login's id, so a later rename of the login's role changes
   * nothing the row uses. Otherwise the row keeps the role it was given,
   * trimmed, and stays unlinked, as before. Every path that stores a role
   * goes through this, so none can skip it: `create`, the re-plan upserts
   * (`upsertByName`, `upsertFixturePlanByStateId`, and the link backfill
   * in `upsertFixturePlanByRole`), a person's edit (`applyEdit`), a plan
   * copy (`copyPlanCases`) and a built-in sign-in helper's install
   * (`copyLibraryFixtureToVariant`).
   *
   * The key is written in the exact casing of the login's sign-in step
   * when one exists. See {@link signInStepCasing}.
   */
  async linkToLogin(
    variantId: string,
    role: string | undefined,
  ): Promise<{ role?: string; loginId?: string }> {
    const trimmed = role?.trim() || undefined
    if (!trimmed) return { role: undefined }
    const login = await resolveLoginForRole(variantId, trimmed)
    if (!login) return { role: trimmed }
    return { role: await this.signInStepCasing(variantId, login.role), loginId: login.loginId }
  }

  /**
   * A login's key in the exact casing its sign-in step is stored under, or
   * the key itself when the login has no sign-in step yet.
   *
   * The step saves its session to `.auth/<its role>.json` and a test loads
   * the file named by its own role, letter for letter, and Linux file names
   * are case-sensitive. An install from before keys existed can hold a
   * step as "admin" for a login named "Admin", so a new test must take the
   * step's casing to load the file the step writes. Every other name built
   * from a role ignores case.
   */
  private async signInStepCasing(variantId: string, key: string): Promise<string> {
    const step = await TestCase.findOne({ variantId, type: 'fixture', role: key, stateId: { $exists: false } })
      .collation(ROLE_KEY_COLLATION)
      .select('role')
      .lean<{ role?: string } | null>()
    return step?.role?.trim() || key
  }

  /** The role a sign-in step is stored under for `role`: the matching
   * login's fixed key, or `role` itself when no login matches. Every
   * by-role lookup and update goes through this, so a test holding the key
   * and a caller passing the login's current name reach the same row. */
  private async signInRoleKey(variantId: string, role: string): Promise<string> {
    return normalizeRole((await resolveLoginForRole(variantId, role))?.role ?? role)
  }

  /**
   * Link a variant's unlinked rows to the saved logins just saved for it.
   * Returns how many it linked. Called when the variant's logins are
   * saved, the one way a login can appear, so a test whose role matched no
   * login is linked as soon as a login with that name is added or renamed
   * to. Only rows with no `loginId`, or one naming a login that is no
   * longer saved, are touched: a deleted login's tests move to a login
   * added again with its role.
   *
   * A linked row holds the login's key as its role, the same rule as
   * creation, because every setting and file name is built from the row's
   * role. A row matched by the login's current name, after a rename into
   * it, would otherwise be linked and still find no settings. A script made
   * under the old name fails on its next run and is made again. A sign-in
   * step is left as it is when the login already has one, since a login
   * has one sign-in step and two are never merged.
   */
  async linkUnlinkedToLogins(
    variantId: string,
    credentials: ReadonlyArray<{ id: string; key?: string; roles?: readonly string[] }>,
  ): Promise<number> {
    if (credentials.length === 0) return 0
    const savedIds = credentials.map(c => c.id)
    const rows = await TestCase.find({
      variantId,
      role: { $nin: [null, ''] },
      $or: [{ loginId: { $exists: false } }, { loginId: { $nin: savedIds } }],
    })
      .select('_id role type stateId loginId')
      .lean<Array<Pick<TestCaseRow, '_id' | 'role' | 'type' | 'stateId' | 'loginId'>>>()
    let linked = 0
    for (const row of rows) {
      const login = findCredentialForRole(credentials, row.role)
      if (!login) continue
      const key = loginKeyFor(login)
      const rekey = normalizeRole(row.role) !== normalizeRole(key)
      if (rekey && isSignInStep(row)) {
        const held = await TestCase.findOne({ variantId, type: 'fixture', role: key, stateId: { $exists: false }, _id: { $ne: row._id } })
          .collation(ROLE_KEY_COLLATION)
          .select('_id')
          .lean()
        if (held) continue
      }
      await TestCase.updateOne(
        { _id: row._id, loginId: row.loginId ?? { $exists: false } },
        { $set: rekey ? { loginId: login.id, role: await this.signInStepCasing(variantId, key) } : { loginId: login.id } },
      )
      linked++
    }
    return linked
  }

  /**
   * How many tests and sign-in steps on a variant sign in with each saved
   * login, by login id. A row counts for the login its `loginId` names, or,
   * when it has none or its login is gone, for the login its role matches.
   * The Credentials tab shows the count before a login is deleted, and the
   * save refuses to delete a login in use unless the person confirmed it.
   * State setup steps are not counted: one exists only for a role whose
   * tests already count.
   */
  async countLoginUse(
    variantId: string,
    credentials: ReadonlyArray<{ id: string; key?: string; roles?: readonly string[] }>,
  ): Promise<Map<string, { tests: number; signInSteps: number }>> {
    const counts = new Map(credentials.map(c => [c.id, { tests: 0, signInSteps: 0 }]))
    if (credentials.length === 0) return counts
    const rows = await TestCase.find({ variantId, role: { $nin: [null, ''] } })
      .select('role type stateId loginId')
      .lean<Array<Pick<TestCaseRow, 'role' | 'type' | 'stateId' | 'loginId'>>>()
    for (const row of rows) {
      const signInStep = isSignInStep(row)
      if (row.type === 'fixture' && !signInStep) continue
      const id = row.loginId && counts.has(row.loginId) ? row.loginId : findCredentialForRole(credentials, row.role)?.id
      const count = id ? counts.get(id) : undefined
      if (!count) continue
      if (signInStep) count.signInSteps++
      else count.tests++
    }
    return counts
  }

  async create(input: CreateTestCaseInput): Promise<TestCaseRow> {
    refuseBadSpecFile(input.file)
    const now = new Date()
    const linked = await this.linkToLogin(input.variantId, input.role)
    // Persist the caller-computed embedding (tri-state, same
    // contract as CandidateTest). The repo does NOT embed inline: that
    // would make every create hit the embedding provider (tests + hot
    // paths). The planner computes the vector during its dedup pass and
    // threads it here; other creators omit it and the boot backfill
    // embeds those rows later.
    //   - object    → vector + metadata, pendingEmbed false
    //   - null      → embed was attempted + failed; pendingEmbed true
    //   - undefined → not attempted; leave fields unset (backfill picks
    //                 it up via the `vector: {$exists:false}` match)
    const embeddingFields = unpackTestCaseEmbedding(input.embedding)
    const doc = await TestCase.create({
      _id: input._id ?? randomUUID(),
      workspaceId: input.workspaceId,
      planId: input.planId,
      applicationId: input.applicationId,
      variantId: input.variantId,
      name: input.name,
      description: input.description ?? '',
      ...embeddingFields,
      workflow: input.workflow ?? '',
      intent: input.intent ?? 'happy-path',
      categories: input.categories ?? [],
      priority: input.priority ?? 'P1',
      status: input.status ?? 'planned',
      mcpSteps: input.mcpSteps ?? [],
      plannedDataFields: input.plannedDataFields,
      suite: input.suite,
      // Store the DISPLAY role trimmed of surrounding whitespace
      // but case-preserved. Trimming (not lowercasing) is what lets the
      // case-insensitive collation index also enforce that roles differing
      // only by surrounding whitespace can't both exist; the operator's
      // chosen capitalization is never rewritten. `|| undefined` so a
      // whitespace-only role collapses to unset rather than an empty string.
      role: linked.role,
      loginId: linked.loginId,
      stateId: input.stateId,
      rerunPolicy: input.rerunPolicy,
      type: input.type ?? 'test',
      dependencies: input.dependencies ?? [],
      ...(input.ownCopies && input.ownCopies.length > 0 ? { ownCopies: input.ownCopies } : {}),
      ...(input.cleanupSteps && input.cleanupSteps.length > 0 ? { cleanupSteps: input.cleanupSteps } : {}),
      ...(input.noCleanupReason ? { noCleanupReason: input.noCleanupReason } : {}),
      candidateTestId: input.candidateTestId,
      ...(input.chosenDataSetId ? { chosenDataSetId: input.chosenDataSetId } : {}),
      ...(input.keepsAllChecks ? { keepsAllChecks: true } : {}),
      ...(input.sourceChecks?.length ? { sourceChecks: input.sourceChecks } : {}),
      sourceLibraryId: input.sourceLibraryId,
      sourceLibraryVersion: input.sourceLibraryVersion,
      signInHelperFingerprint: input.signInHelperFingerprint,
      signInSourceUrl: input.signInSourceUrl,
      signInMatchedVia: input.signInMatchedVia,
      signInMatchConfidence: input.signInMatchConfidence,
      signInMatchReason: input.signInMatchReason,
      signInResolvedAt: input.signInResolvedAt,
      signInEntryUrl: input.signInEntryUrl,
      testScriptId: input.testScriptId,
      writtenAt: input.testScriptId ? now : undefined,
      file: input.file,
      seedFile: input.seedFile,
      snapshots: input.snapshots ?? [],
      // No `createdAt` / `updatedAt` here — the schema's `timestamps` option
      // sets both on insert and keeps `updatedAt` current on every later
      // write, including the ones outside this repository.
    })
    return doc.toObject() as TestCaseRow
  }

  async findById(id: string): Promise<TestCaseRow | null> {
    return TestCase.findById(id).lean<TestCaseRow>()
  }

  /** Fetch only the planning fields of a test case — `intent`,
   * `description`, `mcpSteps`. For callers that need the plan but not
   * the full row (the healer's ground-truth plan);
   * projecting away large fields like `snapshots` keeps the per-failure
   * Mongo payload small. */
  async findPlanFieldsById(
    id: string,
  ): Promise<Pick<TestCaseRow, 'intent' | 'description' | 'mcpSteps'> | null> {
    return TestCase.findById(id)
      .select('intent description mcpSteps')
      .lean<Pick<TestCaseRow, 'intent' | 'description' | 'mcpSteps'>>()
  }

  /** Fetch only what decides whether a block may be cleared — `status`,
   * `blockedKind`, `blockedReason`. Exactly the shape
   * `canRetrySignInBlock` reads.
   *
   * Projected for the same reason as the plan fields above, and it matters
   * more here: this runs for every test a run observes passing, and the
   * full row carries `snapshots` and the embedding `vector`. */
  async findBlockFieldsById(
    id: string,
  ): Promise<Pick<TestCaseRow, 'status' | 'blockedKind' | 'blockedReason'> | null> {
    return TestCase.findById(id)
      .select('status blockedKind blockedReason')
      .lean<Pick<TestCaseRow, 'status' | 'blockedKind' | 'blockedReason'>>()
  }

  async findByPlan(planId: string, opts: FindByPlanOptions = {}): Promise<TestCaseRow[]> {
    const filter: Record<string, unknown> = { planId }
    if (opts.workspaceId !== undefined) filter.workspaceId = opts.workspaceId
    if (opts.status !== undefined) {
      filter.status = Array.isArray(opts.status) ? { $in: opts.status } : opts.status
    }
    return TestCase.find(filter).sort({ createdAt: 1 }).lean<TestCaseRow[]>()
  }

  async findByIds(ids: string[]): Promise<TestCaseRow[]> {
    if (ids.length === 0) return []
    return TestCase.find({ _id: { $in: ids } }).lean<TestCaseRow[]>()
  }

  /** Every test and helper on a variant, across all its plans, as stored.
   * A copy between variants reads both ends whole: it matches by earlier
   * copy and by name across plans, and follows prerequisites anywhere in
   * the variant. Scoped by workspace as well as variant. */
  async findAllByVariant(variantId: string, workspaceId: string): Promise<TestCaseRow[]> {
    return TestCase.find({ variantId, workspaceId }).sort({ createdAt: 1 }).lean<TestCaseRow[]>()
  }

  /**
   * Make a stored test equal to `next`, field for field, in place. Its id,
   * workspace and `createdAt` stay. A copy replacing a target test with the
   * source's version uses it, and so does Undo putting the earlier version
   * back. Returns false when the test no longer exists.
   *
   * `restoringSavedCopy` is for that put-back only: the earlier version is
   * the server's own saved copy of the test, so it comes back even with a
   * file a save now refuses. A run still refuses that file
   * (`findWithUnsafeSpecFile`), and the test says to recreate it.
   */
  async overwrite(id: string, next: Record<string, unknown>, opts: { restoringSavedCopy?: boolean } = {}): Promise<boolean> {
    if (!opts.restoringSavedCopy) refuseBadSpecFile(next.file)
    const current = await TestCase.findById(id).lean<Record<string, unknown> | null>()
    if (!current) return false
    await TestCase.updateOne({ _id: id }, overwriteUpdate(current, next))
    return true
  }

  /** Stamp a computed embedding onto a test case (boot backfill).
   * Clears `pendingEmbed`. */
  async setEmbedding(
    id: string,
    embedding: { vector: number[]; embeddingModel: string; embeddingDimensions: number; embeddedAt: Date },
  ): Promise<void> {
    await TestCase.updateOne(
      { _id: id },
      {
        $set: {
          vector: embedding.vector,
          embeddingModel: embedding.embeddingModel,
          embeddingDimensions: embedding.embeddingDimensions,
          embeddedAt: embedding.embeddedAt,
          pendingEmbed: false,
        },
      },
    )
  }

  /** Re-flag a test case as needing an embed (boot backfill retry
   * path) — set when a backfill embed attempt fails so the next pass
   * picks it up. */
  async markPendingEmbed(id: string): Promise<void> {
    await TestCase.updateOne({ _id: id }, { $set: { pendingEmbed: true } })
  }

  /** Lean read of a variant's existing REGULAR test cases for the
   * plan-time semantic dedup. Projects only identity + the
   * stored embedding — the dedup compares vectors, it doesn't need the
   * full row. Fixtures are excluded (they dedup by role, not meaning).
   * Rows without a vector (backfill pending / embed failed) are still
   * returned; the dedup just gets no signal from them, which is safe. */
  async findForSemanticDedup(
    variantId: string,
  ): Promise<Array<{ _id: string; name: string; vector?: number[]; embeddingModel?: string; embeddingDimensions?: number }>> {
    return TestCase.find({ variantId, type: { $ne: 'fixture' } })
      .select({ _id: 1, name: 1, vector: 1, embeddingModel: 1, embeddingDimensions: 1 })
      .lean<Array<{ _id: string; name: string; vector?: number[]; embeddingModel?: string; embeddingDimensions?: number }>>()
      .exec()
  }

  /** How many real tests a variant has, for the telemetry app shape.
   * Fixtures are excluded because a sign-in helper is not a
   * test, and the pool bands this number to describe how large a suite
   * is. Counted rather than fetched: nothing wants the rows. */
  async countTestsForVariant(variantId: string): Promise<number> {
    return TestCase.countDocuments({ variantId, type: { $ne: 'fixture' } })
  }

  /** Slim projection used by the Test Coverage calculation.
   *
   * For one (workspace, app, variant), returns every TestCase whose
   * `candidateTestId` is in the supplied set. Variant-scoped so a
   * test authored in variant A doesn't score variant B's coverage.
   * Workspace + app are belt-and-braces tenancy defense (the
   * candidateTestId set is already filtered upstream to the app's
   * candidates, but a mismatched workspace would short-circuit
   * silently and the join would still return rows; the explicit
   * filter prevents that).
   *
   * Returns every field the calculation needs: the link, the name for
   * the detail card, the script id whose stored health decides
   * "passing", `type` so sign-in helpers can be left out, and
   * `updatedAt` to pick the most recent test per suggestion. */
  async listByCandidateIds(
    workspaceId: string,
    applicationId: string,
    variantId: string,
    candidateIds: string[],
  ): Promise<Array<{
    _id: string
    candidateTestId: string
    testName: string
    testScriptId?: string
    type: 'test' | 'fixture'
    updatedAt: Date
  }>> {
    if (candidateIds.length === 0) return []
    const rows = await TestCase.find({
      workspaceId,
      applicationId,
      variantId,
      candidateTestId: { $in: candidateIds },
    })
      .select({ _id: 1, candidateTestId: 1, name: 1, testScriptId: 1, type: 1, updatedAt: 1 })
      .lean<Array<{
        _id: string
        candidateTestId: string
        name: string
        testScriptId?: string
        type?: 'test' | 'fixture'
        updatedAt: Date
      }>>()
      .exec()
    return rows.map(r => ({
      _id: r._id,
      candidateTestId: r.candidateTestId,
      testName: r.name,
      testScriptId: r.testScriptId || undefined,
      type: r.type ?? 'test',
      updatedAt: r.updatedAt,
    }))
  }

  /** Ids of the tests in one variant that count toward no active
   * suggestion: no link, a link to a suggestion that no longer exists,
   * or a link to an archived one. Sign-in helpers are never included;
   * they set up a session rather than check a requirement.
   *
   * The caller passes the active suggestion ids it is already counting,
   * so this list and the coverage denominator are read from one source.
   * `$nin` also matches a missing or null field, which is what makes an
   * unlinked test show up here instead of vanishing. */
  async listUncountedTestIds(
    workspaceId: string,
    applicationId: string,
    variantId: string,
    activeCandidateIds: readonly string[],
  ): Promise<string[]> {
    const rows = await TestCase.find({
      workspaceId,
      applicationId,
      variantId,
      type: { $ne: 'fixture' },
      candidateTestId: { $nin: [...activeCandidateIds] },
    })
      .select({ _id: 1 })
      .lean<Array<{ _id: string }>>()
      .exec()
    return rows.map(r => r._id)
  }

  /** Link one test to a suggestion, for "Add as a suggestion".
   *
   * Only this test is touched. The write is conditional: it lands only
   * when the test is not a sign-in helper and its link is still what the
   * caller checked (`priorCandidateTestId`, or empty), or already points
   * at the target. So a test someone linked elsewhere in the meantime is
   * refused rather than overwritten, and repeating the same link is a
   * harmless no-op. Returns whether the test now links to the target. */
  async linkToCandidate(
    testCaseId: string,
    candidateTestId: string,
    priorCandidateTestId?: string,
  ): Promise<boolean> {
    const allowed = priorCandidateTestId
      ? [priorCandidateTestId, candidateTestId]
      : [null, '', candidateTestId]
    const result = await TestCase.updateOne(
      { _id: testCaseId, type: { $ne: 'fixture' }, candidateTestId: { $in: allowed } },
      { $set: { candidateTestId } },
    )
    return result.matchedCount === 1
  }

  /** Which of the given suggestions have at least one test built from
   * them, in ANY variant of the application.
   *
   * This is the "in use" question the suggestion repository asks before
   * it deletes anything. It is deliberately app-wide, unlike
   * `listByCandidateIds` above: a suggestion is in use if any variant
   * relies on it, because plan copies carry the same `candidateTestId`
   * into every variant they reach. Sign-in helpers count too; deleting a
   * suggestion a helper points at would leave that link dangling just the
   * same. Returns a set so callers can test membership directly. */
  async listLinkedCandidateIds(
    applicationId: string,
    candidateIds: readonly string[],
  ): Promise<Set<string>> {
    if (candidateIds.length === 0) return new Set()
    const ids = await TestCase.distinct('candidateTestId', {
      applicationId,
      candidateTestId: { $in: [...candidateIds] },
    })
    return new Set(ids.filter((id): id is string => typeof id === 'string'))
  }

  /** Return every TestCase id for an application, across all its
   * variants, ordered by creation time. Returns `[]` if the application has
   * no test cases yet.
   *
   * A run of "All tests" does not use this: it runs only its own variant's
   * tests, through {@link findIdsByVariant}. Taking every variant's tests
   * ran another variant's tests against this variant's address and changed
   * their pass or fail state.
   *
   * `among` narrows the answer to those ids: of the tests a run template
   * names, the ones that still exist in this application. A test that was
   * deleted, or one from another application, is simply not returned. An
   * empty `among` returns `[]`, never the whole application, because a
   * caller asking "which of these" asked about none. */
  async findIdsByApplication(applicationId: string, among?: readonly string[]): Promise<string[]> {
    if (among && among.length === 0) return []
    const filter: Record<string, unknown> = { applicationId }
    if (among) filter._id = { $in: [...among] }
    const cases = await TestCase.find(filter)
      .select('_id')
      .sort({ createdAt: 1 })
      .lean<{ _id: string }[]>()
    return cases.map(tc => tc._id)
  }

  /** Every test id on one variant, oldest first, for a stable run order.
   * What a Run Tests template set to "All tests" runs: its own variant's
   * tests. Each variant keeps its own tests, so the app's other variants
   * are left out; their tests run against their own address, read their
   * own Test Data, and keep their own pass or fail state. Returns `[]` for
   * a variant with no tests; the caller decides whether that refuses the
   * run. */
  async findIdsByVariant(variantId: string): Promise<string[]> {
    const cases = await TestCase.find({ variantId })
      .select('_id')
      .sort({ createdAt: 1 })
      .lean<{ _id: string }[]>()
    return cases.map(tc => tc._id)
  }

  /** The tests among `among` that exist in this workspace. The
   * workspace-scoped twin of `findIdsByApplication`, for a write that names
   * tests up front: whatever is not returned is missing or belongs to
   * another workspace, and the caller refuses the write. Order is not kept;
   * the caller only asks which ones are here. */
  async findIdsInWorkspace(workspaceId: string, among: readonly string[]): Promise<string[]> {
    if (among.length === 0) return []
    const cases = await TestCase.find({ _id: { $in: [...among] }, workspaceId })
      .select('_id')
      .lean<{ _id: string }[]>()
    return cases.map(tc => tc._id)
  }

  /** Each of `ids`'s workspace, read from the tests themselves. A missing
   * test is absent from the map. For a reader that holds a record by test
   * id (a script, above all) and must check the record and its test are in
   * the same workspace before trusting it. */
  async workspaceIdsOf(ids: readonly string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map()
    const cases = await TestCase.find({ _id: { $in: [...ids] } })
      .select('_id workspaceId')
      .lean<{ _id: string; workspaceId: string }[]>()
    return new Map(cases.map(tc => [tc._id, tc.workspaceId]))
  }

  async findByName(planId: string, name: string): Promise<TestCaseRow | null> {
    return TestCase.findOne({ planId, name }).lean<TestCaseRow>()
  }

  /** Find the fixture-plan TestCase for a given role on a variant. A
   * "fixture plan" is the TestCase row carrying `type='fixture'`, role,
   * status, file path, etc. — the planning identity for an auth setup
   * spec. The corresponding executable Playwright fixture (the runtime
   * `.spec.ts` under `tests/_fixtures/`) lives in TestScript and links
   * back via `testScriptId`. Dedup key is (variantId, type='fixture',
   * role) — at most one fixture plan per role per variant. Returns null
   * when none exists. See `CLAUDE.md` for the fixture / fixture-plan
   * terminology distinction.
   *
   * Matches case-insensitively: the query value is folded with
   * the shared `normalizeRole` key and compared under `ROLE_KEY_COLLATION`
   * so the planner's regenerated `applicant` still finds a saved
   * `Applicant` (the stored display casing is preserved untouched). The
   * collation matches the same-shaped `(variantId, type, role)` index, so
   * this read is index-covered.
   *
   * Returns the AUTH (sign-in) fixture only: the query excludes state
   * fixtures (`stateId` absent). A state fixture may carry the same role —
   * it "runs AS" that role — but it is identified by `stateId`, not role,
   * and is found via `findFixturePlanByStateId`. Without this scope a state
   * fixture sharing a role could be returned as the sign-in fixture. */
  /** Every fixture plan (sign-in and state setup steps) for a variant,
   * oldest first so prompts render them in a stable order. */
  async findFixturePlans(variantId: string): Promise<TestCaseRow[]> {
    return TestCase.find({ variantId, type: 'fixture' })
      .sort({ createdAt: 1 })
      .lean<TestCaseRow[]>()
  }

  async findFixturePlanByRole(variantId: string, role: string): Promise<TestCaseRow | null> {
    const key = await this.signInRoleKey(variantId, role)
    if (!key) return null
    return TestCase.findOne({ variantId, type: 'fixture', role: key, stateId: { $exists: false } })
      .collation(ROLE_KEY_COLLATION)
      .lean<TestCaseRow>()
  }

  /** Upsert a fixture plan by (variantId, type='fixture', role). Creates
   * the row when no fixture plan exists for the role; updates the
   * existing row's captured walk in place otherwise. Resets status to
   * 'planned' when the captured steps differ materially from the
   * persisted ones — that triggers regeneration of the fixture's
   * TestScript on the next run. Idempotent on identical input. */
  async upsertFixturePlanByRole(input: CreateTestCaseInput & { role: string; variantId: string; clearSignInResolution?: boolean }): Promise<TestCaseRow> {
    refuseBadSpecFile(input.file)
    const existing = await this.findFixturePlanByRole(input.variantId, input.role)
    if (!existing) {
      return this.create({ ...input, type: 'fixture' })
    }
    const stepsChanged = materialStepsChanged(existing.mcpSteps, input.mcpSteps)
    // Library copies pre-create the TestScript and pass an explicit
    // status='scripted' + testScriptId. Honor that — the spec is already
    // resolved, no regeneration needed. For planner-driven captures,
    // fall back to the prior behavior: reset to 'planned' on material
    // step changes so the generator picks it up next.
    //
    // But NOT for a fixture that is already 'scripted'. A
    // scripted fixture has a working spec on disk; the planner re-walks
    // sign-in every run, so its freshly-captured steps routinely drift
    // from the saved ones, which used to reset a passing fixture to
    // 'planned'. That stranded it: the generator only regenerates
    // scripts whose health is 'failing' (a passing fixture is skipped),
    // so it never returned to 'scripted', and the fixtures menu
    // (status='scripted' only) then hid it — blocking every dependent
    // test with "fixture dependency unavailable". The correct trigger to
    // rebuild a working fixture is its script actually FAILING at
    // execution (heal/regenerate keys on healthStatus='failing'), not
    // step drift. Only non-scripted fixtures (planned/blocked) still
    // reset on step change so first-time captures get picked up.
    const nextStatus = input.status
      ? input.status
      : stepsChanged && existing.status !== 'scripted'
        ? 'planned'
        : existing.status
    const $set: Record<string, unknown> = {
      name: input.name,
      mcpSteps: input.mcpSteps ?? existing.mcpSteps,
      intent: input.intent ?? existing.intent,
      categories: input.categories ?? existing.categories,
      priority: input.priority ?? existing.priority,
      file: input.file ?? existing.file,
      status: nextStatus,
      updatedAt: new Date(),
    }
    if (input.testScriptId !== undefined) {
      $set.testScriptId = input.testScriptId
      $set.writtenAt = new Date()
    }
    if (input.sourceLibraryId !== undefined) $set.sourceLibraryId = input.sourceLibraryId
    if (input.sourceLibraryVersion !== undefined) $set.sourceLibraryVersion = input.sourceLibraryVersion
    if (input.signInHelperFingerprint !== undefined) $set.signInHelperFingerprint = input.signInHelperFingerprint
    if (input.signInSourceUrl !== undefined) $set.signInSourceUrl = input.signInSourceUrl
    if (input.signInMatchedVia !== undefined) $set.signInMatchedVia = input.signInMatchedVia
    if (input.signInMatchConfidence !== undefined) $set.signInMatchConfidence = input.signInMatchConfidence
    if (input.signInMatchReason !== undefined) $set.signInMatchReason = input.signInMatchReason
    if (input.signInResolvedAt !== undefined) $set.signInResolvedAt = input.signInResolvedAt
    if (input.signInEntryUrl !== undefined) $set.signInEntryUrl = input.signInEntryUrl
    // The step keeps its role, which is already the login's key. A step
    // from before links existed gets its login's id here.
    if (!existing.loginId) {
      const linked = await this.linkToLogin(input.variantId, existing.role ?? input.role)
      if (linked.loginId) $set.loginId = linked.loginId
    }
    const update: Record<string, unknown> = { $set }
    const $unset: Record<string, unknown> = {}
    // Clear stale sign-in audit when a plan is re-copied via a non-URL
    // path (an explicit pin) so a prior run's URL match can't drive a
    // write-back. The signIn* inputs are all undefined
    // in that case, so the conditional $set lines above are skipped and
    // there is no $set/$unset conflict.
    if (input.clearSignInResolution) {
      Object.assign($unset, {
        signInSourceUrl: '', signInMatchedVia: '', signInMatchConfidence: '',
        signInMatchReason: '', signInResolvedAt: '', signInEntryUrl: '',
      })
    }
    // A curated helper (`sourceLibraryId`) and a hand-walked `signInWalk`
    // are mutually exclusive. When this upsert curates the fixture, drop
    // any prior hand-walked recipe (attached out-of-band via
    // `setSignInWalkByRole`) so the "absent on curated fixtures" contract
    // holds and the replay never selects a stale walk.
    if (input.sourceLibraryId !== undefined) {
      $unset.signInWalk = ''
      // A freshly (re-)materialized copy is never "upgrade
      // available"; clear any advisory a prior edited-and-behind state set.
      $unset.signInHelperUpgradeAvailable = ''
    }
    if (Object.keys($unset).length > 0) update.$unset = $unset
    await TestCase.updateOne({ _id: existing._id }, update)
    const refreshed = await this.findById(existing._id)
    return refreshed!
  }

  /** Attach a captured saved login to an existing fixture plan by
   * role. This is the SINGLE attach site for `signInWalk`: the
   * planner calls it after the fixture-upsert pass for every walk it
   * captured this run, so the walk lands whether the helper was just
   * planned OR already existed and was not re-emitted (an earlier gap:
   * attaching only inside the upsert pass dropped walks for pre-existing
   * helpers the planner doesn't re-emit). Skips curated helpers
   * (`sourceLibraryId` present): a curated fixture signs in via its recipe,
   * not a hand-walked replay, and the two are mutually exclusive.
   * Returns true when a non-curated fixture row matched. */
  async setSignInWalkByRole(variantId: string, role: string, signInWalk: ISignInWalk): Promise<boolean> {
    const key = await this.signInRoleKey(variantId, role)
    if (!key) return false
    // Case-insensitive role match, same key + collation as
    // findFixturePlanByRole so the walk lands on a `Applicant` row even
    // when the planner captured it under `applicant`. Scoped to the AUTH
    // fixture (`stateId` absent), matching findFixturePlanByRole, so a state
    // fixture sharing the role never receives the sign-in walk.
    const res = await TestCase.updateOne(
      { variantId, type: 'fixture', role: key, sourceLibraryId: { $exists: false }, stateId: { $exists: false } },
      { $set: { signInWalk, updatedAt: new Date() } },
    ).collation(ROLE_KEY_COLLATION)
    return res.matchedCount > 0
  }

  /**
   * Re-point tests at their role's current sign-in step, where the store
   * can prove which link was the sign-in one. Returns the ids of the tests
   * it changed.
   *
   * A test reaches its sign-in step through `dependencies`, a list of ids
   * that also holds any state setup steps. When a step is deleted, its id
   * stays in that list and nothing records whether it was a sign-in step
   * or a state step. So only one case is repaired: a test with a role and
   * no live sign-in link. Its one missing link is replaced by the role's
   * current sign-in step, or that step is added when no link is missing. A
   * live link is never removed or replaced, and a test with two or more
   * missing links is left alone, because which of them was the sign-in
   * step cannot be told. Without this, tests whose sign-in step was
   * deleted stayed skipped for good, even after a later run built a new
   * sign-in step for the same role.
   */
  async relinkSignInDependencies(variantId: string): Promise<string[]> {
    const tests = await TestCase.find({ variantId, type: { $ne: 'fixture' }, role: { $nin: [null, ''] } })
      .select('_id role dependencies')
      .lean<Array<Pick<TestCaseRow, '_id' | 'role' | 'dependencies'>>>()
    if (tests.length === 0) return []

    const linkedIds = [...new Set(tests.flatMap(t => t.dependencies ?? []))]
    const live = linkedIds.length > 0
      ? await TestCase.find({ _id: { $in: linkedIds } })
        .select('_id type role stateId')
        .lean<Array<Pick<TestCaseRow, '_id' | 'type' | 'role' | 'stateId'>>>()
      : []
    const liveById = new Map(live.map(row => [String(row._id), row]))
    const isLiveSignIn = (id: string): boolean => {
      const row = liveById.get(id)
      return Boolean(row && isSignInStep(row))
    }

    // One lookup per role, however many tests share it.
    const signInByRole = new Map<string, string | null>()
    const repaired: string[] = []
    for (const test of tests) {
      const links = test.dependencies ?? []
      if (links.some(isLiveSignIn)) continue
      const missing = links.filter(id => !liveById.has(id))
      if (missing.length > 1) continue
      const key = normalizeRole(test.role)
      if (!key) continue
      if (!signInByRole.has(key)) {
        signInByRole.set(key, (await this.findFixturePlanByRole(variantId, key))?._id ?? null)
      }
      const signInId = signInByRole.get(key)
      if (!signInId) continue
      const next = missing.length === 1
        ? links.map(id => (id === missing[0] ? signInId : id))
        : [...links, signInId]
      await TestCase.updateOne({ _id: test._id }, { $set: { dependencies: next, updatedAt: new Date() } })
      repaired.push(String(test._id))
    }
    return repaired
  }

  /**
   * Save how sign-in was REACHED for a role's auth fixture.
   *
   * Deliberately NOT scoped to `sourceLibraryId: { $exists: false }`, unlike
   * `setSignInWalkByRole` above. That scoping is right for a saved walk, which
   * is the alternative to a curated helper — but reaching the provider is the
   * problem curated helpers have too. In fact it is worse for them: a curated
   * helper knows how to fill the provider's form and still has no idea how to
   * get to it, which is exactly the gap this closes.
   *
   * Same case-insensitive role key + collation as `findFixturePlanByRole`, and
   * still scoped to the AUTH fixture (`stateId` absent) so a state fixture
   * sharing a role never receives it.
   *
   * Re-capture REPLACES the whole subdocument rather than merging into it,
   * which also clears any `staleAt` for free — a fresh successful capture is
   * by definition not stale. (A `$set` of the parent plus a `$unset` of
   * `signInNavigation.staleAt` would be both redundant and a Mongo path
   * conflict, so the replace is the mechanism, not an oversight.)
   *
   * `runValidators` is load-bearing, not decoration. `updateOne` skips schema
   * validation by default, so the conditional `required` rules that carry the
   * `RecordedSignInStep` discriminated union into the database would never
   * fire on this path — the one path that actually writes the field. Without
   * it a role locator could be stored with no role or name, and later this
   * data is turned into executable Playwright source, where that becomes
   * `getByRole('undefined', ...)` at replay time.
   */
  async setSignInNavigationByRole(
    variantId: string,
    role: string,
    signInNavigation: RecordedSignInNavigation,
  ): Promise<boolean> {
    const key = await this.signInRoleKey(variantId, role)
    if (!key) return false
    const res = await TestCase.updateOne(
      { variantId, type: 'fixture', role: key, stateId: { $exists: false } },
      { $set: { signInNavigation, updatedAt: new Date() } },
      { runValidators: true },
    ).collation(ROLE_KEY_COLLATION)
    return res.matchedCount > 0
  }

  /**
   * Stamp the app page a successful sign-in landed on onto the role's recording,
   * so the generated helper's session-reuse check has positive
   * evidence a saved session is really live. Only updates an EXISTING recording
   * — never creates one (that is the observer's job) — so an absent recording
   * just leaves the reuse check to fall back to a fresh sign-in. Best-effort;
   * the caller swallows failures.
   */
  async setSignInNavigationLandingUrlByRole(
    variantId: string,
    role: string,
    landingUrl: string,
  ): Promise<boolean> {
    const key = await this.signInRoleKey(variantId, role)
    // Store origin+path only, http(s) only (defense-in-depth) — a full
    // auth URL's query carries state and one-time codes and must never persist.
    const clean = toLandingOriginPath(landingUrl)
    if (!key || !clean) return false
    const res = await TestCase.updateOne(
      { variantId, type: 'fixture', role: key, stateId: { $exists: false }, 'signInNavigation.recordingId': { $exists: true } },
      { $set: { 'signInNavigation.landingUrl': clean, updatedAt: new Date() } },
    ).collation(ROLE_KEY_COLLATION)
    return res.matchedCount > 0
  }

  /**
   * Mark a recorded sign-in path stale, but ONLY the exact recording that
   * failed.
   *
   * A replay that fails reports back so the recording stops being trusted.
   * That report can arrive late:
   *
   *     run A starts with v1 → a planning run captures v2
   *     → run A finishes and reports v1 failed
   *
   * An unconditional write would condemn v2, which nothing has tested. Keying
   * the update on `recordingId` makes the stale write a compare-and-set: it
   * lands only while the stored recording is still the one that was attempted,
   * so a late report is a no-op and duplicate reports from parallel tests are
   * harmless.
   *
   * Returns false when the recording has already been replaced — not an error,
   * just a report that no longer applies.
   */
  async markSignInNavigationStaleById(
    variantId: string,
    role: string,
    recordingId: string,
  ): Promise<boolean> {
    const key = await this.signInRoleKey(variantId, role)
    if (!key || !recordingId) return false
    const res = await TestCase.updateOne(
      {
        variantId,
        type: 'fixture',
        role: key,
        stateId: { $exists: false },
        'signInNavigation.recordingId': recordingId,
      },
      { $set: { 'signInNavigation.staleAt': new Date(), updatedAt: new Date() } },
    ).collation(ROLE_KEY_COLLATION)
    return res.matchedCount > 0
  }

  /**
   * Stamp the "a newer version is available" advisory on an EDITED,
   * out-of-date curated helper that run-start kept rather than upgraded. The
   * version is the newer catalog version the operator could move to; it is
   * cleared automatically the next time the copy is (re-)materialized.
   */
  async setSignInHelperUpgradeAvailable(testCaseId: string, catalogVersion: number): Promise<void> {
    await TestCase.updateOne(
      { _id: testCaseId },
      { $set: { signInHelperUpgradeAvailable: catalogVersion, updatedAt: new Date() } },
    )
  }

  /** Link a freshly-created TestScript to its fixture plan and flip the
   * plan to 'scripted' in a single write. The library copy-on-select
   * path (`copyLibraryFixtureToVariant`) creates the plan BEFORE the
   * script — the script needs the plan's id as its `testCaseId` — so the
   * back-reference is stamped here. Writing `testScriptId` and
   * `status: 'scripted'` together preserves the "scripted ⇒ has script"
   * invariant even if the run dies between the two writes; `writtenAt`
   * mirrors the `create`/`upsertFixturePlanByRole` convention of stamping
   * it whenever a `testScriptId` is set. */
  async markScripted(testCaseId: string, testScriptId: string): Promise<void> {
    const now = new Date()
    await TestCase.updateOne(
      { _id: testCaseId },
      { $set: { testScriptId, status: 'scripted', writtenAt: now, updatedAt: now } },
    )
  }

  /** Find a state-fixture plan by (variantId, type='fixture', stateId).
   * Mirror of `findFixturePlanByRole` for state fixtures. Returns null
   * when none exists. The stateId is validated
   * upstream (`isValidStateId`) before this method is called; if a
   * caller passes an invalid value, the Mongo query simply finds
   * nothing — same shape as `findFixturePlanByRole` for an empty role. */
  async findFixturePlanByStateId(variantId: string, stateId: string): Promise<TestCaseRow | null> {
    const trimmed = stateId.trim()
    if (!trimmed) return null
    return TestCase.findOne({ variantId, type: 'fixture', stateId: trimmed }).lean<TestCaseRow>()
  }

  /** The row that provides `stateId` on this variant, a prerequisite test
   * or a data setup step alike, or null. What a Requires resolves to: the
   * unique `(variantId, stateId)` index means there is at most one. */
  async findProviderByStateId(variantId: string, stateId: string): Promise<TestCaseRow | null> {
    const trimmed = stateId.trim()
    if (!trimmed) return null
    return TestCase.findOne({ variantId, stateId: trimmed }).lean<TestCaseRow>()
  }

  /** Every test or setup step on this variant that provides a label, with
   * the labels its own links point to (`requires`). What the planner's
   * plan check and its prompt read, so a new plan is checked against, and
   * told about, the chains already saved.
   *
   * `requires` is worked out from `dependencies`, because a saved row keeps
   * its links as ids, not labels. A link to a row with no label (a sign-in
   * step) is not a Requires, so it is left out. */
  async findProvidersForVariant(variantId: string): Promise<ProviderRow[]> {
    const providers = await TestCase.find({ variantId, stateId: { $exists: true, $type: 'string' } })
      .sort({ createdAt: 1 })
      .select('_id name type stateId role loginId dependencies deletedPrerequisites file plannedDataFields cleanupSteps noCleanupReason')
      .lean<Array<Pick<TestCaseRow, '_id' | 'name' | 'type' | 'stateId' | 'role' | 'loginId' | 'dependencies' | 'deletedPrerequisites' | 'file' | 'plannedDataFields' | 'cleanupSteps' | 'noCleanupReason'>>>()
    // Links point at rows of the same variant, so this map covers every
    // link one provider can have to another.
    const labelById = new Map(providers.map(p => [p._id, p.stateId!]))
    return providers.map(p => ({
      _id: p._id,
      name: p.name,
      type: p.type ?? 'test',
      stateId: p.stateId!,
      file: p.file,
      ...(p.role ? { role: p.role } : {}),
      ...(p.loginId ? { loginId: p.loginId } : {}),
      dependencies: p.dependencies ?? [],
      requires: linkLabels(p.dependencies, labelById),
      unlinkedRequires: [...new Set((p.deletedPrerequisites ?? []).map(d => d.stateId))],
      fields: fieldDescriptorsOf(p.plannedDataFields),
      ...(p.cleanupSteps?.length ? { cleanupSteps: p.cleanupSteps } : {}),
      ...(p.noCleanupReason ? { noCleanupReason: p.noCleanupReason } : {}),
    }))
  }

  /** Every provider on this variant (`findProvidersForVariant`) and every
   * other row that links to one: the rows a run's chains are made of. The
   * one read the run groups and the after-run skip records both use. A
   * dependent carries the own copies it asks for (ADR 0041). */
  async findProvidersWithDependents(variantId: string): Promise<{
    providers: ProviderRow[]
    dependents: DependentRow[]
  }> {
    const providers = await this.findProvidersForVariant(variantId)
    if (providers.length === 0) return { providers, dependents: [] }
    const providerIds = new Set(providers.map(p => p._id))
    const dependents = (await this.findDependentsOf(variantId, [...providerIds])).filter(r => !providerIds.has(r._id))
    return { providers, dependents }
  }

  /** Every row on this variant that links to one of `providerIds`, with
   * its file, links and login. Read with `findProvidersForVariant` to put
   * each test in its run group, so tests that need a state run after the
   * test that makes it, signed in as they need. */
  async findDependentsOf(variantId: string, providerIds: string[]): Promise<DependentRow[]> {
    if (providerIds.length === 0) return []
    return TestCase.find({ variantId, dependencies: { $in: providerIds } })
      .select('_id name type stateId role loginId dependencies file ownCopies')
      .lean<DependentRow[]>()
  }

  /** The tests on this variant saved with the seed's own file. No save
   * allows it any more; a run on a variant that has one stops, naming it,
   * before it writes anything. */
  async findWithReservedSpecFile(variantId: string): Promise<Array<Pick<TestCaseRow, '_id' | 'name'>>> {
    const pattern = SEED_SPEC_FILE.replace(/\./g, '\\.')
    const rows = await TestCase.find({ variantId, file: { $regex: pattern, $options: 'i' } })
      .select('_id name file')
      .lean<Array<Pick<TestCaseRow, '_id' | 'name' | 'file'>>>()
    return rows.filter(r => isReservedSpecFile(r.file))
  }

  /** The variant's tests saved with a file they may no longer have
   * (`isUnsafeSpecFile`): outside the run folder, or where test code may
   * write. Saves refuse such a file now; these are rows from before, or
   * restored by an Undo. The run checks for them before it writes any
   * spec, so such a test stops the run rather than being written. */
  async findWithUnsafeSpecFile(variantId: string): Promise<Array<Pick<TestCaseRow, '_id' | 'name'>>> {
    // Only the file is read, and the one rule is applied in code, so the
    // database and the save check can't disagree about a spelling.
    const rows = await TestCase.find({ variantId, file: { $nin: [null, ''] } })
      .select('_id name file')
      .lean<Array<Pick<TestCaseRow, '_id' | 'name' | 'file'>>>()
    return rows.filter(r => isUnsafeSpecFile(r.file))
  }

  /** Add a Provides label to a saved test that has none. Used when the
   * planner sends a saved test again by its exact name with a label: the
   * save step keeps the saved test as it is, apart from this. A row that
   * already has a label keeps it, so this can't move a label off a test
   * other tests link to. Returns whether the label was added.
   *
   * The test keeps any cleanup it planned: once tests require the label,
   * the run removes its data after the pass's tests are done rather than
   * right after it (`testPlansCleanup`). */
  async addStateIdIfAbsent(id: string, stateId: string): Promise<boolean> {
    const res = await TestCase.updateOne(
      { _id: id, stateId: { $exists: false } },
      { $set: { stateId: stateId.trim() } },
    )
    return res.modifiedCount > 0
  }

  /** Add links to a saved test, keeping the ones it has. Used when the
   * planner sends a saved test with no Requires again by its exact name
   * with some: like a label it lacks, the saved test gains them. */
  async addDependencies(id: string, dependencyIds: readonly string[]): Promise<void> {
    if (dependencyIds.length === 0) return
    await TestCase.updateOne({ _id: id }, { $addToSet: { dependencies: { $each: [...dependencyIds] } } })
  }

  /** Write a saved test's own copies over the ones it has (ADR 0041). Used
   * when the planner sends a saved test again by its exact name with own
   * copies: the repeat is dropped, but the copies it asks for are kept. */
  async setOwnCopies(id: string, ownCopies: readonly IOwnCopy[]): Promise<void> {
    if (ownCopies.length === 0) return
    await TestCase.updateOne({ _id: id }, { $set: { ownCopies: [...ownCopies], updatedAt: new Date() } })
  }

  /** Upsert a state-fixture plan by (variantId, type='fixture',
   * stateId). Creates the row when no state-fixture plan exists for
   * the stateId; updates the existing row's captured walk in place
   * otherwise. Same regeneration-trigger discipline as
   * `upsertFixturePlanByRole`: resets status to 'planned' when the
   * captured mcpSteps differ materially, so the generator picks the
   * fixture up on the next run. Idempotent on identical input. */
  async upsertFixturePlanByStateId(
    input: CreateTestCaseInput & { stateId: string; variantId: string },
  ): Promise<TestCaseRow> {
    refuseBadSpecFile(input.file)
    // Trim stateId once at the start (defense in depth — the schema
    // validator would reject whitespace-padded values, but a stray
    // ' order:paid ' from upstream serialization would otherwise
    // miss the existing-row lookup and fall through to a create
    // that then fails schema validation). Match the trimming
    // discipline of `findFixturePlanByStateId`.
    const trimmedStateId = input.stateId.trim()
    const normalized = { ...input, stateId: trimmedStateId }
    const existing = await this.findFixturePlanByStateId(normalized.variantId, trimmedStateId)
    if (!existing) {
      return this.create({ ...normalized, type: 'fixture' })
    }
    const stepsChanged = materialStepsChanged(existing.mcpSteps, input.mcpSteps)
    const nextStatus = normalized.status
      ? normalized.status
      : stepsChanged ? 'planned' : existing.status
    // Linked the same way as a new row, so a re-plan under the login's
    // current name keeps the login's key as the role.
    const linked = normalized.role !== undefined
      ? await this.linkToLogin(normalized.variantId, normalized.role)
      : { role: existing.role, loginId: existing.loginId }
    const $set: Record<string, unknown> = {
      name: normalized.name,
      mcpSteps: normalized.mcpSteps ?? existing.mcpSteps,
      intent: normalized.intent ?? existing.intent,
      categories: normalized.categories ?? existing.categories,
      priority: normalized.priority ?? existing.priority,
      file: normalized.file ?? existing.file,
      status: nextStatus,
      // State-fixture-specific fields:
      role: linked.role,
      rerunPolicy: normalized.rerunPolicy ?? existing.rerunPolicy,
      // Dependencies are populated by the planner's three-pass
      // resolution (state-fixture-to-state-fixture chains via
      // stateRequires in the plan output) — pass through to allow
      // updates as the plan evolves.
      dependencies: normalized.dependencies ?? existing.dependencies ?? [],
      updatedAt: new Date(),
    }
    if (normalized.testScriptId !== undefined) {
      $set.testScriptId = normalized.testScriptId
      $set.writtenAt = new Date()
    }
    // Set or cleared explicitly, as in `upsertByName`.
    if (linked.loginId) $set.loginId = linked.loginId
    await TestCase.updateOne(
      { _id: existing._id },
      linked.loginId ? { $set } : { $set, $unset: { loginId: 1 } },
    )
    const refreshed = await this.findById(existing._id)
    return refreshed!
  }

  /** Mark a test case as consumed-precondition —
   * called by the healer's fast-path classifier when both signals
   * fire on a failure AND the test is not intent='negative'.
   * Idempotent — repeated calls update the diagnosis and stamp a
   * fresh `wasConsumedFlaggedAt` so the planner sees the latest
   * occurrence. Resolves false when no test case has that id (it was
   * deleted, say), so the caller doesn't report a marker that wasn't
   * saved. */
  async markWasConsumed(testCaseId: string, diagnosis: string): Promise<boolean> {
    const result = await TestCase.updateOne(
      { _id: testCaseId },
      {
        $set: {
          wasConsumed: true,
          wasConsumedDiagnosis: diagnosis,
          wasConsumedFlaggedAt: new Date(),
          updatedAt: new Date(),
        },
      },
    )
    return result.matchedCount > 0
  }

  /** Clear the consumed-precondition markers on a test case —
   * called by the planner after re-planning
   * the test with a state fixture or per-run-unique data. The
   * remediation is in flight; a stale flag would pin the test to
   * perpetual "wasConsumed" status. Idempotent. */
  async clearWasConsumed(testCaseId: string): Promise<void> {
    await TestCase.updateOne(
      { _id: testCaseId },
      {
        $unset: {
          wasConsumed: 1,
          wasConsumedDiagnosis: 1,
          wasConsumedFlaggedAt: 1,
        },
        $set: { updatedAt: new Date() },
      },
    )
  }

  /**
   * Upsert a test case by planId + name. Used by the MCP shredder which
   * re-runs the planner against existing plans and updates fields in
   * place when a test case with the same name already exists.
   */
  async upsertByName(input: CreateTestCaseInput): Promise<TestCaseRow> {
    refuseBadSpecFile(input.file)
    const existing = await this.findByName(input.planId, input.name)
    if (existing) {
      // A re-plan that names a role re-links it the same way `create` does.
      // One that leaves the role out keeps the row's role and login.
      const linked = input.role !== undefined
        ? await this.linkToLogin(input.variantId, input.role)
        : { role: existing.role, loginId: existing.loginId }
      const $set: Record<string, unknown> = {
        mcpSteps: input.mcpSteps ?? existing.mcpSteps,
        // Refresh the semantic data plan on re-plan;
        // preserve the prior one if this plan omits it (mirrors mcpSteps).
        plannedDataFields: input.plannedDataFields ?? existing.plannedDataFields,
        suite: input.suite,
        // Trim the display role on re-plan too (case-preserved),
        // matching `create`. Keeps the whitespace-insensitive uniqueness
        // invariant regardless of which producer writes the row.
        role: linked.role,
        type: input.type ?? existing.type ?? 'test',
        dependencies: input.dependencies ?? existing.dependencies ?? [],
        file: input.file,
        seedFile: input.seedFile,
        intent: input.intent ?? existing.intent,
        categories: input.categories ?? existing.categories,
        priority: input.priority ?? existing.priority,
        // Preserve existing attribution; allow upgrade
        // when the planner now knows the source (e.g. a re-plan
        // that previously didn't have retrieval context). Once
        // stamped, never silently wipe — that would lose history.
        candidateTestId: input.candidateTestId ?? existing.candidateTestId,
        updatedAt: new Date(),
      }
      // Set once, never cleared: a re-plan from an ordinary pick, or one that
      // no longer links the test to its source, still keeps the test's
      // checks, since the test itself records the rule.
      if (input.keepsAllChecks || existing.keepsAllChecks) $set.keepsAllChecks = true
      // A re-plan that chose a picked Set writes it; one that didn't keeps
      // the saved choice, as with the candidate link above. An empty one
      // clears it: a test planned for one answer of a form reads its own
      // Set, so a picked Set saved by an earlier plan must not stay.
      if (input.chosenDataSetId !== '') {
        $set.chosenDataSetId = input.chosenDataSetId ?? existing.chosenDataSetId
      }
      // A Provides label is written when given, as `create` writes it, so a
      // re-plan that turns a saved test into a prerequisite test keeps the
      // label. One left out keeps the row's label: links from other tests
      // point at it, and a plan that simply doesn't mention it is no reason
      // to cut them loose.
      if (input.stateId) $set.stateId = input.stateId.trim()
      // Set or cleared explicitly: a role that now matches no login must not
      // keep the previous login's id.
      const $unset: Record<string, 1> = {}
      // Own copies are replaced when sent, an empty list clearing them, so
      // a re-plan that stops asking for a copy shares the chain again.
      if (input.ownCopies !== undefined) {
        if (input.ownCopies.length > 0) $set.ownCopies = input.ownCopies
        else $unset.ownCopies = 1
      }
      // Cleanup the same way: sent and empty clears it.
      if (input.cleanupSteps !== undefined) {
        if (input.cleanupSteps.length > 0) $set.cleanupSteps = input.cleanupSteps
        else $unset.cleanupSteps = 1
      }
      if (input.noCleanupReason !== undefined) {
        if (input.noCleanupReason) $set.noCleanupReason = input.noCleanupReason
        else $unset.noCleanupReason = 1
      }
      // So is the code of its checks: none of them may be the team's now.
      if (input.sourceChecks !== undefined) {
        if (input.sourceChecks.length > 0) $set.sourceChecks = input.sourceChecks
        else $unset.sourceChecks = 1
      }
      if (linked.loginId) $set.loginId = linked.loginId
      else $unset.loginId = 1
      if (input.chosenDataSetId === '') $unset.chosenDataSetId = 1
      await TestCase.updateOne({ _id: existing._id }, Object.keys($unset).length > 0 ? { $set, $unset } : { $set })
      const refreshed = await this.findById(existing._id)
      return refreshed!
    }
    return this.create(input)
  }

  /** A spec was written for this case.
   *
   * Also drops the block markers. Writing a spec is the answer to
   * whatever blocked the write, but this used to set `status: 'scripted'`
   * and leave `blockedReason`, `blockedAt` and `blockedKind` behind — so a
   * regenerated test carried a stale reason for a block it no longer had,
   * and anything reading the reason rather than the status still saw one. */
  async markWritten(id: string, testScriptId: string): Promise<void> {
    await TestCase.updateOne(
      { _id: id },
      {
        $set: {
          status: 'scripted',
          testScriptId,
          writtenAt: new Date(),
          updatedAt: new Date(),
        },
        $unset: { blockedReason: '', blockedAt: '', blockedKind: '' },
      }
    )
  }

  /**
   * Add fields to a test's plan: values found while its script was written
   * or healed that the plan didn't name, now read from Test Data. Appends
   * each field whose key the test doesn't have yet and never replaces one,
   * so the planner's own field always wins over a found one. Each field is
   * added by its own update, guarded on its key, so two writers can't add
   * one key twice, and a key another writer added first skips only that
   * field, not the rest. A re-plan replaces the whole list, as it does for
   * every field. Returns the keys it added.
   *
   * The test's file in the repository holds its planned fields, so a write
   * that added one rewrites the file too, as any other edit does.
   */
  async addPlannedDataFields(id: string, fields: readonly IPlannedDataField[]): Promise<string[]> {
    const added: string[] = []
    const seen = new Set<string>()
    for (const f of fields) {
      if (seen.has(f.key) || !isValidDataFieldKey(f.key)) continue
      seen.add(f.key)
      const result = await TestCase.updateOne(
        { _id: id, 'plannedDataFields.key': { $ne: f.key } },
        { $push: { plannedDataFields: f }, $set: { updatedAt: new Date() } },
      )
      if (result.modifiedCount > 0) added.push(f.key)
    }
    if (added.length > 0) await this.syncCanonicalById(id, 'data fields found')
    return added
  }

  /**
   * Take fields off a test's plan, each by its key and source, so a field
   * planned again since under the same key for another use stays. The test's
   * file in the repository is rewritten, as when one is added. Returns the
   * keys it took off.
   */
  async removePlannedDataFields(id: string, fields: ReadonlyArray<Pick<IPlannedDataField, 'key' | 'source'>>): Promise<string[]> {
    const removed: string[] = []
    for (const { key, source } of fields) {
      const result = await TestCase.updateOne(
        { _id: id, plannedDataFields: { $elemMatch: { key, source } } },
        { $pull: { plannedDataFields: { key, source } }, $set: { updatedAt: new Date() } },
      )
      if (result.modifiedCount > 0) removed.push(key)
    }
    if (removed.length > 0) await this.syncCanonicalById(id, 'data fields removed')
    return removed
  }

  /** A person saves an edit to a test from the test editor.
   *
   * Changing the steps of a test that has a script asks for a new script:
   * the old one checks the old steps. So a material step change sets the
   * status to 'planned', which is what the test writer and resume pick up.
   * When the save sends script text (`scriptSent`), the person edited the
   * script by hand and that edit wins: a test waiting for a rewrite goes
   * back to 'scripted', so a later run does not replace their script.
   *
   * This is a person's explicit request, unlike the planner's own step
   * drift, which `upsertFixturePlanByRole` deliberately ignores for a
   * scripted fixture. Runs Mongoose validators on the patched fields, so a
   * malformed `mcpSteps` is refused rather than saved. Returns whether the
   * script will be rewritten, or null when the test does not exist.
   *
   * Also saves the fields a person sets on a test's details. An edited role
   * is linked to the matching saved login of the test's own variant the
   * same way a new test is, so a later rename of the login cuts nothing
   * loose; a role matching no login, or cleared, drops the link. */
  async applyEdit(
    id: string,
    workspaceId: string,
    patch: {
      name?: string
      description?: string
      mcpSteps?: IMcpStep[]
      categories?: string[]
      priority?: TestCaseRow['priority']
      intent?: TestCaseRow['intent']
      role?: string | null
      type?: 'test' | 'fixture'
      dependencies?: string[]
    },
    opts: { scriptSent: boolean },
  ): Promise<{ rewriteScript: boolean } | null> {
    const existing = await TestCase.findOne({ _id: id, workspaceId }).lean<TestCaseRow>()
    if (!existing) return null
    // A test's prerequisites must be tests of its own variant. A run
    // follows them by id to copy in and run their scripts, so one from
    // another variant, or another workspace, would run that test's script
    // here. Refused before anything is written; one missing and one from
    // elsewhere get the same answer.
    if (patch.dependencies !== undefined && patch.dependencies.length > 0) {
      const own = await TestCase.find({
        _id: { $in: [...patch.dependencies] },
        workspaceId,
        variantId: existing.variantId,
      }).select('_id').lean<{ _id: string }[]>()
      const ownIds = new Set(own.map(tc => tc._id))
      if (patch.dependencies.some(dep => !ownIds.has(dep))) throw new PrerequisiteNotFoundError()
    }
    // A comparison against a number no earlier step saves can never run,
    // so it is refused before anything is written. Named `ValidationError`
    // so the route answers 400, as it does for Mongoose's own refusals.
    if (patch.mcpSteps !== undefined) {
      const problems = findSavedNumberProblems(patch.mcpSteps)
      if (problems.length > 0) {
        const err = new Error(problems.join(' '))
        err.name = 'ValidationError'
        throw err
      }
    }
    const $set: Record<string, unknown> = { updatedAt: new Date() }
    if (patch.name !== undefined) $set.name = patch.name
    if (patch.description !== undefined) $set.description = patch.description
    // A check typed in the run's request keeps its mark only while unchanged.
    if (patch.mcpSteps !== undefined) $set.mcpSteps = withRequestedMarksKept(existing.mcpSteps ?? [], patch.mcpSteps)
    if (patch.categories !== undefined) $set.categories = patch.categories
    if (patch.priority !== undefined) $set.priority = patch.priority
    if (patch.intent !== undefined) $set.intent = patch.intent
    if (patch.type !== undefined) $set.type = patch.type
    if (patch.dependencies !== undefined) $set.dependencies = patch.dependencies
    const $unset: Record<string, 1> = {}
    if (patch.role !== undefined) {
      const linked = await this.linkToLogin(existing.variantId, patch.role ?? undefined)
      $set.role = linked.role ?? null
      if (linked.loginId) $set.loginId = linked.loginId
      else $unset.loginId = 1
    }
    // A written test, or one blocked after a failed write, that has a
    // script. Not a test blocked at sign-in: that block is about the
    // credentials, and a new script would hit the same wall. Nor one
    // blocked because a test it needs was deleted: only a test that sets
    // the same thing up lifts that. Not a fixture: the writer never
    // rewrites a working fixture script (see `casesBlockedByExistingScript`),
    // so a reset would leave it waiting.
    const writtenOrRetryable = existing.status === 'scripted'
      || (existing.status === 'blocked'
        && existing.blockedKind !== 'sign-in'
        && existing.blockedKind !== 'prerequisite'
        && Boolean(existing.testScriptId))
    const rewriteScript = patch.mcpSteps !== undefined
      && !opts.scriptSent
      && existing.type !== 'fixture'
      && writtenOrRetryable
      && materialStepsChanged(existing.mcpSteps, patch.mcpSteps)
    if (rewriteScript) $set.status = 'planned'
    // A hand edit of the script after a step change cancels the pending
    // rewrite. Only when a script exists: without one there is nothing
    // for the edit to have saved, and the route refuses it anyway.
    if (opts.scriptSent && existing.status === 'planned' && existing.testScriptId) $set.status = 'scripted'
    if (Object.keys($set).length > 1 || Object.keys($unset).length > 0) {
      const update = Object.keys($unset).length > 0 ? { $set, $unset } : { $set }
      // The editor's fields are checked against the schema, so malformed
      // steps are refused. The details fields are saved as the route always
      // saved them: categories are typed freely on screen, beyond the
      // schema's list of inferred ones, and checking them would refuse a
      // save that works today.
      const editorFields = patch.name !== undefined || patch.description !== undefined || patch.mcpSteps !== undefined
      await TestCase.updateOne({ _id: id, workspaceId }, update, { runValidators: editorFields })
    }
    return { rewriteScript }
  }

  /** Block a test with a plain reason. Never a `'prerequisite'` block
   * (ADR 0041): that one is written and worded only by
   * `syncDeletedPrerequisiteBlocks`, from the notes. Nor does it replace
   * one: a test has one reason, and a test a deleted prerequisite test cut
   * off keeps saying so, whatever later check stops it too. */
  async markBlocked(id: string, reason: string, kind: Exclude<BlockedKind, 'prerequisite'>): Promise<void> {
    await TestCase.updateOne(
      // Skips only a test blocked for a deleted prerequisite now; a kind
      // left on one that isn't blocked any more doesn't hold it.
      { _id: id, $nor: [{ status: 'blocked', blockedKind: 'prerequisite' }] },
      {
        $set: {
          status: 'blocked',
          blockedReason: reason,
          blockedAt: new Date(),
          blockedKind: kind,
          updatedAt: new Date(),
        },
      }
    )
  }

  /** Clear a block once its cause is gone. Returns the test to
   * `scripted` if it already has a spec, else `planned`, and drops the
   * block markers so the red banner and the retry affordance disappear.
   *
   * Unconditional by design — the caller decides whether the cause is
   * gone, because what counts as evidence differs per kind. Two do:
   * `POST /test-cases/:id/retry` re-runs the sign-in preflight without
   * running the test, and `SharedRepos.plan.clearBlockAfterPass` clears
   * any block once a run has observed the test passing.
   * Nothing else should call this without an equivalent. */
  async clearBlock(id: string): Promise<void> {
    const tc = await TestCase.findById(id, { testScriptId: 1 }).lean<{ testScriptId?: string } | null>()
    const status: TestCaseStatus = tc?.testScriptId ? 'scripted' : 'planned'
    await TestCase.updateOne(
      { _id: id },
      {
        $set: { status, updatedAt: new Date() },
        $unset: { blockedReason: '', blockedAt: '', blockedKind: '' },
      }
    )
  }


  async updateStatus(id: string, status: TestCaseStatus): Promise<void> {
    await TestCase.updateOne(
      { _id: id },
      { $set: { status, updatedAt: new Date() } }
    )
  }

  async bulkUpdateStatus(updates: Array<{ id: string; status: TestCaseStatus }>): Promise<void> {
    if (updates.length === 0) return
    const ops = updates.map(u => ({
      updateOne: {
        filter: { _id: u.id },
        update: { $set: { status: u.status, updatedAt: new Date() } },
      },
    }))
    await TestCase.bulkWrite(ops)
  }

  async incrementGenerationAttempt(id: string, runId: string): Promise<void> {
    await TestCase.updateOne(
      { _id: id },
      {
        $inc: { generationAttempts: 1 },
        $set: {
          lastGenerationAttemptAt: new Date(),
          lastGenerationRunId: runId,
          updatedAt: new Date(),
        },
      }
    )
  }

  /**
   * Apply per-assertion `generationContext` patches to a TestCase's
   * `mcpSteps[].expect[]`. Each patch names a
   * `(stepIndex, assertionIndex)` coordinate and the
   * `generationContext` to set there.
   *
   * Uses positional-by-index `$set` paths
   * (`mcpSteps.${stepIndex}.expect.${assertionIndex}.generationContext`)
   * so a single `updateOne` lands every patch atomically. No-op when
   * `patches` is empty.
   *
   * Idempotent — a re-emission that derives identical patches lands
   * the same metadata on the same coordinates without duplication.
   * Coordinates outside the live array are tolerated by Mongo (the
   * `$set` creates intermediate paths); callers should only emit
   * patches for indices that exist in the source TestCase's mcpSteps,
   * which the deriver guarantees.
   */
  async setAssertionGenerationContexts(
    testCaseId: string,
    patches: Array<{
      stepIndex: number
      assertionIndex: number
      generationContext: TypedAssertionGenerationContext
    }>,
  ): Promise<void> {
    if (patches.length === 0) return
    const $set: Record<string, unknown> = { updatedAt: new Date() }
    for (const p of patches) {
      $set[`mcpSteps.${p.stepIndex}.expect.${p.assertionIndex}.generationContext`] = p.generationContext
    }
    await TestCase.updateOne({ _id: testCaseId }, { $set })
  }

  async updateCategories(id: string, categories: TestCategoryName[]): Promise<void> {
    await TestCase.updateOne(
      { _id: id },
      { $set: { categories, updatedAt: new Date() } }
    )
  }

  /** Every test on this variant that needs one of `ids` to run first,
   * directly or through another test; `ids` themselves are left out, and
   * tests that link straight to one come first. What the delete dialog
   * names (ADR 0041). Only a test with a label is needed this way, so the
   * variant's chains (a provider and the rows linking to providers) hold
   * every such test; the walk runs on them in memory (`rowsNeeding`). */
  async findTestsNeeding(variantId: string, ids: readonly string[]): Promise<TestNeeding[]> {
    const { providers, dependents } = await this.findProvidersWithDependents(variantId)
    return rowsNeeding(ids, [...providers, ...dependents]).map(row => ({ _id: row._id, name: row.name }))
  }

  /** The deleted-prerequisite notes open in each of `ids`' chains (ADR
   * 0041), for the tests a deleted prerequisite test cuts off, whatever
   * their block says; a test with none is left out of the map. The one
   * lookup behind the generator's and the run's check
   * (`findDeletedPrerequisiteBlocks`), the Tests page's flag and the sync.
   * A variant with no notes is answered without reading any chain, and
   * `known` rows the caller already holds aren't read again. */
  async findDeletedPrerequisitesFor(
    variantId: string,
    ids: readonly string[],
    known: readonly TestCaseRow[] = [],
  ): Promise<Map<string, IDeletedPrerequisite[]>> {
    return (await this.readDeletedPrerequisites(variantId, ids, known)).notesById
  }

  /** `findDeletedPrerequisitesFor`, with the chain rows read for it. */
  private async readDeletedPrerequisites(
    variantId: string,
    ids: readonly string[],
    known: readonly TestCaseRow[] = [],
  ): Promise<{ rows: Map<string, TestCaseRow>; notesById: Map<string, IDeletedPrerequisite[]> }> {
    const empty = { rows: new Map<string, TestCaseRow>(), notesById: new Map<string, IDeletedPrerequisite[]>() }
    if (ids.length === 0) return empty
    if (!(await TestCase.exists({ variantId, 'deletedPrerequisites.0': { $exists: true } }))) {
      // Nothing to cut a test off; the rows are still read for a caller
      // that unblocks.
      const rows = await this.findByIds([...ids])
      return { rows: new Map(rows.map(r => [String(r._id), r])), notesById: empty.notesById }
    }
    const byId = new Map(known.map(r => [String(r._id), r]))
    const rows = await readChainRows([...ids], async next => {
      const missing = next.filter(id => !byId.has(id))
      return [...next.flatMap(id => byId.get(id) ?? []), ...(missing.length > 0 ? await this.findByIds(missing) : [])]
    })
    const notesById = new Map<string, IDeletedPrerequisite[]>()
    for (const id of ids) {
      const notes = deletedPrerequisitesIn(id, rows)
      if (notes.length > 0) notesById.set(id, notes)
    }
    return { rows, notesById }
  }

  /**
   * Block, re-word or unblock `ids` from the deleted-prerequisite notes
   * still open in their chains (ADR 0041), by the one rule
   * (`deletedPrerequisitesIn`): a test with any is blocked with the reason
   * naming every deleted test it still needs, and one blocked this way
   * with none left is unblocked. A test blocked for another reason keeps
   * that block, since a test has one reason; its notes still keep it out
   * of runs. Called after anything that writes notes or clears a block:
   * the delete, the planner's relink, "Try again" and a plan copy.
   * Returns the tests unblocked.
   */
  async syncDeletedPrerequisiteBlocks(variantId: string, ids: readonly string[]): Promise<string[]> {
    if (ids.length === 0) return []
    const { rows, notesById } = await this.readDeletedPrerequisites(variantId, ids)
    const unblocked: string[] = []
    // Written only on a change, so a test already blocked with the right
    // reason keeps its blocked-at time.
    for (const id of ids) {
      const row = rows.get(id)
      if (!row) continue
      const notes = notesById.get(id)
      const cutOffBlock = row.status === 'blocked' && row.blockedKind === 'prerequisite'
      if (notes) {
        const reason = prerequisiteDeletedReason(notes)
        if (cutOffBlock && row.blockedReason !== reason) {
          await TestCase.updateOne(
            { _id: id, status: 'blocked', blockedKind: 'prerequisite' },
            { $set: { blockedReason: reason, updatedAt: new Date() } },
          )
        } else if (row.status !== 'blocked') {
          await TestCase.updateOne(
            { _id: id, status: { $ne: 'blocked' } },
            { $set: { status: 'blocked', blockedReason: reason, blockedAt: new Date(), blockedKind: 'prerequisite', updatedAt: new Date() } },
          )
        }
      } else if (cutOffBlock) {
        await this.clearBlock(id)
        unblocked.push(id)
      } else if (row.blockedKind === 'prerequisite') {
        // A kind left on a test that is no longer blocked (a run that
        // reset it after a delete): cleared, so nothing reads it.
        await TestCase.updateOne(
          { _id: id, status: { $ne: 'blocked' } },
          { $unset: { blockedKind: '', blockedReason: '', blockedAt: '' } },
        )
      }
    }
    return unblocked
  }

  /**
   * Before `rows` are deleted, the tests that need them (ADR 0041). Each
   * test linking to a deleted row with a label drops its id and keeps a
   * note of the label and name, then every test needing one, directly or
   * through another test, is blocked from its notes
   * (`syncDeletedPrerequisiteBlocks`). Tests deleted with them are left
   * alone. Done before the delete, so a delete that stops part way leaves
   * notes for a test that still exists, which the relink resolves, rather
   * than links to nothing.
   */
  private async cutOffTestsNeeding(rows: ReadonlyArray<Pick<TestCaseRow, '_id' | 'name' | 'variantId' | 'stateId'>>): Promise<void> {
    const deleted = new Set(rows.map(r => String(r._id)))
    const providers = rows.filter(r => isValidStateId(r.stateId))
    for (const variantId of new Set(providers.map(p => p.variantId))) {
      const byId = new Map(providers.filter(p => p.variantId === variantId).map(p => [String(p._id), p]))
      // One read of the variant's chains serves the walk and the links.
      const chains = await this.findProvidersWithDependents(variantId)
      const needing = rowsNeeding([...byId.keys()], [...chains.providers, ...chains.dependents]).filter(row => !deleted.has(row._id))
      if (needing.length === 0) continue
      for (const test of needing) {
        const dead = (test.dependencies ?? []).filter(dep => byId.has(dep))
        if (dead.length === 0) continue
        const notes: IDeletedPrerequisite[] = dead.map(dep => ({ stateId: byId.get(dep)!.stateId!, name: byId.get(dep)!.name }))
        await TestCase.updateOne(
          { _id: test._id },
          {
            $pull: { dependencies: { $in: dead } },
            $push: { deletedPrerequisites: { $each: notes } },
            $set: { updatedAt: new Date() },
          },
        )
      }
      await this.syncDeletedPrerequisiteBlocks(variantId, needing.map(row => row._id))
    }
  }

  /**
   * Turn deleted-prerequisite notes back into links (ADR 0041), for the
   * planner's save step. A note whose label a test on this variant now
   * provides becomes a link to it, unless that test's own chain reaches
   * the noted test: the link would close a loop, so the note is kept. The
   * plan check refuses such a plan first (`unlinkedRequires`); this is the
   * second layer. Each relink is saved before the next note is checked,
   * so two relinks can't close a loop between them. Then every test the
   * notes left cut off is blocked or re-worded, a newly saved test that
   * needs one included, and every test they no longer cut off is
   * unblocked (`syncDeletedPrerequisiteBlocks`). Returns the tests
   * relinked and the tests unblocked.
   */
  async relinkDeletedPrerequisites(variantId: string): Promise<{ relinked: string[]; unblocked: string[] }> {
    const noted = await TestCase.find({ variantId, 'deletedPrerequisites.0': { $exists: true } })
      .select('_id deletedPrerequisites')
      .lean<Array<Pick<TestCaseRow, '_id' | 'deletedPrerequisites'>>>()
    const relinked: string[] = []
    if (noted.length > 0) {
      const labels = [...new Set(noted.flatMap(t => (t.deletedPrerequisites ?? []).map(d => d.stateId)))]
      const providers = await TestCase.find({ variantId, stateId: { $in: labels } })
        .select('_id stateId')
        .lean<Array<Pick<TestCaseRow, '_id' | 'stateId'>>>()
      const providerByLabel = new Map(providers.map(p => [p.stateId!, String(p._id)]))
      for (const test of noted) {
        const testId = String(test._id)
        const kept: IDeletedPrerequisite[] = []
        const links: string[] = []
        for (const note of test.deletedPrerequisites ?? []) {
          const providerId = providerByLabel.get(note.stateId)
          const closesLoop = providerId !== undefined
            && (providerId === testId || (await readChainRows([providerId], next => this.findByIds(next))).has(testId))
          if (providerId === undefined || closesLoop) kept.push(note)
          else links.push(providerId)
        }
        if (links.length === 0) continue
        await TestCase.updateOne(
          { _id: test._id },
          {
            $addToSet: { dependencies: { $each: links } },
            ...(kept.length > 0
              ? { $set: { deletedPrerequisites: kept, updatedAt: new Date() } }
              : { $unset: { deletedPrerequisites: '' }, $set: { updatedAt: new Date() } }),
          },
        )
        relinked.push(testId)
      }
    }
    // Every test the notes left can cut off, those it no longer does, and
    // the tests this plan saved that need one: the tests with a note, the
    // tests that need them through their chains (`rowsNeeding`), and the
    // tests already blocked this way.
    const stillNoted = await TestCase.find({ variantId, 'deletedPrerequisites.0': { $exists: true } })
      .select('_id')
      .lean<Array<Pick<TestCaseRow, '_id'>>>()
    const notedIds = stillNoted.map(row => String(row._id))
    const chains = notedIds.length > 0 ? await this.findProvidersWithDependents(variantId) : { providers: [], dependents: [] }
    const blocked = await TestCase.find({ variantId, status: 'blocked', blockedKind: 'prerequisite' })
      .select('_id')
      .lean<Array<Pick<TestCaseRow, '_id'>>>()
    const affected = new Set([
      ...notedIds,
      ...rowsNeeding(notedIds, [...chains.providers, ...chains.dependents]).map(row => row._id),
      ...blocked.map(row => String(row._id)),
    ])
    const unblocked = await this.syncDeletedPrerequisiteBlocks(variantId, [...affected])
    return { relinked, unblocked }
  }

  /** Drop a test's deleted-prerequisite notes for labels it no longer
   * requires, when the planner saves it again with new Requires (ADR
   * 0041): a note it doesn't need would block it for good. */
  async keepDeletedPrerequisites(id: string, labels: readonly string[]): Promise<void> {
    await TestCase.updateOne(
      { _id: id },
      { $pull: { deletedPrerequisites: { stateId: { $nin: [...labels] } } } },
    )
  }

  async deleteById(id: string): Promise<void> {
    // Capture the row first so we can pass it to the git-cleanup
    // helper (needs name + file + variantId + applicationId).
    const row = await TestCase.findById(id).lean<DeletableRow | null>()
    // The tests that need it lose their link and say why (ADR 0041).
    if (row) await this.cutOffTestsNeeding([row])
    // The repository OWNS the script cascade, and it deletes the paired
    // script BEFORE the case. Script-first ordering means a mid-cascade failure
    // can only leave a script-less case (a benign "not generated yet" state the
    // next run regenerates) — never an orphaned script with a dead testCaseId
    // that a later run resurrects onto the worktree. That orphan was the bug.
    await testScriptRepo.deleteByTestCaseId(id)
    await TestCase.deleteOne({ _id: id })
    // Cascade: any TestSuite that referenced this case now has a stale
    // pointer. Suite-side state is owned by the suite repo.
    await suiteRepo.pullTestCaseIds([id])
    // Eager git sync: drop the canonical file from the
    // per-app repo's main so `git ls-tree main` matches Mongo within
    // ms of the API call.
    if (row) await removeCanonicalForCases([row], 'UI delete')
  }

  /**
   * Eager git sync for UI edits to a TestCase and/or its TestScript.
   * Mongo is the source of truth, but the per-app repo's
   * canonical layer must reflect every UI edit within ms — otherwise
   * the next run's worktree checks out a stale spec from main, the
   * idempotent materializer sees the file already exists and skips it,
   * and the runtime executes pre-edit content. Mirror image of
   * `deleteById`'s git cascade.
   *
   * Reads fresh state from Mongo so callers don't have to pass the
   * post-update document. Errors are logged but not rethrown — the
   * Mongo write has already succeeded, and re-throwing here would make
   * the API call appear to fail even though the source-of-truth update
   * landed. The next successful run's `finalizeSuccessfulRun` is the
   * backstop that recovers any drift.
   */
  async syncCanonicalById(
    id: string,
    reason: string,
    commit?: { author?: CommitAuthor; message?: string },
    /** The workspace a person's edit came from. When given, a test in any
     * other workspace is not synced: the commit would carry that person's
     * name and message into another workspace's app repository. */
    workspaceId?: string,
  ): Promise<void> {
    try {
      const tc = await TestCase.findById(id).lean<TestCaseRow | null>()
      if (!tc) return
      if (workspaceId !== undefined && tc.workspaceId !== workspaceId) return
      const app = await Application.findById(tc.applicationId)
        .select('_id name workspaceId')
        .lean<{ _id: string; name: string; workspaceId: string } | null>()
      if (!app) return
      const script = await testScriptRepo.findScriptCodeByTestCaseId(id)
      await upsertCanonicalOnMain({ app, testCase: tc, testScript: script, reason, commit })
    } catch (err) {
      console.error(
        `[caseRepository] upsertCanonicalOnMain failed for testCase ${id} (${reason}):`,
        err instanceof Error ? err.message : err,
      )
    }
  }

  /** Delete all test cases under a plan. Cascade hook for plan deletion. */
  async deleteByPlan(planId: string): Promise<number> {
    return this.deleteMatching({ planId }, 'plan delete')
  }

  /**
   * Delete these tests in one pass, with the same cascade as a plan
   * delete. Undoing a copy of tests uses it for the tests the copy added.
   *
   * `syncGit: false` leaves the app's git copy alone, for a caller that
   * saves the whole app to git once afterwards. Without it every delete
   * would be its own commit.
   */
  async deleteByIds(
    ids: readonly string[],
    workspaceId: string,
    opts: { syncGit?: boolean } = {},
  ): Promise<number> {
    if (ids.length === 0) return 0
    return this.deleteMatching({ _id: { $in: [...ids] }, workspaceId }, 'UI delete', opts.syncGit ?? true)
  }

  /** The shared delete cascade behind {@link deleteByPlan} and
   * {@link deleteByIds}. */
  private async deleteMatching(
    filter: Record<string, unknown>,
    reason: string,
    syncGit = true,
  ): Promise<number> {
    // Project to just the fields the cascade + git cleanup use; large
    // plans can carry hefty `steps` / `mcpSteps` / `description` bodies
    // and the delete path doesn't read any of them.
    const cases = await TestCase.find(filter)
      .select('_id name file variantId applicationId stateId')
      .lean<DeletableRow[]>()
    const ids = cases.map(c => c._id)
    // Tests in other plans that need one of these lose their link and say
    // why (ADR 0041).
    await this.cutOffTestsNeeding(cases)
    // Cascade the scripts BEFORE deleting the cases; the repository owns
    // the cascade, and script-first ordering means a failure can only strand a
    // script-less case, never an orphaned script (see deleteById).
    if (ids.length > 0) await testScriptRepo.deleteByTestCaseIds(ids)
    const res = await TestCase.deleteMany(filter)
    if (ids.length > 0) await suiteRepo.pullTestCaseIds(ids)
    if (syncGit && cases.length > 0) await removeCanonicalForCases(cases, reason)
    return res.deletedCount ?? 0
  }

  /**
   * Delete test cases matching `applicationId`, optionally narrowed to a
   * single `variantId` and/or scoped to a `workspaceId` for tenancy
   * defense. Used by the 'overwrite' run mode, legacy cleanup paths,
   * and the bulk-delete-all-for-app route handler.
   *
   * Cascades suite-membership cleanup + per-app repo canonical file
   * removal in the same pass — callers should never hit
   * `TestCase.deleteMany` directly, or the canonical YAML/spec files
   * stay orphaned on `main`.
   */
  async deleteByVariant(opts: {
    applicationId: string
    variantId?: string
    workspaceId?: string
  }): Promise<number> {
    const filter: Record<string, unknown> = { applicationId: opts.applicationId }
    if (opts.variantId) filter.variantId = opts.variantId
    if (opts.workspaceId) filter.workspaceId = opts.workspaceId

    // Same projection as deleteByPlan — only need the fields the
    // cascade + git cleanup actually read.
    const cases = await TestCase.find(filter)
      .select('_id name file variantId applicationId')
      .lean<DeletableRow[]>()
    const ids = cases.map(c => c._id)
    // Cascade the scripts BEFORE deleting the cases (script-first
    // ordering; see deleteById). deleteByVariant keys on the same filter, so it
    // clears the variant's scripts regardless of the captured ids.
    await testScriptRepo.deleteByVariant(opts)
    const res = await TestCase.deleteMany(filter)
    if (ids.length > 0) await suiteRepo.pullTestCaseIds(ids)
    if (cases.length > 0) {
      const reason = opts.variantId ? 'variant overwrite' : 'app overwrite'
      await removeCanonicalForCases(cases, reason)
    }
    return res.deletedCount ?? 0
  }

  /**
   * Clear tests' links to the given scripts, which have been deleted. A
   * test marked `scripted` goes back to `planned`, so a resumed run writes
   * it again; left `scripted`, Resume skips it because only a failing
   * script makes a scripted test incomplete. `blocked` is kept. Returns how
   * many tests changed.
   */
  private async clearScriptLinks(workspaceId: string, scriptIds: string[]): Promise<number> {
    if (scriptIds.length === 0) return 0
    const res = await TestCase.updateMany(
      { workspaceId, testScriptId: { $in: scriptIds } },
      [
        {
          $set: {
            status: { $cond: [{ $eq: ['$status', 'scripted'] }, 'planned', '$status'] },
            updatedAt: '$$NOW',
          },
        },
        { $unset: 'testScriptId' },
      ],
      { updatePipeline: true },
    )
    return res.modifiedCount ?? 0
  }

  /**
   * Delete one test's script and keep the test. The repository owns this,
   * not the route, because three things must move together: the script
   * goes, the test stops pointing at it, and git stops holding its spec.
   * Deleting only the script left the test pointing at nothing and the
   * spec on `main`, where the next run's checkout picked it up again.
   *
   * Script first, as in `deleteById`, so a failure part-way leaves a test
   * with no script, never a script with no test. A retry then finishes the
   * job: the link is cleared even when the script is already gone, which
   * also repairs a link left dangling by an older delete.
   *
   * Git sync is best effort, as for every edit: `syncCanonicalById` logs a
   * failure and the next run that reconciles `main` removes the spec.
   *
   * Returns `false` only when there is neither a script nor a test
   * pointing at it, so the route can answer "not found".
   */
  async deleteScriptById(workspaceId: string, scriptId: string): Promise<boolean> {
    const script = await testScriptRepo.findOneByIdInWorkspace(scriptId, workspaceId)
    if (script) await testScriptRepo.deleteOneByIdInWorkspace(scriptId, workspaceId)
    const linked = await TestCase.find({ workspaceId, testScriptId: scriptId })
      .select('_id')
      .lean<Array<{ _id: string }>>()
    const caseIds = new Set(linked.map(c => String(c._id)))
    if (script?.testCaseId) caseIds.add(String(script.testCaseId))
    if (!script && caseIds.size === 0) return false
    await this.clearScriptLinks(workspaceId, [scriptId])
    // Synced in this workspace only: a script saved before its edit route
    // checked `testCaseId` can name another workspace's test, whose app
    // repository this delete must not commit into.
    for (const id of caseIds) await this.syncCanonicalById(id, 'script delete', undefined, workspaceId)
    return true
  }

  /**
   * Delete every script for an app, or for one of its variants, and keep
   * the tests. The bulk form of `deleteScriptById`, with the same order
   * and the same best-effort git sync, done once for the app.
   *
   * The scripts are listed first and only those are deleted and unlinked.
   * Clearing every link in the scope instead would also unlink a script
   * the generator saves while this runs, leaving it in git but missing
   * from coverage. Links that point at a script that no longer exists are
   * cleared too, which is what lets a retry finish a failed delete.
   */
  async deleteScriptsByVariant(opts: {
    workspaceId: string
    applicationId: string
    variantId?: string
  }): Promise<number> {
    const scriptIds = await testScriptRepo.listIdsInScope(opts)
    const { deletedCount } = await testScriptRepo.deleteByIdsInWorkspace(scriptIds, opts.workspaceId)
    const filter: Record<string, unknown> = {
      workspaceId: opts.workspaceId,
      applicationId: opts.applicationId,
      testScriptId: { $exists: true },
    }
    if (opts.variantId) filter.variantId = opts.variantId
    const linked = await TestCase.find(filter)
      .select('testScriptId')
      .lean<Array<{ testScriptId: string }>>()
    const linkedIds = Array.from(new Set(linked.map(c => c.testScriptId)))
    const existing = new Set((await testScriptRepo.findByIds(linkedIds)).map(sc => String(sc._id)))
    const dangling = linkedIds.filter(id => !existing.has(id))
    const cleared = await this.clearScriptLinks(opts.workspaceId, Array.from(new Set([...scriptIds, ...dangling])))
    if (deletedCount > 0 || cleared > 0) {
      try {
        const app = await Application.findOne({ _id: opts.applicationId, workspaceId: opts.workspaceId })
          .select('_id name workspaceId')
          .lean<{ _id: string; name: string; workspaceId: string } | null>()
        if (app) await syncApplicationToMain(app, 'ui-edit: delete scripts (script delete)', 'ui-edit')
      } catch (err) {
        console.error(
          '[caseRepository] syncApplicationToMain failed for app %s (script delete):', opts.applicationId,
          err instanceof Error ? err.message : err,
        )
      }
    }
    return deletedCount
  }

  /**
   * Plan cases that are still awaiting a script.
   *
   * Three conditions, all load-bearing — the name carries the whole
   * predicate so a caller does not have to re-derive it:
   *   - status is `planned`
   *   - not already in `existingTestCaseIds` (the caller's current list)
   *   - generation attempts are still under `maxAttempts`
   *
   * Previously `getOrphaned`, whose caller logged these as "orphaned test
   * cases from previous runs". Neither half was true: nothing here refers
   * to a previous run, and on a freshly seeded variant every case matches.
   * The old name cost real investigation time, which is why this one is
   * literal.
   */
  async getPlannedCasesAwaitingScript(
    planId: string,
    existingTestCaseIds: Set<string>,
    maxAttempts: number = 3
  ): Promise<TestCaseRow[]> {
    const rows = await this.findByPlan(planId, { status: 'planned' })
    return rows.filter(tc =>
      (tc.generationAttempts || 0) < maxAttempts &&
      !existingTestCaseIds.has(tc._id)
    )
  }

  /**
   * Migrate legacy status values to the current enum. Handles deprecated
   * values left in old data:
   * - 'generating' → 'planned'
   * - 'skipped' → 'planned'
   * - 'executing' → 'scripted'
   * - 'written' → 'scripted' (pre-rename b5935af)
   *
   * Returns the number of rows migrated. Works per-plan so callers can
   * scope the sweep to a specific variant's plan.
   */
  async resetInProgress(planId: string): Promise<number> {
    // Legacy status values are outside the TestCaseStatus union, so we
    // bypass the type system for the filter side (the update side is
    // fine because it uses the current enum).
    const plannedReset = await TestCase.updateMany(
      { planId, status: { $in: ['generating', 'skipped'] } as unknown as { $in: TestCaseStatus[] } },
      { $set: { status: 'planned' as TestCaseStatus, updatedAt: new Date() } }
    )
    const scriptedReset = await TestCase.updateMany(
      { planId, status: { $in: ['executing', 'written'] } as unknown as { $in: TestCaseStatus[] } },
      { $set: { status: 'scripted' as TestCaseStatus, updatedAt: new Date() } }
    )
    return (plannedReset.modifiedCount ?? 0) + (scriptedReset.modifiedCount ?? 0)
  }
}

/** Translate the tri-state `embedding` input into the Mongoose field
 * set. Mirrors CandidateTest's `unpackEmbeddingForWrite`:
 *   - object    → vector + metadata, pendingEmbed false
 *   - null      → pendingEmbed true (attempted + failed)
 *   - undefined → {} (never attempted; backfill picks it up) */
function unpackTestCaseEmbedding(
  embedding: TestCaseEmbeddingResult | null | undefined,
): Record<string, unknown> {
  if (embedding === undefined) return {}
  if (embedding === null) return { pendingEmbed: true }
  return {
    vector: embedding.vector,
    embeddingModel: embedding.embeddingModel,
    embeddingDimensions: embedding.embeddingDimensions,
    embeddedAt: embedding.embeddedAt,
    pendingEmbed: false,
  }
}

export const testCaseRepo = new TestCaseRepository()

/** The minimum TestCase shape `removeCanonicalForCases` needs from
 * Mongo: identity for the path derivation + applicationId for the
 * Application lookup. */
type DeletableRow = Pick<TestCaseRow, '_id' | 'name' | 'file' | 'variantId' | 'applicationId' | 'stateId'>

/**
 * Remove canonical files for deleted TestCases from the per-app
 * git repo's main branch. Groups items by
 * applicationId so a multi-app delete (rare but possible) hits each
 * repo once. Idempotent — missing repo / missing files / empty
 * input all become no-ops via `removeCanonicalFromMain`.
 *
 * Errors are logged but not rethrown: the database delete has
 * already happened, so failing the API call would leave Mongo and
 * git inconsistent in the OPPOSITE direction (case is gone from DB
 * but the response was an error). Better to log and let the next
 * `materializeAppIntoWorktree` catch the orphan on disk.
 */
async function removeCanonicalForCases(
  cases: DeletableRow[],
  reason: string,
): Promise<void> {
  if (cases.length === 0) return

  // Group by applicationId — a single delete almost always touches
  // one app, but defensively support batches that span apps.
  const byApp = new Map<string, DeletableRow[]>()
  for (const tc of cases) {
    const arr = byApp.get(tc.applicationId) || []
    arr.push(tc)
    byApp.set(tc.applicationId, arr)
  }

  for (const [appId, items] of byApp.entries()) {
    try {
      const app = await Application.findById(appId)
        .select('_id name workspaceId')
        .lean<{ _id: string; name: string; workspaceId: string } | null>()
      if (!app) continue
      await removeCanonicalFromMain({ app, items, reason })
    } catch (err) {
      // See JSDoc above — log and continue rather than rethrow. The
      // run-start materialize sweep is a backstop.
      console.error(
        `[caseRepository] removeCanonicalFromMain failed for app ${appId} (${reason}):`,
        err instanceof Error ? err.message : err,
      )
    }
  }
}

/** Compare two mcpSteps arrays. Returns true when they differ in a way
 * that should trigger script regeneration (different step count,
 * different perform text, different expect clauses). Used by
 * upsertFixturePlanByRole — when the planner re-captures an auth walk and
 * the new walk differs, we want the fixture's TestScript regenerated.
 * Returns false when the captures are identical or trivially close
 * (same operations + assertions).
 *
 * `expect` entries are typed assertion objects — compared
 * structurally via canonical JSON. `schemaVersion` is deliberately NOT
 * compared: a version bump alone (without a content change) shouldn't
 * force regeneration. */
export function materialStepsChanged(a: IMcpStep[] | undefined, b: IMcpStep[] | undefined): boolean {
  const left = a ?? []
  const right = b ?? []
  if (left.length !== right.length) return true
  for (let i = 0; i < left.length; i++) {
    const ls = left[i]
    const rs = right[i]
    if ((ls.perform ?? '') !== (rs.perform ?? '')) return true
    const le = Array.isArray(ls.expect) ? ls.expect : []
    const re = Array.isArray(rs.expect) ? rs.expect : []
    if (le.length !== re.length) return true
    for (let j = 0; j < le.length; j++) {
      // Canonical (key-order-independent) compare — `JSON.stringify` with
      // a fixed replacer array, so a Mongoose-cast clause and a freshly
      // built one don't read as "changed" purely on property order.
      if (
        JSON.stringify(le[j], ASSERTION_CANONICAL_KEYS)
        !== JSON.stringify(re[j], ASSERTION_CANONICAL_KEYS)
      ) return true
    }
  }
  return false
}
