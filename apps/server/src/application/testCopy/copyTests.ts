/**
 * Copy tests, with their scripts, from one variant of an app to another,
 * and undo such a copy.
 *
 * **What a copy does.** It works out which tests go (the picked ones, the
 * prerequisite tests they need, and any sign-in helper the target lacks),
 * matches each to a target test (one copied from it before, else one with
 * the same name), and refuses when anything would go wrong: a missing
 * login or Test Data copy, a name used twice, a Provides label held by a
 * different target test, or a run going on the target. Then it saves the
 * target's git history, keeps a record of everything it is about to
 * change, writes the copies, and saves history again as the person's
 * change. A matched test is replaced in place; the rest are added. Nothing
 * on the target is deleted.
 *
 * **Why the record.** There is no Mongo transaction (the dev, CI and
 * self-host server is not a replica set), and the git copy keeps only some
 * of a test's fields. So the copy keeps each replaced test's rows, and the
 * ids of what it added, in a `TestCopy` record before its first write. A
 * write that fails puts the target back from that record, and so does a
 * person's Undo, for thirty days.
 *
 * **Where the tests come from.** Planning and writing read the source
 * through a {@link CopySource}: its tests, scripts, data links, logins and
 * suites. A copy between variants reads them from the database. An import
 * from an export reads them from the zip, and its source also adds the
 * Sets and logins the target lacks, before its tests, with their ids saved
 * in the record first, so Undo takes them back too.
 *
 * **Why it lives here.** It is orchestration across five domain modules
 * (tests, scripts, data links, suites, runs) plus git history and logins,
 * so no one domain module can own it. The plan copy for model comparisons
 * (`copyPlanCases`) stays in `domain/testCases/`: it is one domain call
 * with no scripts. Both share `buildCopies`, the one place a test row is
 * duplicated.
 */
import { randomUUID } from 'crypto'
import type { TestCaseRow } from '@server/db/models/TestCase.js'
import type { IVariant } from '@server/db/models/Variant.js'
import { normalizeRole } from '@server/db/normalizeRole.js'
import {
  testCaseRepo,
  buildCopies,
  writeCopies,
  linkCopiesToLogins,
  isSignInStep,
  stateIdInWords,
} from '@server/domain/testCases/index.js'
import * as copyRecords from '@server/domain/testCases/copyRecords.js'
import type { ReplacedRows, TestCopyRecord } from '@server/domain/testCases/copyRecords.js'
import * as scriptRepo from '@server/domain/testScripts/scriptRepository.js'
import { retargetScript } from '@server/domain/testScripts/provenanceHeader.js'
import { specFileFor } from '@server/domain/testScripts/scriptWriter.js'
import { saveAppAddressesAsPaths } from '@server/application/scriptProcessing/index.js'
import * as bindingRepo from '@server/domain/dataBindings/dataBindingRepository.js'
import * as setRepo from '@server/domain/testDataSets/testDataSetRepository.js'
import { discardFilesIfSetDeleted } from '@server/domain/testDataSets/index.js'
import { getOrgIdForWorkspace } from '@server/domain/workspaces/workspaceRepository.js'
import * as suiteRepo from '@server/domain/testSuites/suiteRepository.js'
import { TestPlanRepository, DEFAULT_PLAN_NAME } from '@server/domain/testPlans/index.js'
import * as runRepo from '@server/domain/testRuns/runRepository.js'
import * as scheduleRepo from '@server/domain/scheduledRuns/scheduledRunRepository.js'
import { resolveLoginForRole, findLoginNamesByIds, removeLogins } from '@server/domain/credentials/credentialsRepository.js'
import * as applicationRepo from '@server/domain/applications/applicationRepository.js'
import * as variantRepo from '@server/domain/variants/variantRepository.js'
import { saveApplicationHistory } from '@server/infrastructure/git/appRepo.js'
import { suiteFileOf, type SuiteFile } from '@server/infrastructure/git/serializers.js'
import type { CommitAuthor } from '@server/infrastructure/git/gitClient.js'

export { CopyTooLargeError } from '@server/domain/testCases/copyRecords.js'

const planRepo = new TestPlanRepository()

// ── Shapes ─────────────────────────────────────────────────────────────

export interface CopyScope {
  workspaceId: string
  application: { _id: string; name: string; workspaceId: string }
  /** Its address is the one its tests were written at, which a copied
   * script must not hold. Required, so no caller leaves it out. */
  source: Pick<IVariant, '_id' | 'name' | 'baseUrl'>
  target: Pick<IVariant, '_id' | 'name' | 'status'>
  /** The source tests picked. Absent means every test. */
  testCaseIds?: readonly string[]
  /** Replace the target's sign-in helpers for the roles the copied tests
   * use, rather than keeping the target's own. */
  replaceSignInHelpers: boolean
  /** Where the tests come from. Absent: the source variant, read from the
   * database. */
  from?: CopySource
  /** `import` for an import from an export, which is recorded and worded
   * as one: its history says "Imported from" the source's name. */
  kind?: 'import'
}

/** The target Set a copied test's link should read. `targetSetId` is null
 * when the target has none, which blocks the copy. */
export interface TargetSetChoice {
  targetSetId: string | null
  setName: string
  /** A Set that belongs to no variant, read as it is. */
  withoutVariant: boolean
  /** A Set the source adds to the target (`additions`), under this id. It
   * isn't stored yet, and it comes with every column the test reads. */
  added?: boolean
}

/** What a source adds to the target before its tests. */
export interface CopyAdditions {
  /** The ids of the Sets and logins it adds, chosen before anything is
   * written, so the record holds them first. */
  setIds: string[]
  loginIds: string[]
  /** The roles the added logins sign in as. A copied test that signs in
   * as one of them is not blocked for a login the target lacks: the copy
   * adds it before the tests, and they link to it. */
  loginRoles: string[]
  /** Add them. Runs once the record holds their ids, before any test. */
  write(): Promise<void>
}

/**
 * Everything a copy reads from where its tests come from. Rows are in the
 * shapes the database gives, with source ids, so the planning and the
 * writes are the same whatever the source.
 */
export interface CopySource {
  /** Every test on the source, sign-in helpers included. */
  tests(): Promise<TestCaseRow[]>
  /** Whether the source has a login for this role. A copy that needs one
   * the target lacks is blocked. */
  hasLoginFor(role: string): Promise<boolean>
  /** A source test's Test Data link, or null. */
  linkOf(testCaseId: string): Promise<Record<string, unknown> | null>
  /** The target Set the link to this source Set should read. */
  targetSetFor(setId: string, targetVariantId: string): Promise<TargetSetChoice>
  /** The scripts of these source tests. */
  scriptsOf(testCaseIds: readonly string[]): Promise<Array<Record<string, unknown> & { testCaseId: string }>>
  /** Its suites, with member tests by source id. */
  suites(): Promise<SuiteFile[]>
  /** Sets and logins it adds to the target. None when absent. Called once
   * per plan, before the copy checks for missing logins. Writes nothing:
   * only `write` does. */
  additions?(): Promise<CopyAdditions>
  /** Source tests the copy leaves out that a copied test needs, each with
   * the target test that stands in for it, by source id to target id. A
   * copied test's need for one points at that target test. An import uses
   * this for a test it holds back when the target already has a matching
   * one. None when absent. */
  standIns?(): Promise<Map<string, string>>
}

/** A copied script without the address its source was written at, by the
 * step every script is saved with, so the copy opens and checks the target.
 * Not a sign-in helper from the library: its source names no page of the
 * app, and its stored fingerprint is taken from that source. */
function withoutSourceAddress(code: string, row: Pick<TestCaseRow, 'name' | 'file' | 'sourceLibraryId'>, address: string): string {
  return row.sourceLibraryId ? code : saveAppAddressesAsPaths(code, specFileFor(row.name, row.file), [address]).code
}

/** The source variant of a copy between variants, read from the database.
 * What a copy reads when its scope names no other source. */
export function variantSource(scope: Pick<CopyScope, 'workspaceId' | 'source'>): CopySource {
  const { workspaceId } = scope
  const sourceVariantId = String(scope.source._id)
  return {
    tests: () => testCaseRepo.findAllByVariant(sourceVariantId, workspaceId),
    hasLoginFor: async role => (await resolveLoginForRole(sourceVariantId, role)) !== null,
    linkOf: id => bindingRepo.findRowByTestCaseId(workspaceId, id),
    targetSetFor: (setId, targetVariantId) => targetSetFor(workspaceId, setId, targetVariantId),
    scriptsOf: ids => scriptRepo.findRowsByTestCaseIds(workspaceId, ids),
    suites: async () => (await suiteRepo.listByWorkspace({ workspaceId, variantId: sourceVariantId })).map(s => suiteFileOf(s)),
  }
}

/** Why a copy can't go ahead. The dialog words each one. */
export type CopyBlock =
  | { kind: 'missingLogin'; role: string; testCount: number }
  | { kind: 'missingDataSet'; setName: string; testCount: number }
  | { kind: 'sourceNameRepeated'; name: string }
  | { kind: 'targetNameRepeated'; name: string }
  | { kind: 'labelHeldElsewhere'; label: string; targetTestName: string; sourceTestName: string }
  | { kind: 'runGoing' }
  | { kind: 'copyGoing' }

export interface CopiedTestSummary {
  sourceId: string
  name: string
}

export interface ReplacedTestSummary extends CopiedTestSummary {
  targetId: string
  targetName: string
  /** How it was matched: copied from this test before, or the same name. */
  matchedBy: 'earlierCopy' | 'name'
}

export interface ComingAlong {
  sourceId: string
  name: string
  kind: 'prerequisite' | 'signIn'
  /** How many of the copied tests need it. */
  neededBy: number
  /** The target test it replaces, if any. */
  replaces?: { targetId: string; name: string }
  /** The target's own tests, not copied, that also need the replaced one
   * and so get the newer version. */
  alsoNeededOnTarget: string[]
}

export interface CopyPreview {
  /** Picked tests, before what they need is added. */
  pickedCount: number
  /** Every test the copy writes, prerequisites and sign-in helpers too. */
  copyCount: number
  newTests: CopiedTestSummary[]
  replacedTests: ReplacedTestSummary[]
  onlyOnTarget: string[]
  comingAlong: ComingAlong[]
  signIn: {
    /** Roles the copied tests sign in as. */
    roles: string[]
    /** Of those, roles the target has a sign-in helper for. Kept unless
     * the tester selects to replace them. */
    targetHas: string[]
  }
  data: {
    /** Test Data Sets that belong to no variant, read as they are. */
    setsWithoutVariant: number
    /** Sets whose target copy the copied tests will read. */
    targetCopies: number
  }
  blocks: CopyBlock[]
  /** How many copied tests a missing login or Test Data copy affects,
   * each counted once. */
  missingForTests: number
  production: boolean
  /** Active schedules on the target, soonest first. Listed only when the
   * target is a production variant. */
  schedules: Array<{ name: string; nextRunAt: string | null }>
}

export class CopyBlockedError extends Error {
  constructor(readonly blocks: CopyBlock[]) {
    super('The copy is blocked')
    this.name = 'CopyBlockedError'
  }
}

/** Saving the target's history before the copy failed. Nothing changed. */
export class HistoryNotSavedError extends Error {
  constructor(cause: unknown) {
    super(`history not saved: ${cause instanceof Error ? cause.message : String(cause)}`)
    this.name = 'HistoryNotSavedError'
  }
}

/** A write failed partway and the copy put the target back. */
export class CopyRolledBackError extends Error {
  constructor(cause: unknown, readonly rollbackError?: unknown) {
    super(`copy failed and was rolled back: ${cause instanceof Error ? cause.message : String(cause)}`)
    this.name = 'CopyRolledBackError'
  }
}

/** Undo failed partway. Its record stays `undoing`, and it is finished
 * later from the record. */
export class CopyUndoInterruptedError extends Error {
  constructor(cause: unknown) {
    super(`undo failed partway: ${cause instanceof Error ? cause.message : String(cause)}`)
    this.name = 'CopyUndoInterruptedError'
  }
}

export class CopyNotUndoableError extends Error {
  /** `notAllowed`: the copy added Test Data or logins, and the person may
   * not remove them. */
  constructor(readonly reason: 'notFound' | 'notCopied' | 'runGoing' | 'copyGoing' | 'notAllowed') {
    super(`copy can't be undone: ${reason}`)
    this.name = 'CopyNotUndoableError'
  }
}

// ── Working out the copy ───────────────────────────────────────────────

/** Everything a copy decided, for the preview and for the writes. */
interface CopyPlan {
  /** Where the tests come from, read again by the writes. */
  source: CopySource
  /** What the source adds before its tests, planned with the copy. */
  additions?: CopyAdditions
  /** Source tests left out, to the target tests standing in for them. */
  standIns: Map<string, string>
  preview: CopyPreview
  /** Source rows the copy writes, in source order. */
  rows: TestCaseRow[]
  /** Source id to the target test it replaces. */
  replaces: Map<string, TestCaseRow>
  /** Source sign-in helper id to the target helper kept in its place. */
  keptHelpers: Map<string, string>
  /** Source test id to the target set id its link points at. */
  targetSetIds: Map<string, string | null>
  sourceRows: TestCaseRow[]
  targetRows: TestCaseRow[]
}

function byId(rows: readonly TestCaseRow[]): Map<string, TestCaseRow> {
  return new Map(rows.map(r => [String(r._id), r]))
}

/** Every row the picked tests need, through their dependencies, in source
 * order. The second set is the ones that came along rather than picked. */
function withWhatTheyNeed(
  picked: ReadonlySet<string>,
  source: ReadonlyMap<string, TestCaseRow>,
): { needed: Set<string>; cameAlong: Set<string> } {
  const needed = new Set<string>()
  const queue = [...picked]
  while (queue.length > 0) {
    const id = queue.pop()!
    if (needed.has(id) || !source.has(id)) continue
    needed.add(id)
    for (const dep of source.get(id)!.dependencies ?? []) queue.push(String(dep))
  }
  const cameAlong = new Set([...needed].filter(id => !picked.has(id)))
  return { needed, cameAlong }
}

/**
 * The target set a copied test's link should point at, or null when the
 * target has none yet. A set that belongs to no variant is shared by every
 * variant, so it is used as it is. A set saved on a variant is read
 * through the target's own copy of that set's original, made by importing
 * Test Data, or through the original itself when it is on the target.
 * With neither, the test is reported as missing its Test Data.
 */
async function targetSetFor(
  workspaceId: string,
  setId: string,
  targetVariantId: string,
): Promise<TargetSetChoice> {
  const set = await setRepo.findById(workspaceId, setId)
  if (!set) return { targetSetId: null, setName: 'a deleted set', withoutVariant: false }
  if (!set.variantId) return { targetSetId: set._id, setName: set.name, withoutVariant: true }
  const copy = await setRepo.findCopyOf(workspaceId, setId, targetVariantId)
  return { targetSetId: copy ? String(copy._id) : null, setName: set.name, withoutVariant: false }
}

/** The columns a test's link maps its fields to, which a run reads by
 * name. Only the link's own mapping: a field it doesn't map is read by a
 * name the Set's columns don't always share (a run's Sets drop an
 * `expected_` prefix), so guessing it would block copies that work. */
export function columnsReadBy(link: Record<string, unknown>): string[] {
  const raw = link.fieldMappings
  const mappings = (raw instanceof Map ? Object.fromEntries(raw) : (raw ?? {})) as Record<string, unknown>
  return [...new Set(Object.values(mappings).filter((c): c is string => typeof c === 'string' && c !== ''))]
}

/** Whether a target Set lacks a column the test reads. A Set the target
 * already had can: its own Set for the same form, or a copy made before
 * the source's Set gained a column. Copying the link would then read
 * nothing, so the copy reports the Set as missing, and importing Test Data
 * adds the columns first. `columnsOf` caches each Set's column names. */
async function lacksColumns(
  workspaceId: string,
  targetSetId: string,
  reads: string[],
  columnsOf: Map<string, Set<string>>,
): Promise<boolean> {
  if (reads.length === 0) return false
  let names = columnsOf.get(targetSetId)
  if (!names) {
    const set = await setRepo.findById(workspaceId, targetSetId)
    names = new Set((set?.columns ?? []).map((c) => c.name))
    columnsOf.set(targetSetId, names)
  }
  return reads.some((c) => !names!.has(c))
}

/**
 * Match each copied test to the target test it replaces: one that is a copy
 * of the same original, or is that original itself (a copy back to where
 * the test started), else the one with the same name. The original is the
 * source test's own `copiedFromTestCaseId` when it is a copy, else the
 * source test. A copied test with no match is new. Each target test is
 * matched at most once. A name used twice among the copied tests, or twice
 * among the target tests it could match, is a block rather than a guess.
 *
 * Kept on its own, apart from the rest of the copy, so the matching rule
 * can change without touching the writes.
 */
export function matchToTarget(
  copied: readonly TestCaseRow[],
  targetTests: readonly TestCaseRow[],
): {
  replaces: Map<string, TestCaseRow>
  matchedBy: Map<string, 'earlierCopy' | 'name'>
  blocks: CopyBlock[]
} {
  const blocks: CopyBlock[] = []
  // Target tests by the original they stand for: a copy by the original it
  // names, and every test by its own id, for a copy coming back to it.
  const byOriginal = new Map<string, TestCaseRow[]>()
  const byName = new Map<string, TestCaseRow[]>()
  const addTo = (key: string, t: TestCaseRow) => byOriginal.set(key, [...(byOriginal.get(key) ?? []), t])
  for (const t of targetTests) {
    if (t.copiedFromTestCaseId) addTo(t.copiedFromTestCaseId, t)
    addTo(String(t._id), t)
    byName.set(t.name, [...(byName.get(t.name) ?? []), t])
  }
  const sourceNames = new Map<string, number>()
  for (const r of copied) sourceNames.set(r.name, (sourceNames.get(r.name) ?? 0) + 1)
  for (const [name, n] of sourceNames) if (n > 1) blocks.push({ kind: 'sourceNameRepeated', name })

  const replaces = new Map<string, TestCaseRow>()
  const matchedBy = new Map<string, 'earlierCopy' | 'name'>()
  const claimed = new Set<string>()
  for (const r of copied) {
    const original = String(r.copiedFromTestCaseId ?? r._id)
    const earlier = [...new Set(byOriginal.get(original) ?? [])].filter(t => !claimed.has(String(t._id)))
    if (earlier.length === 1) {
      replaces.set(String(r._id), earlier[0])
      matchedBy.set(String(r._id), 'earlierCopy')
      claimed.add(String(earlier[0]._id))
    } else if (earlier.length > 1) {
      blocks.push({ kind: 'targetNameRepeated', name: earlier[0].name })
    }
  }
  for (const r of copied) {
    if (replaces.has(String(r._id))) continue
    const same = (byName.get(r.name) ?? []).filter(t => !claimed.has(String(t._id)))
    if (same.length > 1) {
      blocks.push({ kind: 'targetNameRepeated', name: r.name })
    } else if (same.length === 1) {
      replaces.set(String(r._id), same[0])
      matchedBy.set(String(r._id), 'name')
      claimed.add(String(same[0]._id))
    }
  }
  return { replaces, matchedBy, blocks }
}

/** `ownCopyId`: the copy doing the planning, which already holds the
 * target, so its own record doesn't count as another copy going. */
async function planTheCopy(scope: CopyScope, ownCopyId?: string): Promise<CopyPlan> {
  const { workspaceId } = scope
  const from = scope.from ?? variantSource(scope)
  const targetVariantId = String(scope.target._id)
  // What the source adds, planned first, so the login check below counts
  // the logins it brings. A copy between variants adds nothing.
  const additions = await from.additions?.()
  const [sourceRows, targetRows] = await Promise.all([
    from.tests(),
    testCaseRepo.findAllByVariant(targetVariantId, workspaceId),
  ])
  const source = byId(sourceRows)

  const pickable = sourceRows.filter(r => !isSignInStep(r))
  const picked = new Set(
    scope.testCaseIds === undefined
      ? pickable.map(r => String(r._id))
      : scope.testCaseIds.filter(id => source.has(id) && !isSignInStep(source.get(id)!)),
  )
  const { needed, cameAlong } = withWhatTheyNeed(picked, source)

  // Sign-in helpers: copied when the target has none for the role, or when
  // the tester selected to replace them; otherwise the target's own is
  // kept and the copies point at it.
  const targetHelperByRole = new Map<string, TestCaseRow>()
  for (const r of targetRows) if (isSignInStep(r)) targetHelperByRole.set(normalizeRole(r.role), r)
  const keptHelpers = new Map<string, string>()
  const replaces = new Map<string, TestCaseRow>()
  const signInRoles = new Set<string>()
  const targetHasRoles = new Set<string>()
  for (const id of needed) {
    const row = source.get(id)!
    if (!isSignInStep(row)) continue
    const role = normalizeRole(row.role)
    signInRoles.add(row.role!.trim())
    const held = targetHelperByRole.get(role)
    if (!held) continue
    targetHasRoles.add(row.role!.trim())
    if (scope.replaceSignInHelpers) replaces.set(id, held)
    else keptHelpers.set(id, String(held._id))
  }
  const rows = sourceRows.filter(r => needed.has(String(r._id)) && !keptHelpers.has(String(r._id)))

  // Match every other copied test to the target test it replaces.
  const targetTests = targetRows.filter(r => !isSignInStep(r))
  const match = matchToTarget(rows.filter(r => !isSignInStep(r)), targetTests)
  for (const [sourceId, t] of match.replaces) replaces.set(sourceId, t)
  const { matchedBy } = match
  const blocks: CopyBlock[] = [...match.blocks]

  // A Provides label held by a target test the copy doesn't replace.
  const targetByLabel = new Map<string, TestCaseRow>()
  for (const t of targetRows) if (t.stateId) targetByLabel.set(t.stateId, t)
  for (const r of rows) {
    if (!r.stateId) continue
    const holder = targetByLabel.get(r.stateId)
    if (holder && String(holder._id) !== String(replaces.get(String(r._id))?._id)) {
      blocks.push({ kind: 'labelHeldElsewhere', label: stateIdInWords(r.stateId) ?? r.stateId, targetTestName: holder.name, sourceTestName: r.name })
    }
  }

  // Logins: a role the copied tests sign in as that the source has a login
  // for and the target doesn't, unless the source adds one for it.
  const added = new Set((additions?.loginRoles ?? []).map(normalizeRole))
  const testsByRole = new Map<string, { label: string; ids: string[] }>()
  for (const r of rows) {
    if (!r.role?.trim() || isSignInStep(r)) continue
    const key = normalizeRole(r.role)
    const entry = testsByRole.get(key) ?? { label: r.role.trim(), ids: [] }
    entry.ids.push(String(r._id))
    testsByRole.set(key, entry)
  }
  const missingFor = new Set<string>()
  for (const { label, ids } of testsByRole.values()) {
    const [onSource, onTarget] = await Promise.all([
      from.hasLoginFor(label),
      resolveLoginForRole(targetVariantId, label),
    ])
    if (onSource && !onTarget && !added.has(normalizeRole(label))) {
      blocks.push({ kind: 'missingLogin', role: label, testCount: ids.length })
      for (const id of ids) missingFor.add(id)
    }
  }

  // Test Data: each copied test's link, pointed at the target's set.
  const targetSetIds = new Map<string, string | null>()
  const missingSets = new Map<string, number>()
  const withoutVariant = new Set<string>()
  const targetCopies = new Set<string>()
  const targetColumns = new Map<string, Set<string>>()
  for (const r of rows) {
    const link = await from.linkOf(String(r._id))
    if (!link?.setId) continue
    let found = await from.targetSetFor(String(link.setId), targetVariantId)
    // A Set the target already has that lacks a column this test reads
    // counts as missing, so importing Test Data adds the columns first.
    if (found.targetSetId !== null && !found.withoutVariant && !found.added
      && await lacksColumns(workspaceId, found.targetSetId, columnsReadBy(link), targetColumns)) {
      found = { ...found, targetSetId: null }
    }
    targetSetIds.set(String(r._id), found.targetSetId)
    if (found.targetSetId === null) {
      missingSets.set(found.setName, (missingSets.get(found.setName) ?? 0) + 1)
      missingFor.add(String(r._id))
    }
    else if (found.withoutVariant) withoutVariant.add(found.targetSetId)
    else targetCopies.add(found.targetSetId)
  }
  for (const [setName, testCount] of missingSets) blocks.push({ kind: 'missingDataSet', setName, testCount })

  const [runsGoing, copyGoing] = await Promise.all([
    runRepo.countActiveByVariant(targetVariantId, workspaceId),
    copyRecords.hasCopyInProgress(targetVariantId, new Date(), ownCopyId),
  ])
  if (runsGoing > 0) blocks.push({ kind: 'runGoing' })
  if (copyGoing) blocks.push({ kind: 'copyGoing' })

  // What the dialog lists.
  const replacedTargetIds = new Set([...replaces.values()].map(t => String(t._id)))
  const comingAlong: ComingAlong[] = []
  for (const id of [...cameAlong].filter(id => !keptHelpers.has(id))) {
    const row = source.get(id)!
    const replaced = replaces.get(id)
    comingAlong.push({
      sourceId: id,
      name: row.name,
      kind: isSignInStep(row) ? 'signIn' : 'prerequisite',
      neededBy: rows.filter(r => (r.dependencies ?? []).map(String).includes(id)).length,
      ...(replaced ? { replaces: { targetId: String(replaced._id), name: replaced.name } } : {}),
      alsoNeededOnTarget: replaced
        ? targetRows
          .filter(t => !replacedTargetIds.has(String(t._id)) && (t.dependencies ?? []).map(String).includes(String(replaced._id)))
          .map(t => t.name)
        : [],
    })
  }
  const production = scope.target.status === 'production'
  const schedules = production
    ? (await scheduleRepo.listByVariant(targetVariantId))
      .filter(s => s.status === 'active')
      .sort((a, b) => (a.nextRunAt?.getTime() ?? Infinity) - (b.nextRunAt?.getTime() ?? Infinity))
      .map(s => ({ name: s.templateName, nextRunAt: s.nextRunAt ? s.nextRunAt.toISOString() : null }))
    : []

  return {
    source: from,
    ...(additions ? { additions } : {}),
    standIns: (await from.standIns?.()) ?? new Map(),
    rows,
    replaces,
    keptHelpers,
    targetSetIds,
    sourceRows,
    targetRows,
    preview: {
      pickedCount: picked.size,
      copyCount: rows.length,
      newTests: rows.filter(r => !replaces.has(String(r._id))).map(r => ({ sourceId: String(r._id), name: r.name })),
      replacedTests: rows.filter(r => replaces.has(String(r._id))).map(r => {
        const t = replaces.get(String(r._id))!
        return {
          sourceId: String(r._id),
          name: r.name,
          targetId: String(t._id),
          targetName: t.name,
          matchedBy: matchedBy.get(String(r._id)) ?? 'name',
        }
      }),
      onlyOnTarget: targetTests.filter(t => !replacedTargetIds.has(String(t._id))).map(t => t.name),
      comingAlong,
      signIn: { roles: [...signInRoles], targetHas: [...targetHasRoles] },
      data: { setsWithoutVariant: withoutVariant.size, targetCopies: targetCopies.size },
      blocks,
      missingForTests: missingFor.size,
      production,
      schedules,
    },
  }
}

/** What a copy would do, without doing it. */
export async function previewCopy(scope: CopyScope): Promise<CopyPreview> {
  return (await planTheCopy(scope)).preview
}

// ── The copy ───────────────────────────────────────────────────────────

export interface CopyResult {
  copyId: string
  added: number
  replaced: number
  beforeVersion: string
  addedTestCaseIds: string[]
  replacedTestCaseIds: string[]
}

/** A file name the target doesn't use yet, so two tests never share a
 * path in the app's git copy. */
function freeFile(file: string | undefined, taken: Set<string>): string | undefined {
  if (!file || !taken.has(file)) return file
  const dot = file.endsWith('.spec.ts') ? file.length - '.spec.ts'.length : file.lastIndexOf('.')
  const [stem, ext] = dot > 0 ? [file.slice(0, dot), file.slice(dot)] : [file, '']
  for (let n = 2; ; n++) {
    const next = `${stem}-${n}${ext}`
    if (!taken.has(next)) return next
  }
}

/**
 * Copy the tests. Throws {@link CopyBlockedError} when the copy is
 * blocked, {@link HistoryNotSavedError} when the target's history could
 * not be saved first (nothing changed), and {@link CopyRolledBackError}
 * when a write failed and the target was put back.
 */
export async function copyTests(
  scope: CopyScope,
  person: { userId: string; author: CommitAuthor },
  /** The record's id, chosen by the caller so its audit row can name it. */
  copyId: string = randomUUID(),
): Promise<CopyResult> {
  const { workspaceId } = scope
  const applicationId = String(scope.application._id)
  const targetVariantId = String(scope.target._id)
  // A copy or Undo into this variant cut off earlier is finished first, so
  // this copy matches against the target as it now is.
  await recoverUnfinishedCopies(targetVariantId)

  // Then the copy takes the target, before it reads anything, so a second
  // copy or Undo into it is refused rather than planned against tests this
  // one is about to change. One cut off that couldn't be finished still
  // holds it, and blocks this copy the same way.
  const claimed = await copyRecords.claimTargetForCopy({
    _id: copyId,
    workspaceId,
    applicationId,
    sourceVariantId: String(scope.source._id),
    targetVariantId,
    copiedByUserId: person.userId,
    ...(scope.kind ? { kind: scope.kind, sourceName: scope.source.name } : {}),
  })
  if (!claimed) throw new CopyBlockedError([{ kind: 'copyGoing' }])

  // Until its record is filled the copy has written nothing, so stopping
  // gives the target back.
  let filled = false
  try {
    return await copyHoldingTheTarget(scope, person, copyId, () => { filled = true })
  } finally {
    // A failed release must not hide why the copy stopped. The claim is
    // then put back from its record once it counts as cut off.
    if (!filled) {
      await copyRecords.releaseUnfilledClaim(copyId)
        .catch(err => console.error(`[testCopy] giving back the target of copy ${copyId} failed:`, err))
    }
  }
}

/** The copy itself, once it holds the target. Calls `onFilled` once its
 * record says what it will change, the point after which stopping must put
 * the target back rather than just let it go. */
async function copyHoldingTheTarget(
  scope: CopyScope,
  person: { userId: string; author: CommitAuthor },
  copyId: string,
  onFilled: () => void,
): Promise<CopyResult> {
  const { workspaceId } = scope
  const targetVariantId = String(scope.target._id)

  const plan = await planTheCopy(scope, copyId)
  if (plan.preview.blocks.length > 0) throw new CopyBlockedError(plan.preview.blocks)

  // The target's tests go into history before anything changes, and the
  // copy doesn't start without them.
  let beforeVersion: string
  try {
    beforeVersion = (await saveApplicationHistory(
      scope.application,
      scope.kind === 'import'
        ? `save tests before importing from ${scope.source.name} into ${scope.target.name}`
        : `save tests before copying from ${scope.source.name} to ${scope.target.name}`,
      'generator',
    )).version
  } catch (err) {
    throw new HistoryNotSavedError(err)
  }

  // Ids: replaced tests keep the target's, kept sign-in helpers point at
  // the target's own, new tests get fresh ones now so the record names them.
  const idMap = new Map<string, string>()
  for (const [sourceId, t] of plan.replaces) idMap.set(sourceId, String(t._id))
  for (const [sourceId, targetId] of plan.keptHelpers) idMap.set(sourceId, targetId)
  for (const [sourceId, targetId] of plan.standIns) idMap.set(sourceId, targetId)
  const addedIds: string[] = []
  for (const r of plan.rows) {
    if (!idMap.has(String(r._id))) {
      const id = randomUUID()
      idMap.set(String(r._id), id)
      addedIds.push(id)
    }
  }
  const replaceIds = new Set([...plan.replaces.values()].map(t => String(t._id)))

  // Keep each replaced test's rows for rollback and Undo.
  const scriptsBefore = new Map(
    (await scriptRepo.findRowsByTestCaseIds(workspaceId, [...replaceIds])).map(s => [s.testCaseId, s]),
  )
  const targetSuites = await suiteRepo.listByWorkspace({ workspaceId, variantId: targetVariantId })
  const replaced: ReplacedRows[] = []
  for (const t of plan.replaces.values()) {
    const id = String(t._id)
    replaced.push({
      testCaseId: id,
      testCase: t as unknown as Record<string, unknown>,
      testScript: scriptsBefore.get(id) ?? null,
      dataBinding: await bindingRepo.findRowByTestCaseId(workspaceId, id),
      suiteIds: targetSuites.filter(s => s.testCaseIds.includes(id)).map(s => String(s._id)),
    })
  }

  // Suites: each source suite holding a copied test, matched on the target
  // by name, created when missing.
  const sourceSuites = await plan.source.suites()
  const copiedSourceIds = new Set(plan.rows.map(r => String(r._id)))
  const suitePlan = sourceSuites
    .map(s => ({ s, members: s.testCaseIds.filter(id => copiedSourceIds.has(id)) }))
    .filter(x => x.members.length > 0)
    .map(({ s, members }) => {
      const existing = targetSuites.find(t => t.name === s.name)
      return { s, members, targetId: existing ? String(existing._id) : randomUUID(), create: !existing }
    })

  // What the source adds before its tests, planned with the copy, so the
  // record holds their ids before anything is written. A copy between
  // variants adds nothing: a missing Set or login blocks it.
  const { additions } = plan

  const stillHeld = await copyRecords.fillCopyRecord(copyId, targetVariantId, {
    beforeVersion,
    addedTestCaseIds: addedIds,
    createdSuiteIds: suitePlan.filter(x => x.create).map(x => x.targetId),
    ...(additions ? { addedSetIds: additions.setIds, addedLoginIds: additions.loginIds } : {}),
    replaced,
  })
  // Lost the target before writing: so slow that it was counted as cut off
  // and put back. Nothing was written, and another copy may now hold it.
  if (!stillHeld) throw new CopyBlockedError([{ kind: 'copyGoing' }])
  onFilled()

  try {
    await additions?.write()
    await writeTheCopy(scope, plan, idMap, replaceIds, suitePlan)
    await copyRecords.markCopyFinished(copyId, new Date())
  } catch (err) {
    let rollbackError: unknown
    try {
      const record = await copyRecords.findCopyRecord(copyId, workspaceId)
      if (record) await putBack(record, new Set())
      await copyRecords.markCopyRolledBack(copyId)
    } catch (e) {
      rollbackError = e
      console.error(`[testCopy] rolling back copy ${copyId} failed:`, e)
    }
    throw new CopyRolledBackError(err, rollbackError)
  }

  // The copy as the person's change. The copy stands if this save fails;
  // the next save of the app picks it up.
  try {
    const after = await saveApplicationHistory(
      scope.application,
      `${scope.kind === 'import' ? 'Imported' : 'Copied'} from ${scope.source.name}`,
      person.author,
    )
    if (after.committed) await copyRecords.setCopyAfterVersion(copyId, after.version)
  } catch (err) {
    console.error(`[testCopy] saving history after copy ${copyId} failed:`, err)
  }

  return {
    copyId,
    added: addedIds.length,
    replaced: replaceIds.size,
    beforeVersion,
    addedTestCaseIds: addedIds,
    replacedTestCaseIds: [...replaceIds],
  }
}

async function writeTheCopy(
  scope: CopyScope,
  plan: CopyPlan,
  idMap: ReadonlyMap<string, string>,
  replaceIds: ReadonlySet<string>,
  suitePlan: Array<{ s: SuiteFile; members: string[]; targetId: string; create: boolean }>,
): Promise<void> {
  const { workspaceId } = scope
  const applicationId = String(scope.application._id)
  const targetVariantId = String(scope.target._id)

  // Rows to copy, with dependencies the copy can't map left out: an id
  // carried across as it is would point at a SOURCE row.
  const rows = plan.rows.map(r => ({
    ...(r as unknown as Record<string, unknown>),
    dependencies: (r.dependencies ?? []).map(String).filter(d => idMap.has(d)),
  }))
  const defaultPlan = await planRepo.ensure(workspaceId, applicationId, targetVariantId, `copy:${scope.source._id}`, DEFAULT_PLAN_NAME)
  const planIds = new Map<string, string>()
  for (const [sourceId, t] of plan.replaces) planIds.set(sourceId, t.planId)
  const copies = buildCopies(rows, String(defaultPlan._id), targetVariantId, applicationId, workspaceId, {
    idMap,
    planIds,
    recordSource: true,
  })

  // A replaced test keeps its own file, so its history stays on one path,
  // and its own link to a suggestion. A new test takes a file the target
  // doesn't use yet.
  const replacedById = new Map([...plan.replaces.values()].map(t => [String(t._id), t]))
  const takenFiles = new Set(plan.targetRows.map(t => t.file).filter((f): f is string => Boolean(f)))
  for (const copy of copies) {
    const target = replacedById.get(String(copy._id))
    if (target) {
      if (target.file) copy.file = target.file
      if (target.candidateTestId) copy.candidateTestId = target.candidateTestId
      continue
    }
    copy.file = freeFile(copy.file as string | undefined, takenFiles)
    if (copy.file) takenFiles.add(copy.file as string)
  }
  // Each copy signs in with the target's login for its role.
  await linkCopiesToLogins(copies, targetVariantId)
  await writeCopies(copies, replaceIds)

  // Scripts, pointed at the target test, then each test's Test Data link.
  const sourceScripts = new Map(
    (await plan.source.scriptsOf(plan.rows.map(r => String(r._id)))).map(s => [s.testCaseId, s]),
  )
  for (const r of plan.rows) {
    const sourceId = String(r._id)
    const targetId = idMap.get(sourceId)!
    const script = sourceScripts.get(sourceId)
    if (!script) {
      // The source test has no script yet, so neither does its copy.
      if (replaceIds.has(targetId)) await scriptRepo.deleteByTestCaseId(targetId, workspaceId)
      await bindingRepo.copyToTestCase({ workspaceId, source: null, targetTestCaseId: targetId, targetScriptId: '', targetSetId: null })
      continue
    }
    const scriptId = await scriptRepo.copyToTestCase({
      source: {
        name: String(script.name),
        hash: String(script.hash),
        generatedByModel: script.generatedByModel as string | undefined,
      },
      scriptCode: withoutSourceAddress(retargetScript(String(script.scriptCode), targetId), r, scope.source.baseUrl),
      workspaceId,
      applicationId,
      variantId: targetVariantId,
      testCaseId: targetId,
      createdByRunId: `copy:${scope.source._id}`,
    })
    await testCaseRepo.markScripted(targetId, scriptId)
    await bindingRepo.copyToTestCase({
      workspaceId,
      source: await plan.source.linkOf(sourceId),
      targetTestCaseId: targetId,
      targetScriptId: scriptId,
      targetSetId: plan.targetSetIds.get(sourceId) ?? null,
    })
  }

  // Suites, matched by name or created.
  for (const { s, members, targetId, create } of suitePlan) {
    const ids = members.map(id => idMap.get(id)!).filter(Boolean)
    const meta: Record<string, { stepLabel: string }> = {}
    for (const id of members) {
      const m = s.workflowMetadata[id]
      if (m && idMap.has(id)) meta[idMap.get(id)!] = { stepLabel: m.stepLabel }
    }
    if (create) {
      await suiteRepo.create({
        _id: targetId,
        workspaceId,
        applicationId,
        variantId: targetVariantId,
        name: s.name,
        description: s.description,
        testCaseIds: ids,
        isWorkflow: s.isWorkflow,
        onMemberFailure: s.onMemberFailure,
        workflowMetadata: meta,
      })
    } else {
      await suiteRepo.addMembers(targetId, workspaceId, ids, meta)
    }
  }

  // A copy carries its source's deleted-prerequisite notes, so it carries
  // the block they mean too (ADR 0041), as the plan copy does.
  await testCaseRepo.syncDeletedPrerequisiteBlocks(targetVariantId, copies.map(c => String(c._id)))
}

// ── Putting the target back ────────────────────────────────────────────

/**
 * Put the target back from a copy's record: each replaced test, script,
 * link and suite membership as it was, and the added tests removed. Tests
 * in `keep` are left as they are. Then the Sets and logins it added go,
 * except those a test still uses. Used by a failed copy's rollback (keeps
 * nothing) and by Undo (keeps what changed since).
 */
async function putBack(record: TestCopyRecord, keep: ReadonlySet<string>): Promise<{ restored: number; removed: number }> {
  const { workspaceId, targetVariantId } = record
  let restored = 0
  for (const r of record.replaced) {
    if (keep.has(r.testCaseId)) continue
    // The test's own earlier version, saved by the server: put back even
    // with a file a save now refuses, so Undo and rollback can't stop half way.
    await testCaseRepo.overwrite(r.testCaseId, r.testCase, { restoringSavedCopy: true })
    if (r.testScript) await scriptRepo.restoreRow(r.testScript)
    else await scriptRepo.deleteByTestCaseId(r.testCaseId, workspaceId)
    await bindingRepo.restoreForTestCase(workspaceId, r.testCaseId, r.dataBinding)
    await suiteRepo.setMembershipInVariant({ workspaceId, variantId: targetVariantId, testCaseId: r.testCaseId, suiteIds: r.suiteIds })
    restored += 1
  }
  const remove = record.addedTestCaseIds.filter(id => !keep.has(id))
  await bindingRepo.deleteByTestCaseIds(workspaceId, remove)
  const removed = await testCaseRepo.deleteByIds(remove, workspaceId, { syncGit: false })
  await suiteRepo.deleteEmpty(record.createdSuiteIds, workspaceId)
  await removeUnusedAdditions(record)
  return { restored, removed }
}

/**
 * Remove the Sets and logins a copy added that nothing uses once its tests
 * are put back: no test's link reads the Set, and no test on the target
 * signs in with the login. One that a kept test, or any other test, uses
 * stays, since removing it would break that test. A Set or login never
 * written, because the copy stopped first, is not there to remove. A
 * removed Set's uploaded files go with it.
 */
async function removeUnusedAdditions(record: TestCopyRecord): Promise<void> {
  const { workspaceId, targetVariantId } = record
  let orgId: string | null | undefined
  for (const setId of record.addedSetIds) {
    if ((await bindingRepo.listForSet(workspaceId, setId)).length > 0) continue
    await setRepo.deleteTestDataSet(workspaceId, setId)
    // Then its uploaded files, as deleting a Set does: they can hold
    // secrets. A failure is only logged, since the Set is already gone and
    // the daily unused-file cleanup deletes the files of a Set that no
    // longer exists.
    try {
      orgId ??= await getOrgIdForWorkspace(workspaceId)
      if (orgId) await discardFilesIfSetDeleted(workspaceId, orgId, setId)
    } catch (err) {
      console.warn(`[testCopy] deleting the files of set ${setId} failed, left for the daily cleanup: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  const logins = await findLoginNamesByIds(workspaceId, targetVariantId, record.addedLoginIds)
  if (logins.length === 0) return
  const use = await testCaseRepo.countLoginUse(targetVariantId, logins)
  const unused = logins.filter(l => {
    const u = use.get(l.id)
    return !u || u.tests + u.signInSteps === 0
  })
  await removeLogins(workspaceId, targetVariantId, unused.map(l => l.id))
}

/**
 * Put back every copy that was cut off partway: its process ended, or its
 * own rollback failed. Each is rolled back from its record, which is what
 * the record exists for, and marked `rolledBack`. A copy that fails to roll
 * back stays `copying` and is tried again next time. Runs at startup for
 * every variant, and before each copy for its target. Returns how many
 * were put back.
 */
export async function recoverUnfinishedCopies(targetVariantId?: string): Promise<number> {
  let recovered = 0
  for (const record of await copyRecords.findUnfinishedCopies(targetVariantId)) {
    try {
      if (record.status === 'undoing') {
        // An Undo cut off partway: finish it, leaving the tests it chose to
        // leave before it started.
        await putBack(record, new Set(record.undoKeptTestCaseIds ?? []))
        await copyRecords.markCopyUndone(record._id)
      } else {
        await putBack(record, new Set())
        await copyRecords.markCopyRolledBack(record._id)
      }
      recovered += 1
    } catch (err) {
      console.error(`[testCopy] finishing cut-off copy ${record._id} failed; trying again next time:`, err)
    }
  }
  return recovered
}

export interface UndoResult {
  /** `import` when it undid an import from an export. */
  kind?: 'import'
  restored: number
  removed: number
  /** Tests changed since the copy, which Undo left as they are. */
  kept: Array<{ id: string; name: string }>
  sourceVariantId: string
  targetVariantId: string
  restoredTestCaseIds: string[]
  removedTestCaseIds: string[]
}

/**
 * Undo a copy: put back each replaced test and remove each added one,
 * leaving any test changed since the copy, and any added test such a test
 * still needs. Throws {@link CopyNotUndoableError}.
 */
export async function undoCopy(
  copyId: string,
  workspaceId: string,
  person: { userId: string; author: CommitAuthor },
  /** Whether the person may remove Test Data Sets and logins. An Undo of
   * an import that added any is refused without it. */
  opts: { mayRemoveTestData?: boolean } = {},
): Promise<UndoResult> {
  const record = await copyRecords.findCopyRecord(copyId, workspaceId)
  if (!record) throw new CopyNotUndoableError('notFound')
  const addsTestData = record.addedSetIds.length > 0 || record.addedLoginIds.length > 0
  if (addsTestData && opts.mayRemoveTestData === false) throw new CopyNotUndoableError('notAllowed')
  const [application, source] = await Promise.all([
    applicationRepo.findOneByIdInWorkspace(record.applicationId, workspaceId),
    variantRepo.findOneByIdInWorkspace(record.sourceVariantId, workspaceId),
  ])
  if (!application) throw new CopyNotUndoableError('notFound')
  if (record.status !== 'copied' || !record.finishedAt) throw new CopyNotUndoableError('notCopied')
  if (await runRepo.countActiveByVariant(record.targetVariantId, workspaceId) > 0) {
    throw new CopyNotUndoableError('runGoing')
  }

  // Changed since: the test, its script or its Test Data link written
  // after the copy ended. A test deleted since counts as changed. A change
  // of suite membership alone doesn't count.
  const ids = [...record.replaced.map(r => r.testCaseId), ...record.addedTestCaseIds]
  const [now, scripts, links] = await Promise.all([
    testCaseRepo.findByIds(ids),
    scriptRepo.findRowsByTestCaseIds(workspaceId, ids),
    bindingRepo.findRowsByTestCaseIds(workspaceId, ids),
  ])
  const nowById = byId(now)
  const finished = record.finishedAt.getTime()
  const keep = new Set<string>()
  for (const id of ids) {
    const row = nowById.get(id)
    if (!row) { keep.add(id); continue }
    if (new Date(row.updatedAt).getTime() > finished) keep.add(id)
  }
  for (const row of [...scripts, ...links]) {
    const at = new Date(row.updatedAt as string | Date).getTime()
    if (at > finished) keep.add(String(row.testCaseId))
  }
  // An added test a kept test still needs stays too.
  const added = new Set(record.addedTestCaseIds)
  let grew = true
  while (grew) {
    grew = false
    for (const id of keep) {
      for (const dep of nowById.get(id)?.dependencies ?? []) {
        if (added.has(String(dep)) && !keep.has(String(dep))) { keep.add(String(dep)); grew = true }
      }
    }
  }

  // The tests to leave are saved with the claim, before anything is put
  // back, so an Undo cut off partway finishes the same way later.
  const claim = await copyRecords.claimCopyForUndo(
    copyId, workspaceId, record.targetVariantId, person.userId, new Date(), [...keep],
  )
  if (claim === 'busy') throw new CopyNotUndoableError('copyGoing')
  if (claim === 'notCopied') throw new CopyNotUndoableError('notCopied')
  let restored: number
  let removed: number
  try {
    ({ restored, removed } = await putBack(record, keep))
    await copyRecords.markCopyUndone(copyId)
  } catch (err) {
    throw new CopyUndoInterruptedError(err)
  }

  try {
    await saveApplicationHistory(
      { _id: String(application._id), name: application.name, workspaceId: application.workspaceId },
      record.kind === 'import'
        ? `Undid the import from ${record.sourceName ?? 'an export'}`
        : `Undid the copy from ${source?.name ?? 'another variant'}`,
      person.author,
    )
  } catch (err) {
    console.error('[testCopy] saving history after undoing copy %s failed:', copyId, err)
  }

  return {
    ...(record.kind ? { kind: record.kind } : {}),
    restored,
    removed,
    kept: [...keep].filter(id => nowById.has(id)).map(id => ({ id, name: nowById.get(id)!.name })),
    sourceVariantId: record.sourceVariantId,
    targetVariantId: record.targetVariantId,
    restoredTestCaseIds: record.replaced.map(r => r.testCaseId).filter(id => !keep.has(id)),
    removedTestCaseIds: record.addedTestCaseIds.filter(id => !keep.has(id)),
  }
}

/** The kept copies and imports that saved these history versions, so the
 * History panel can offer to undo them on their entries. */
export async function copiesForHistory(
  workspaceId: string,
  applicationId: string,
  versions: readonly string[],
): Promise<Map<string, { copyId: string; undoable: boolean; kind: 'copy' | 'import' }>> {
  const found = await copyRecords.findCopiesByAfterVersion(workspaceId, applicationId, versions)
  return new Map(found.map(c => [
    String(c.afterVersion),
    { copyId: String(c._id), undoable: c.status === 'copied', kind: c.kind === 'import' ? 'import' : 'copy' },
  ]))
}
