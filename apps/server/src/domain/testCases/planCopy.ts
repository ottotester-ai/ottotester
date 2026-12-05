/**
 * Copy a reviewed test plan's cases into another variant.
 *
 * **Why anyone wants this.** The planner is not deterministic, so
 * re-planning to get a second copy of a plan gives you a different plan.
 * And everything a run produces is variant-scoped, including the hints
 * later runs retrieve, so reusing one variant lets an earlier run's
 * lessons leak into a later one. Holding the plan steady while something
 * else changes means copying it into a fresh variant.
 *
 * **Why it lives here.** `TestCase` is this module's entity, and a copy is
 * a `TestCase` operation. It takes the target plan id rather than
 * resolving it, so it never reaches into `domain/testPlans/` and the two
 * domain modules stay uncoupled — the caller owns the plan.
 *
 * **Why every field is copied rather than an allow-list.** This looks like
 * it contradicts the canonical-builder rule and does not: the builder
 * CREATES a case from planner output, this DUPLICATES a row that already
 * exists. `CreateTestCaseInput` carries roughly two dozen fields the
 * generator can observe, and a missed one repeats an old bug: one path
 * once hand-assembled a persist input, dropped `file`, and the generator
 * reported done having produced nothing. You cannot drop a field you never
 * enumerated. So: copy everything, rewrite only what identifies the row.
 *
 * Moved here from a script that ran inside the backend container with no
 * permission check at all, per ADR 0034.
 */
import { randomUUID } from 'crypto'
import { TestCase } from '@server/db/models/TestCase.js'
import type { TestCaseStatus } from '@server/db/models/TestPlan.js'
import { testCaseRepo } from './caseRepository.js'
import { COPY_LEAVES_OUT } from './copyFields.js'

/**
 * The plan must be plain enough that copying it verbatim is safe — nothing
 * in a copied document may reference the SOURCE variant. Asserted before
 * any write rather than trusted, because a plan that grows a fixture or a
 * data binding would copy an id that resolves to the wrong variant, and the
 * failure would surface as a confusing mid-run error rather than here.
 */
export function assertCopyable(cases: Record<string, unknown>[], expected: number): void {
  if (cases.length !== expected) {
    // "rows", not "test cases" — the count includes the sign-in fixture that
    // travels with the plan, so a two-test plan is three rows.
    throw new Error(`plan has ${cases.length} row(s), expected exactly ${expected} (tests + the sign-in fixture)`)
  }
  const ids = new Set(cases.map(tc => String(tc._id)))
  for (const tc of cases) {
    const name = String(tc.name ?? tc._id)
    // A dependency pointing OUTSIDE the copied set cannot be remapped — the
    // id would resolve to the source variant's row. Inside the set is fine
    // and is the normal case: every test depends on the sign-in fixture.
    for (const dep of Array.isArray(tc.dependencies) ? tc.dependencies : []) {
      if (!ids.has(String(dep))) {
        throw new Error(`"${name}" depends on ${String(dep)}, which is not in the copied plan`)
      }
    }
    // These reference artifacts outside the plan (a state fixture's identity,
    // a seed spec on disk) and have no equivalent in a fresh variant.
    for (const f of ['stateId', 'seedFile'] as const) {
      if (tc[f]) throw new Error(`"${name}" has ${f} — that references something outside the plan`)
    }
    // A planned data field must carry its value inline. A field that instead
    // points at a shared data set would resolve to the source workspace's rows.
    for (const df of Array.isArray(tc.plannedDataFields) ? tc.plannedDataFields : []) {
      const f = df as Record<string, unknown>
      if (f.source !== 'fill' || f.value === undefined) {
        throw new Error(`"${name}" has a planned data field that is not an inline fill value`)
      }
    }
    if (!tc.file) throw new Error(`"${name}" has no file — the generator derives the spec path from it`)
  }
  // The sign-in fixture travels WITH the plan. A fresh variant has no fixture
  // of its own (only a generate-only resume runs there, and that never plans
  // one), so without it every test would fail to authenticate. `role` is a
  // credential role NAME, and every seeded variant has an Admin credential, so
  // it is portable: each copy is linked to the target variant's login by it.
  if (!cases.some(tc => tc.type === 'fixture')) {
    throw new Error('plan has no sign-in fixture — the copied tests would have nothing to authenticate with')
  }
}

export interface BuildCopiesOptions {
  /** Source test id to the id its copy takes. A copy whose source is not
   * in the map gets a fresh id. Copying tests into a variant that already
   * has them passes the target's own id for each test it replaces, and for
   * each sign-in helper it keeps, so the copies' `dependencies` point at
   * those. */
  idMap?: ReadonlyMap<string, string>
  /** Source test id to the plan its copy lands in, for a copy replacing a
   * test that already sits in a plan. Others land in `planId`. */
  planIds?: ReadonlyMap<string, string>
  /** The status every copy lands with. `planned` unless given: a copy with
   * no script must be one the resume picks up. */
  status?: TestCaseStatus
  /** Record in each copy's `copiedFromTestCaseId` the original test: the
   * source's own `copiedFromTestCaseId` when the source is itself a copy,
   * else the source. A later copy of the same original, from any variant,
   * then finds it. */
  recordSource?: boolean
}

/**
 * Map source documents to copies: everything rides along, only identity and
 * run state are rewritten. Pure and exported so the rewrite rules can be
 * tested without a database.
 */
export function buildCopies(
  source: Record<string, unknown>[],
  planId: string,
  toVariant: string,
  toApp: string,
  toWorkspace: string,
  options: BuildCopiesOptions = {},
): Record<string, unknown>[] {
  // Two passes. Ids are assigned first so the second pass can remap
  // `dependencies` — every test points at the sign-in fixture by id, and
  // carrying those ids across would resolve to the SOURCE variant's fixture.
  const idMap = new Map<string, string>(options.idMap ?? [])
  for (const tc of source) {
    if (!idMap.has(String(tc._id))) idMap.set(String(tc._id), randomUUID())
  }

  return source.map(tc => {
    const next: Record<string, unknown> = { ...tc }
    for (const f of COPY_LEAVES_OUT) delete next[f]
    next._id = idMap.get(String(tc._id))
    next.planId = options.planIds?.get(String(tc._id)) ?? planId
    next.variantId = toVariant
    next.applicationId = toApp
    // Stamped rather than allowed to ride along from the source. The caller
    // has already checked both ends are in this workspace, so today the two
    // agree; setting it explicitly means a future caller that skips that
    // check still cannot land a row carrying another tenant's id.
    next.workspaceId = toWorkspace
    if (Array.isArray(tc.dependencies) && tc.dependencies.length > 0) {
      next.dependencies = tc.dependencies.map(d => idMap.get(String(d)) ?? d)
    }
    // 'planned' is what `isIncompleteForResume` selects on. A copy landing as
    // 'scripted' is skipped by the resume and the model generates nothing —
    // the same zero-script outcome this redesign exists to prevent, reached
    // by a different route. Only a caller that writes the script too passes
    // 'scripted'.
    next.status = options.status ?? 'planned'
    if (options.recordSource) next.copiedFromTestCaseId = String(tc.copiedFromTestCaseId ?? tc._id)
    upgradeForNewWrite(next, String(tc._id))
    return next
  })
}

/**
 * Bring a test's fields from an older shape up to what a new write takes.
 * Stored rows keep the old shape; a copy, or an import, is a new write,
 * and the schema refuses it. Changes `row` in place; running it twice
 * changes nothing more. An import runs it before checking a test against
 * the schema, so an older test isn't taken for one from a newer install.
 *
 * - A test planned before intents were narrowed to three may still carry
 *   `validation` or `error-handling`. It is saved as `negative`, the kind
 *   both were folded into (as the screens show it).
 * - A sign-in helper's recorded way to the sign-in page, saved before
 *   recordings had an id, is never replayed (it is treated as unusable and
 *   recorded again on the next planning run). It is left out, and the
 *   target records its own.
 */
export function upgradeForNewWrite(row: Record<string, unknown>, testId: string): void {
  if (row.intent === 'validation' || row.intent === 'error-handling') row.intent = 'negative'
  const recording = row.signInNavigation as { recordingId?: unknown } | undefined
  if (recording && !recording.recordingId) {
    delete row.signInNavigation
    console.warn(`[testCopy] left out the sign-in recording of test ${testId}: it has no recording id, so it was never usable`)
  }
}

/**
 * Link each copy to the target variant's login for its role, by the same
 * rule as creating a test, since the source's login link was dropped.
 * Changes the copies in place.
 */
export async function linkCopiesToLogins(copies: Record<string, unknown>[], targetVariantId: string): Promise<void> {
  for (const copy of copies) {
    if (typeof copy.role !== 'string' || !copy.role.trim()) continue
    const linked = await testCaseRepo.linkToLogin(targetVariantId, copy.role)
    copy.role = linked.role
    if (linked.loginId) copy.loginId = linked.loginId
  }
}

/**
 * Write copies onto the target: insert the new ones, and make each test in
 * `replaceIds` equal to its copy in place. A replaced test keeps its id,
 * so suites, schedules and the tests that need it still point at it. It
 * keeps its `createdAt`, which bounds the history its Restore may read.
 *
 * Replacing runs one write per test rather than a bulk write, so a failure
 * stops at a known test and the caller can put back exactly what changed.
 * The caller saved the replaced rows before calling this.
 */
export async function writeCopies(
  copies: Record<string, unknown>[],
  replaceIds: ReadonlySet<string>,
): Promise<void> {
  const inserts = copies.filter(c => !replaceIds.has(String(c._id)))
  for (const copy of copies) {
    if (!replaceIds.has(String(copy._id))) continue
    // A test to replace that is gone means the copy was planned against a
    // target that changed under it. Stop, so the caller puts it back,
    // rather than report a copy with that test missing.
    if (!(await testCaseRepo.overwrite(String(copy._id), copy))) {
      throw new Error(`the test to replace (${String(copy._id)}) no longer exists`)
    }
  }
  if (inserts.length > 0) await TestCase.insertMany(inserts)
}

/**
 * Read ONE plan's cases as raw documents, which is what a verbatim copy
 * needs.
 *
 * Keyed on the plan rather than the variant. A variant may hold more than
 * one plan — they are unique on (applicationId, variantId, name), not on
 * variant alone — so a variant-scoped read would sweep in rows belonging to
 * a plan nobody asked to copy, and the row-count assertion would fail for a
 * reason that had nothing to do with the plan in hand.
 *
 * Scoped by workspace as well. The route checks that too; each layer
 * assumes the one before it might not have.
 */
export async function readPlanCases(
  planId: string,
  workspaceId: string,
): Promise<Record<string, unknown>[]> {
  return (await TestCase.find({ planId, workspaceId }).lean()) as unknown as Record<string, unknown>[]
}

/** Whether a variant holds any plan rows at all, across every plan it has.
 * Asked before a copy so an existing plan is refused up front rather than
 * discovered by the read-back, which runs after the insert. */
export async function variantHasCases(variantId: string, workspaceId: string): Promise<boolean> {
  return (await TestCase.countDocuments({ variantId, workspaceId })) > 0
}

export interface CopyPlanCasesInput {
  /** The source rows, ALREADY read and passed through
   * {@link assertCopyable}. Taken rather than read here so the caller can
   * validate before it creates anything — see the note on ordering below. */
  source: Record<string, unknown>[]
  targetPlanId: string
  targetVariantId: string
  targetApplicationId: string
  workspaceId: string
  /** Rows the caller expects: the tests plus the sign-in fixture. A copy
   * that lands a different number is a failed copy, not a smaller one. */
  expected: number
}

/**
 * Copy already-validated source rows into another variant's plan. Returns
 * how many rows were copied.
 *
 * **Why the source arrives validated rather than being read here.** The
 * caller has to create the target plan before the rows can point at it, so
 * a validation that ran inside this function would run AFTER that plan
 * existed. A source that then failed its checks would leave an empty plan
 * behind, and the unique index on (applicationId, variantId, name) makes a
 * corrected retry fail on the leftover. Reading and
 * asserting is the caller's first step, before it creates anything.
 *
 * Still throws after writing when the read-back disagrees with what was
 * sent. That assertion, rather than care taken during the copy, is what
 * makes the copy itself safe.
 */
export async function copyPlanCases(input: CopyPlanCasesInput): Promise<number> {
  const { source, targetPlanId, targetVariantId, targetApplicationId, workspaceId, expected } = input

  const copies = buildCopies(source, targetPlanId, targetVariantId, targetApplicationId, workspaceId)
  // The copies carry no script yet, so a role changed to that login's key
  // changes nothing already generated.
  await linkCopiesToLogins(copies, targetVariantId)
  await writeCopies(copies, new Set())

  const landed = await readPlanCases(targetPlanId, workspaceId)
  if (landed.length !== expected) {
    throw new Error(`read-back found ${landed.length} case(s), expected ${expected}`)
  }
  const byName = new Map(landed.map(tc => [tc.name as string, tc]))
  for (const src of source) {
    const got = byName.get(src.name as string)
    if (!got) throw new Error(`read-back missing "${String(src.name)}"`)
    for (const f of ['description', 'workflow', 'file', 'suite', 'intent', 'priority', 'mcpSteps', 'categories'] as const) {
      if (JSON.stringify(got[f]) !== JSON.stringify(src[f])) {
        throw new Error(`read-back mismatch on "${String(src.name)}".${f}`)
      }
    }
    if (got.status !== 'planned') {
      throw new Error(`"${String(src.name)}" landed as ${String(got.status)}, not planned`)
    }
  }

  // A copy carries a source test's deleted-prerequisite notes, so it carries
  // the block they mean too (ADR 0041); otherwise runs would drop it with
  // nothing on screen saying why. After the read-back, which checks every
  // copy landed as planned.
  await testCaseRepo.syncDeletedPrerequisiteBlocks(targetVariantId, copies.map(c => String(c._id)))

  return copies.length
}
