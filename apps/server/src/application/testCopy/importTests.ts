/**
 * Import a variant's tests from an export: the locked zip Export Tests
 * makes, on this install or another one.
 *
 * **What an import does.** It unlocks the zip with its passphrase and reads
 * it with the format's own readers (`openExport`, `parseTestCase`,
 * `parseTestDataSet`, `parseLogins`, `parseSuites`). Then it runs the copy
 * engine with the export as its source (`CopySource`), so an import keeps
 * every rule a copy between variants has: the same matching, the same
 * blocks, one record written before any change, rollback and Undo. On top
 * of a copy, its source adds what the target lacks:
 *   - A Test Data Set the target has no copy of comes in with its rows, its
 *     uploaded files and its secrets. A Set the target has, matched by the
 *     origin the export names, is left exactly as it is, since its values
 *     are for the target's environment.
 *   - A role the target has no login for comes in as a login of its own,
 *     with its sign-in page moved to the target's address. Logins already on
 *     the target are left exactly as they are.
 *
 * **Holding back, not refusing.** A test that can't come in is held back
 * with its reason, and so is every test that needs it, unless the target
 * already has a matching test to stand in for it. The rest come in. A test
 * is held back when its file can't be read, it holds a value this
 * install's test model refuses (an export from a newer OttoTester), its
 * script or Test Data Set is missing from the export, or the target's Set
 * lacks a column it reads. A field this install doesn't know is skipped.
 *
 * **Why it lives here.** `application/testCopy/` owns copying tests between
 * variants and importing Test Data. This is the same work from a zip, and
 * the upload handling is too much to add to `copyTests.ts`.
 */
import { createHash, randomUUID } from 'crypto'
import type { TestCaseRow } from '@server/db/models/TestCase.js'
import type { ITestDataSet } from '@server/db/models/TestDataSet.js'
import type { ICredential } from '@server/db/models/TestData.js'
import type { IVariant } from '@server/db/models/Variant.js'
import { findCredentialForRole, normalizeRole } from '@server/db/normalizeRole.js'
import { testCaseRepo, isSignInStep, upgradeForNewWrite } from '@server/domain/testCases/index.js'
import { isUnsafeSpecFile } from '@server/db/models/reservedSpecFile.js'
import { hashTestScript } from '@server/domain/testScripts/scriptRepository.js'
import { copySetToVariant, findCopyOfOriginal, findRefusedSetOf } from '@server/domain/testDataSets/index.js'
import { applyLoginCopy, planLoginCopy, type LoginCopyPlan } from '@server/domain/credentials/index.js'
import {
  EXPORT_MANIFEST_NAME,
  LOGINS_FILE_NAME,
  NotAnExportError,
  SUITES_FILE_NAME,
  listZipEntries,
  openExport,
} from '@server/infrastructure/git/repoArchive.js'
import { looksLikePlaywrightSuite } from '@server/infrastructure/playwright/suiteReader.js'
import {
  EXPORT_FORMAT_VERSION,
  TestFileError,
  parseExportManifest,
  parseLogins,
  parseSuites,
  parseTestCase,
  parseTestDataSet,
  type ExportManifest,
  type ParsedTestDataSet,
  type SuiteFile,
  type TestCaseDataLink,
} from '@server/infrastructure/git/serializers.js'
import { getSharedSetFileStore, type SharedSetFileStore } from '@server/infrastructure/runArtifacts/index.js'
import type { CommitAuthor } from '@server/infrastructure/git/gitClient.js'
import {
  columnsReadBy,
  copyTests,
  matchToTarget,
  previewCopy,
  type CopyPreview,
  type CopyResult,
  type CopyScope,
  type CopySource,
  type TargetSetChoice,
} from './copyTests.js'

// ── Limits ─────────────────────────────────────────────────────────────

const MB = 1024 * 1024
const DEFAULT_MAX_PACKED_MB = 200
const DEFAULT_MAX_UNPACKED_MB = 200

/** A size setting in megabytes, or its default when unset, not a number,
 * or not above zero. */
function megabytes(name: string, fallback: number): number {
  const n = Number(process.env[name])
  return (Number.isFinite(n) && n > 0 ? n : fallback) * MB
}

/** The largest export an import takes (`MAX_TEST_IMPORT_MB`), and the most
 * it may unpack to (`MAX_TEST_IMPORT_UNPACKED_MB`), in bytes. Read on each
 * call, so a changed setting needs no restart of anything but the server. */
export function importLimits(): { maxPackedBytes: number; maxUnpackedBytes: number } {
  return {
    maxPackedBytes: megabytes('MAX_TEST_IMPORT_MB', DEFAULT_MAX_PACKED_MB),
    maxUnpackedBytes: megabytes('MAX_TEST_IMPORT_UNPACKED_MB', DEFAULT_MAX_UNPACKED_MB),
  }
}

/** A zip that unlocked but isn't Export Tests' export of one variant. */
export class NotATestsExportError extends Error {}

// The zip reader's refusals, for a route to answer without reaching below
// this module.
export { ExportTooLargeError, LockedZipError, NotAnExportError, WrongPassphraseError } from '@server/infrastructure/git/repoArchive.js'

/** What Import Tests says about a zip of a team's Playwright tests, which
 * isn't an export. Those come in on the Proposed tab, as proposed tests. */
export const PLAYWRIGHT_TESTS_NOT_AN_EXPORT =
  'This zip has Playwright tests, not an OttoTester export. To turn them into proposed tests, use Add existing tests on the Proposed tab.'

/**
 * Whether a zip holds a team's Playwright tests rather than an export:
 * no `export.json`, and a config or a file named like a test. From its
 * list of files alone, so it needs no passphrase. A file that isn't a zip
 * is neither.
 */
export async function isPlaywrightTestsZip(zip: Uint8Array): Promise<boolean> {
  let names: string[]
  try {
    ;({ names } = await listZipEntries(zip))
  } catch (err) {
    if (err instanceof NotAnExportError) return false
    throw err
  }
  return !names.includes(EXPORT_MANIFEST_NAME) && looksLikePlaywrightSuite(names)
}

// ── Reading the export ─────────────────────────────────────────────────

interface ExportedTest {
  /** The test's fields as the file holds them, with its export id. */
  row: Record<string, unknown> & { _id: string; name: string }
  link: TestCaseDataLink | null
  script: string | null
}

interface ExportedSet {
  set: ParsedTestDataSet
  /** Each uploaded file's bytes, by its path in the Set's folder. */
  bytes: Map<string, Buffer>
  /** On a Set made from a form schema, the form's own files, by their path
   * in the Set's folder. */
  formFiles: Map<string, string>
  /** Why the Set can't be added: a file it names is missing from the
   * export, or isn't what the export says it is. The tests that read it
   * are held back, not the import. */
  problem?: string
}

interface ExportContents {
  manifest: ExportManifest & { variant: NonNullable<ExportManifest['variant']> }
  tests: ExportedTest[]
  /** Test files that couldn't be read, by their path. */
  unreadableTests: string[]
  /** Sets by their export id. A Set whose files can't be read is absent. */
  sets: Map<string, ExportedSet>
  logins: ICredential[]
  suites: SuiteFile[]
}

const text = (b: Buffer) => b.toString('utf8')

/**
 * Unlock and read an export. Throws `WrongPassphraseError`,
 * `NotAnExportError` or `ExportTooLargeError` from the zip reader, and
 * {@link NotATestsExportError} for a zip that isn't one variant's export.
 */
async function readExport(zip: Uint8Array, passphrase: string | undefined, maxUnpackedBytes: number): Promise<ExportContents> {
  const files = await openExport(zip, passphrase, { maxUnpackedBytes })
  const manifestFile = files.get(EXPORT_MANIFEST_NAME)
  if (!manifestFile) throw new NotAnExportError()
  let manifest: ExportManifest
  try {
    manifest = parseExportManifest(text(manifestFile))
  } catch {
    throw new NotAnExportError()
  }
  if (!manifest.variant) {
    throw new NotATestsExportError(
      "This is a download of a whole application, not an export of one variant's tests. On the Tests page, use Export Tests, then import that.",
    )
  }
  const variantId = manifest.variant.id

  const casesDir = `tests/_cases/${variantId}/`
  const tests: ExportedTest[] = []
  const unreadableTests: string[] = []
  for (const [name, body] of files) {
    if (!name.startsWith(casesDir) || !name.endsWith('.yaml')) continue
    try {
      const parsed = parseTestCase(text(body))
      const spec = files.get(name.slice(0, -'.yaml'.length) + '.spec.ts')
      tests.push({ row: parsed.testCase, link: parsed.dataLink, script: spec ? text(spec) : null })
    } catch (err) {
      if (!(err instanceof TestFileError)) throw err
      unreadableTests.push(name.slice(casesDir.length))
    }
  }

  const setsDir = `tests/_sets/${variantId}/`
  const sets = new Map<string, ExportedSet>()
  for (const [name, body] of files) {
    if (!name.startsWith(setsDir) || !name.endsWith('/settings.yaml')) continue
    const dir = name.slice(0, -'/settings.yaml'.length)
    const csv = files.get(`${dir}/data.csv`)
    if (!csv) continue
    try {
      const set = parseTestDataSet(text(csv), text(body))
      const bytes = new Map<string, Buffer>()
      const formFiles = new Map<string, string>()
      for (const f of set.formSchema?.files ?? []) {
        const b = files.get(`${dir}/${f.path}`)
        if (b) formFiles.set(f.path, text(b))
      }
      let problem: string | undefined
      for (const f of set.files) {
        const b = files.get(`${dir}/${f.path}`)
        if (!b) problem ??= `A file of its Test Data Set "${set.name}" is missing from the export.`
        else if (createHash('sha256').update(b).digest('hex') !== f.ref.sha256) {
          problem ??= `A file of its Test Data Set "${set.name}" doesn't match what the export says it is.`
        } else bytes.set(f.path, b)
      }
      sets.set(set.id, { set, bytes, formFiles, ...(problem ? { problem } : {}) })
    } catch (err) {
      if (!(err instanceof TestFileError)) throw err
    }
  }

  // Logins and suites are read whole: a file that can't be read refuses
  // the export, since leaving its logins or suites out would change what
  // every test does.
  const readWhole = <T>(file: Buffer | undefined, what: string, parse: (t: string) => T, none: T): T => {
    if (!file) return none
    try {
      return parse(text(file))
    } catch (err) {
      if (err instanceof TestFileError) throw new NotATestsExportError(`This export's ${what} can't be read, so nothing was imported.`)
      throw err
    }
  }
  return {
    manifest: manifest as ExportContents['manifest'],
    tests,
    unreadableTests,
    sets,
    logins: readWhole(files.get(LOGINS_FILE_NAME), 'list of logins', t => parseLogins(t).logins, []),
    // An export made before suites were written has none.
    suites: readWhole(files.get(SUITES_FILE_NAME), 'list of suites', parseSuites, []),
  }
}

// ── Working out the import ─────────────────────────────────────────────

export interface ImportTarget {
  workspaceId: string
  /** The organization's id, which uploaded files are stored under. */
  orgId: string
  actorUserId: string
  application: { _id: string; name: string; workspaceId: string }
  target: Pick<IVariant, '_id' | 'name' | 'status' | 'baseUrl'>
}

/** A test the import leaves out, and why, in words for the summary. */
export interface HeldBackTest {
  name: string
  reason: string
}

/** What an import would do: a copy's preview, plus what is particular to
 * an import. */
export interface ImportPreview extends CopyPreview {
  export: {
    applicationName: string
    variantName: string
    exportedAt: string
    /** Made by an OttoTester whose format is newer than this install's.
     * What this install doesn't know is left out. */
    madeByNewer: boolean
  }
  heldBack: HeldBackTest[]
  /** Test Data Sets by name: added to the target, or the target's own kept. */
  sets: { added: string[]; kept: string[] }
  /** Roles: given a login of their own, or the target's own kept. */
  logins: { added: string[]; kept: string[] }
}

export interface ImportResult extends CopyResult {
  heldBack: HeldBackTest[]
  addedSetIds: string[]
  addedLoginIds: string[]
}

/** The target's Set for each exported Set, by export id: the one it has
 * for the same origin, or, for a Set made from a form, its own Set for
 * that form, as a copy matches; else null. */
async function targetSets(
  workspaceId: string,
  targetVariantId: string,
  sets: ReadonlyMap<string, ExportedSet>,
): Promise<Map<string, ITestDataSet | null>> {
  const found = new Map<string, ITestDataSet | null>()
  for (const [id, { set }] of sets) {
    found.set(id, await findCopyOfOriginal(workspaceId, set.originId, targetVariantId, set.formSchema?.formId))
  }
  // A Set of rows a form should refuse with no copy there stands for the
  // rows to refuse of its main Set's match, when that Set has some.
  for (const [id, { set }] of sets) {
    const main = set.refusedRowsOf ? found.get(set.refusedRowsOf) : null
    if (!found.get(id) && main) found.set(id, await findRefusedSetOf(workspaceId, String(main._id)))
  }
  return found
}

/** The words for a field a refused value is in. */
function fieldInWords(path: string): string {
  const top = path.split('.')[0]!
  const words: Record<string, string> = { mcpSteps: 'its steps', cleanupSteps: 'its clean-up steps', plannedDataFields: 'its Test Data' }
  return words[top] ?? `its ${top}`
}

/**
 * Work out which tests come in, and why each other one is held back.
 * `rows` are the readable tests with their stored fields filled in. A test
 * is held back for a problem of its own, then for needing a held-back test
 * the target has no match for. Returns the held-back tests, and the target
 * test standing in for each held-back one that has a match.
 */
function holdBack(
  rows: ReadonlyArray<{ row: TestCaseRow; problem: string | null }>,
  targetRows: readonly TestCaseRow[],
): { held: Map<string, string>; standIns: Map<string, string> } {
  const byId = new Map(rows.map(r => [String(r.row._id), r.row]))
  const held = new Map<string, string>()
  for (const { row, problem } of rows) if (problem) held.set(String(row._id), problem)

  // A held-back test the target already has is matched the way a copy
  // matches: a sign-in helper by its role, any other test by origin or name.
  const targetHelperByRole = new Map<string, string>()
  for (const t of targetRows) if (isSignInStep(t)) targetHelperByRole.set(normalizeRole(t.role), String(t._id))
  const otherTargets = targetRows.filter(t => !isSignInStep(t))
  const standInFor = (id: string): string | undefined => {
    const row = byId.get(id)
    if (!row) return undefined
    if (isSignInStep(row)) return targetHelperByRole.get(normalizeRole(row.role))
    const match = matchToTarget([row], otherTargets)
    return match.replaces.get(id) ? String(match.replaces.get(id)!._id) : undefined
  }

  const standIns = new Map<string, string>()
  let grew = true
  while (grew) {
    grew = false
    for (const { row } of rows) {
      const id = String(row._id)
      if (held.has(id)) continue
      for (const dep of (row.dependencies ?? []).map(String)) {
        const depRow = byId.get(dep)
        if (depRow && !held.has(dep)) continue
        const standIn = standIns.get(dep) ?? standInFor(dep)
        if (standIn) {
          standIns.set(dep, standIn)
          continue
        }
        held.set(id, depRow
          ? `It needs "${depRow.name}", which is held back.`
          : 'It needs a test that is missing from the export.')
        grew = true
        break
      }
    }
  }
  return { held, standIns }
}

/** A Set read from an export, as the stored shape a copy is made from. A
 * Set made from a form keeps its form, with the form's files. A Set of rows
 * a form should refuse names `mainSetId`, the target's Set it belongs to as
 * this import matched or adds it, since the export's own id for its main
 * Set can name a Set of another install. */
function storedShape(exported: ExportedSet, ctx: { workspaceId: string; variantId: string; actorUserId: string; mainSetId?: string }): ITestDataSet {
  const { set } = exported
  const form = set.formSchema
  return {
    _id: set.id,
    workspaceId: ctx.workspaceId,
    variantId: ctx.variantId,
    name: set.name,
    createdBy: ctx.actorUserId,
    ...(set.originId !== set.id ? { copiedFromSetId: set.originId } : {}),
    ...(set.refusedRowsOf ? { refusedRowsOf: ctx.mainSetId ?? set.refusedRowsOf } : {}),
    columns: set.columns,
    rows: set.rows.map(r => ({ ...r, consumed: false })),
    ...(form ? {
      formSchema: {
        ...(form.formId !== undefined ? { formId: form.formId } : {}),
        ...(form.name !== undefined ? { name: form.name } : {}),
        ...(form.version !== undefined ? { version: form.version } : {}),
        fieldIdPattern: form.fieldIdPattern,
        sourceFiles: form.files.flatMap(f => exported.formFiles.has(f.path) ? [{ name: f.name, text: exported.formFiles.get(f.path)! }] : []),
        importedAt: new Date(form.importedAt || Date.now()),
        importedByUserId: form.importedByUserId,
      },
    } : {}),
  } as unknown as ITestDataSet
}

/** One import, read and worked out against its target: its summary, and
 * the import itself. */
export interface OpenedImport {
  /** Which export this is, as its `export.json` says. */
  about: {
    application: { id: string; name: string }
    variant: { id: string; name: string }
    exportedAt: string
    ottotesterVersion: string
  }
  preview(): Promise<ImportPreview>
  run(person: { userId: string; author: CommitAuthor }, copyId?: string): Promise<ImportResult>
}

/**
 * Unlock and read an export, and work out what importing it into `target`
 * would do. Throws the zip reader's errors, and
 * {@link NotATestsExportError}. Changes nothing.
 */
export async function openImport(
  input: ImportTarget & { zip: Uint8Array; passphrase?: string },
  deps: { store?: SharedSetFileStore } = {},
): Promise<OpenedImport> {
  const store = deps.store ?? getSharedSetFileStore()
  const contents = await readExport(input.zip, input.passphrase, importLimits().maxUnpackedBytes)
  const { manifest } = contents
  const { workspaceId } = input
  const targetVariantId = String(input.target._id)
  const sourceVariantId = manifest.variant.id
  const targetRows = await testCaseRepo.findAllByVariant(targetVariantId, workspaceId)
  const matchedSets = await targetSets(workspaceId, targetVariantId, contents.sets)

  // Each test's stored fields, and its own problem, if any.
  const checked = contents.tests.map(t => {
    const fields: Record<string, unknown> = {
      ...t.row,
      workspaceId,
      applicationId: manifest.application.id,
      variantId: sourceVariantId,
      planId: `export:${sourceVariantId}`,
    }
    // An older test's fields are brought up to date first, as a copy does,
    // so the check below refuses only what this install can't read.
    upgradeForNewWrite(fields, t.row._id)
    const row = fields as unknown as TestCaseRow
    let problem: string | null = null
    const refused = testCaseRepo.fieldRefused(row as unknown as Record<string, unknown>)
    // Asked first: the field check below refuses this file too, but would
    // say a newer OttoTester made it.
    if (isUnsafeSpecFile(row.file)) problem = 'Its file is outside the tests folder.'
    else if (refused) problem = `It holds a value this install can't read, in ${fieldInWords(refused)}. A newer OttoTester made it.`
    else if (row.status === 'scripted' && t.script === null) problem = 'Its script is missing from the export.'
    else if (t.link?.setId) {
      const exported = contents.sets.get(t.link.setId)
      const onTarget = matchedSets.get(t.link.setId)
      if (!exported) problem = 'Its Test Data Set is missing from the export.'
      else if (onTarget) {
        const names = new Set(onTarget.columns.map(c => c.name))
        const lacking = columnsReadBy(t.link as unknown as Record<string, unknown>).find(c => !names.has(c))
        if (lacking) problem = `The Test Data Set "${onTarget.name}" on ${input.target.name} has no column "${lacking}".`
      } else if (exported.problem) problem = exported.problem
    }
    return { row, problem, test: t }
  })
  const { held, standIns } = holdBack(checked, targetRows)
  const heldBack: HeldBackTest[] = [
    ...contents.unreadableTests.map(file => ({ name: file, reason: "Its file can't be read." })),
    ...checked.filter(c => held.has(String(c.row._id))).map(c => ({ name: c.row.name, reason: held.get(String(c.row._id))! })),
  ]
  const coming = checked.filter(c => !held.has(String(c.row._id)))
  const comingById = new Map(coming.map(c => [String(c.row._id), c]))

  // The Sets the coming tests read: the target's own, or new ones, whose
  // ids are chosen now so the record can hold them before any write.
  const setIdsRead = new Set(coming.map(c => c.test.link?.setId).filter((id): id is string => !!id))
  // A Set of rows a form should refuse comes with its main Set, so it is
  // read as rows to refuse on the target too, never as plain rows.
  for (const id of [...setIdsRead]) {
    const main = contents.sets.get(id)?.set.refusedRowsOf
    if (main && contents.sets.has(main)) setIdsRead.add(main)
  }
  const newSetIds = new Map<string, string>()
  // Sets of rows a form should refuse go last, so each finds the copy of
  // its main Set when that is added too.
  const refusedLast = [...setIdsRead].sort((a, b) =>
    Number(!!contents.sets.get(a)?.set.refusedRowsOf) - Number(!!contents.sets.get(b)?.set.refusedRowsOf))
  for (const id of refusedLast) if (!matchedSets.get(id)) newSetIds.set(id, randomUUID())
  const keptSetNames = [...setIdsRead].filter(id => matchedSets.get(id)).map(id => matchedSets.get(id)!.name)

  // Logins, planned again for each plan, with each new login's id kept.
  const newLoginIds = new Map<string, string>()
  const planLogins = () => planLoginCopy({
    workspaceId,
    targetVariantId,
    sourceLogins: contents.logins,
    sourceAddress: manifest.variant.address,
    targetAddress: input.target.baseUrl,
    keepTargetLogins: true,
    newIds: newLoginIds,
  })
  let loginPlan: LoginCopyPlan | null = null

  const source: CopySource = {
    tests: async () => coming.map(c => c.row),
    hasLoginFor: async role => !!findCredentialForRole(contents.logins, role),
    linkOf: async id => {
      const link = comingById.get(id)?.test.link
      return link ? { ...link } : null
    },
    targetSetFor: async (setId): Promise<TargetSetChoice> => {
      const exported = contents.sets.get(setId)
      const onTarget = matchedSets.get(setId)
      if (onTarget) return { targetSetId: String(onTarget._id), setName: onTarget.name, withoutVariant: !onTarget.variantId }
      const id = newSetIds.get(setId)
      return { targetSetId: id ?? null, setName: exported?.set.name ?? 'a missing set', withoutVariant: false, ...(id ? { added: true } : {}) }
    },
    scriptsOf: async ids => ids.flatMap(id => {
      const c = comingById.get(id)
      if (!c || c.test.script === null) return []
      return [{ testCaseId: id, name: c.row.name, hash: hashTestScript(c.row.name, []), scriptCode: c.test.script }]
    }),
    suites: async () => contents.suites,
    standIns: async () => standIns,
    additions: async () => {
      loginPlan = await planLogins()
      const recordedLoginIds = loginPlan.addedIds
      return {
        setIds: [...newSetIds.values()],
        loginIds: recordedLoginIds,
        loginRoles: loginPlan.copies.filter(c => c.kind === 'added').flatMap(c => c.copiedRoles),
        write: async () => {
          for (const [exportId, id] of newSetIds) {
            await addSet(contents.sets.get(exportId)!, id)
          }
          await applyLogins(recordedLoginIds)
        },
      }
    },
  }

  /** Add one Set under its chosen id, then its uploaded files. A Set made
   * meanwhile under another id, by a second import, would leave the tests
   * linked to one that doesn't exist, so the import stops and is put back. */
  async function addSet(exported: ExportedSet, id: string): Promise<void> {
    const main = exported.set.refusedRowsOf
    const mainSetId = main ? (matchedSets.get(main)?._id ?? newSetIds.get(main)) : undefined
    const made = await copySetToVariant({
      workspaceId,
      source: storedShape(exported, { workspaceId, variantId: sourceVariantId, actorUserId: input.actorUserId, ...(mainSetId ? { mainSetId: String(mainSetId) } : {}) }),
      sourceVariantId,
      target: { variantId: targetVariantId, applicationId: String(input.application._id) },
      actorUserId: input.actorUserId,
      id,
      keepExisting: true,
    })
    if (made.kind !== 'copied' || String(made.copy._id) !== id) {
      throw new Error(`The Test Data Set "${exported.set.name}" was added to ${input.target.name} meanwhile. Import again.`)
    }
    // Checked when the import was worked out, so a test reading a broken
    // Set was held back; checked again here before any byte is stored.
    for (const f of exported.set.files) {
      const body = exported.bytes.get(f.path)
      if (!body) throw new Error(`A file of the Test Data Set "${exported.set.name}" is missing from the export.`)
      if (createHash('sha256').update(body).digest('hex') !== f.ref.sha256) {
        throw new Error(`A file of the Test Data Set "${exported.set.name}" doesn't match what the export says it is.`)
      }
      await store.put(input.orgId, id, f.columnId, f.ref.sha256, f.ref.detectedMime || 'application/octet-stream', body)
    }
  }

  /** Save the login plan, planning again while the target's logins change.
   * A plan that would add any other logins than the ones recorded stops the
   * import before writing one: the record, the result, the audit row and
   * Undo all name exactly the logins added. */
  async function applyLogins(recorded: readonly string[]): Promise<void> {
    let plan = loginPlan ?? await planLogins()
    const same = (ids: readonly string[]) => ids.length === recorded.length && ids.every(id => recorded.includes(id))
    for (let attempt = 0; attempt < 5; attempt++) {
      if (!same(plan.addedIds)) {
        throw new Error(`The logins on ${input.target.name} changed during the import. Import again.`)
      }
      if (await applyLoginCopy(plan)) {
        loginPlan = plan
        return
      }
      plan = await planLogins()
    }
    throw new Error(`The logins on ${input.target.name} kept changing during the import. Import again.`)
  }

  const scope: CopyScope = {
    workspaceId,
    application: input.application,
    source: { _id: sourceVariantId, name: `${manifest.application.name} · ${manifest.variant.name}`, baseUrl: manifest.variant.address ?? '' },
    target: { _id: targetVariantId, name: input.target.name, status: input.target.status },
    replaceSignInHelpers: false,
    from: source,
    kind: 'import',
  }

  return {
    about: {
      application: manifest.application,
      variant: { id: manifest.variant.id, name: manifest.variant.name },
      exportedAt: manifest.exportedAt,
      ottotesterVersion: manifest.ottotesterVersion,
    },
    async preview() {
      const preview = await previewCopy(scope)
      const added = loginPlan?.copies.filter(c => c.kind === 'added') ?? []
      return {
        ...preview,
        export: {
          applicationName: manifest.application.name,
          variantName: manifest.variant.name,
          exportedAt: manifest.exportedAt,
          madeByNewer: manifest.formatVersion > EXPORT_FORMAT_VERSION,
        },
        heldBack,
        sets: {
          added: [...newSetIds.keys()].map(id => contents.sets.get(id)!.set.name),
          kept: keptSetNames,
        },
        logins: {
          added: added.flatMap(c => c.copiedRoles),
          kept: [...new Set((loginPlan?.copies ?? []).flatMap(c => c.keptRoles))],
        },
      }
    },
    async run(person, copyId) {
      const result = await copyTests(scope, person, copyId)
      return {
        ...result,
        heldBack,
        addedSetIds: [...newSetIds.values()],
        addedLoginIds: loginPlan?.addedIds ?? [],
      }
    },
  }
}
