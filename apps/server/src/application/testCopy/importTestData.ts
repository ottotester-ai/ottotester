/**
 * Import Test Data from another variant of the same app.
 *
 * Copies the other variant's own Test Data Sets, with their uploaded
 * files, and its credentials for the roles this variant lacks. The tester
 * then changes what differs, such as a password on hosted dev.
 *
 * Why `application/testCopy/`: this module is for copying between
 * variants of one app, which is a use case of this system that spans
 * several domain modules (sets, credentials, tests) and the file store.
 * Copying tests between variants lives here too. No existing module owned
 * it: `domain/testDataSets` and `domain/credentials` each own one record,
 * and the plan copy (`copyPlanCases`) copies plan rows only.
 *
 * An import keeps what finished. There is no rollback across sets,
 * credentials and files; instead every step is safe to run again. A set
 * is copied once per variant (a unique index on the copy), a credential
 * once (it is found again by id), and a file only when it is missing. So
 * an import that stopped partway is finished by importing again, and two
 * imports at once copy each thing once.
 */
import { buffer } from 'node:stream/consumers'

import {
  copySetToVariant,
  fileRefsOf,
  listOwnSetsForVariant,
  type CopySetResult,
  type IFileRef,
  type ITestDataSet,
} from '@server/domain/testDataSets/index.js'
import {
  copyCredentialsToVariant,
  getCredentials,
  type CredentialCopy,
} from '@server/domain/credentials/index.js'
import { testCaseRepo } from '@server/domain/testCases/index.js'
import {
  getSharedSetFileStore,
  type SharedSetFileStore,
} from '@server/infrastructure/runArtifacts/index.js'
import {
  auditRepo,
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
} from '@server/infrastructure/audit/index.js'

/** One side of an import: a variant of the app. */
export interface ImportVariant {
  _id: string
  name: string
  applicationId: string
  baseUrl?: string
}

export interface ImportTestDataInput {
  workspaceId: string
  /** Uploaded files are stored under the organization's id. */
  orgId: string
  source: ImportVariant
  target: ImportVariant
  actorUserId: string
  /** False for a member who may change Test Data but not credentials:
   * only the sets are copied. */
  copyCredentials: boolean
}

/** What happened to one of the source's sets. */
export interface ImportedSet {
  sourceSetId: string
  copySetId: string
  name: string
  kind: CopySetResult['kind']
  /** Columns the variant's copy gained, for `columnsAdded`. */
  addedColumns: string[]
}

export interface ImportTestDataResult {
  /** Every source set whose copy was saved or checked, in order, entered
   * as soon as its copy is saved, so an import that stops while storing
   * the files still reports the set it saved. */
  sets: ImportedSet[]
  /** How many of `sets` also have every file stored. */
  setsFinished: number
  /** How many sets the source has, so a stop can say "2 of 3". */
  setCount: number
  /** Each source credential that has a role. Empty when credentials were
   * skipped. */
  credentials: CredentialCopy[]
  /** True when credentials were left out for lack of permission. */
  credentialsSkipped: boolean
  /** Uploaded files copied, and ones that could not be because the
   * source no longer stores them. */
  filesCopied: number
  filesMissing: number
  /** Set when the import stopped partway: what it was doing, in words. */
  stoppedAt?: string
  /** The part it stopped in: copying sets and their files, copying the
   * credentials, or linking tests to them. */
  stoppedDuring?: ImportPart
}

type ImportPart = 'sets' | 'credentials' | 'linking'

/**
 * Run one import. Never throws for a failure partway: it stops there and
 * returns what finished, with `stoppedAt`, so the person can be told what
 * was copied and import again for the rest. The audit entry is written
 * either way.
 */
export async function importTestData(
  input: ImportTestDataInput,
  deps: { store?: SharedSetFileStore } = {},
): Promise<ImportTestDataResult> {
  const store = deps.store ?? getSharedSetFileStore()
  const result: ImportTestDataResult = {
    sets: [],
    setsFinished: 0,
    setCount: 0,
    credentials: [],
    credentialsSkipped: !input.copyCredentials,
    filesCopied: 0,
    filesMissing: 0,
  }
  let step = 'reading the sets'
  let part: ImportPart = 'sets'
  try {
    // Sets of rows a form should refuse go last, so each finds the copy of
    // its main Set made in this same import.
    const sources = (await listOwnSetsForVariant(input.workspaceId, input.source._id))
      .sort((a, b) => Number(!!a.refusedRowsOf) - Number(!!b.refusedRowsOf))
    result.setCount = sources.length
    for (const source of sources) {
      step = `copying the set "${source.name}"`
      const copied = await copySetToVariant({
        workspaceId: input.workspaceId,
        source,
        sourceVariantId: input.source._id,
        target: { variantId: input.target._id, applicationId: input.target.applicationId },
        actorUserId: input.actorUserId,
      })
      // Entered now, not after the files: the copy is saved, and a stop
      // while storing its files must still show it in the audit entry.
      result.sets.push({
        sourceSetId: String(source._id),
        copySetId: String(copied.copy._id),
        name: source.name,
        kind: copied.kind,
        addedColumns: copied.kind === 'columnsAdded' ? copied.columns : [],
      })
      step = `copying the files of "${source.name}"`
      const files = await storeCopiedFiles(store, input.orgId, source, copied.copy)
      result.filesCopied += files.copied
      result.filesMissing += files.missing
      result.setsFinished += 1
    }
    if (input.copyCredentials) {
      step = 'copying the credentials'
      part = 'credentials'
      // One write saves every credential change, so they are all in the
      // result or none are.
      result.credentials = await copyCredentialsToVariant({
        workspaceId: input.workspaceId,
        sourceVariantId: input.source._id,
        targetVariantId: input.target._id,
        sourceAddress: input.source.baseUrl,
        targetAddress: input.target.baseUrl,
      })
      // Tests whose role matched no credential are linked as soon as one
      // with that role exists, as a save of credentials does. On every
      // import, not only one that added credentials: an import that stopped
      // after saving them and before linking finishes here. The linker
      // touches only tests that are still unlinked.
      step = 'linking tests to the credentials'
      part = 'linking'
      await testCaseRepo.linkUnlinkedToLogins(input.target._id, await getCredentials(input.target._id))
    }
  } catch (err) {
    console.error(`[testData] import into variant ${input.target._id} stopped while ${step}:`, err)
    result.stoppedAt = step
    result.stoppedDuring = part
  }
  await recordImport(input, result)
  return result
}

/**
 * Store each uploaded file a copy holds that came from its source, under
 * the copy's own key, unless it is already there. Called after the copy
 * is saved, never before: the daily file cleanup deletes the files of a
 * set that does not exist, whatever their age. Checking every file on
 * every import is what finishes an import that stopped between saving a
 * set and storing its files. A file uploaded on the copy itself is
 * already stored under the copy's key, so it is left alone.
 */
async function storeCopiedFiles(
  store: SharedSetFileStore,
  orgId: string,
  source: ITestDataSet,
  copy: ITestDataSet,
): Promise<{ copied: number; missing: number }> {
  const sourceFileColumns = new Set(
    source.columns.filter((c) => c.type === 'file' && c.id).map((c) => c.id!),
  )
  const sourceId = String(source._id)
  const copyId = String(copy._id)
  const seen = new Set<string>()
  let copied = 0
  let missing = 0
  for (const row of copy.rows) {
    for (const [columnId, value] of Object.entries(row.fileValues ?? {})) {
      if (!sourceFileColumns.has(columnId)) continue
      for (const ref of fileRefsOf(value)) {
        const key = `${columnId}/${ref.sha256}`
        if (seen.has(key)) continue
        seen.add(key)
        if (sourceId === copyId) continue
        if ((await store.head(orgId, copyId, columnId, ref.sha256)).exists) continue
        let bytes: Buffer
        try {
          bytes = await buffer(await store.openReadStream(orgId, sourceId, columnId, ref.sha256))
        } catch {
          // The source's row names a file the source no longer stores, so
          // it is broken there too. Counted, so the person is told.
          missing++
          continue
        }
        await store.put(
          orgId,
          copyId,
          columnId,
          ref.sha256,
          ref.detectedMime || 'application/octet-stream',
          bytes,
        )
        copied++
      }
    }
  }
  return { copied, missing }
}

/** One audit entry per import, with what was actually copied, written
 * whether or not the import finished. Losing the audit row must not fail
 * an import that already changed things, so a write failure is logged. */
async function recordImport(input: ImportTestDataInput, result: ImportTestDataResult): Promise<void> {
  try {
    await auditRepo.record({
      action: AUDIT_ACTIONS.testData.imported,
      actorUserId: input.actorUserId,
      actorOrgId: input.orgId,
      targetType: AUDIT_TARGET_TYPES.variant_test_data,
      targetId: input.target._id,
      meta: {
        sourceVariantId: input.source._id,
        targetVariantId: input.target._id,
        credentialsSkipped: result.credentialsSkipped,
      },
      after: {
        sets: result.sets
          .filter((s) => s.kind !== 'unchanged')
          .map((s) => ({ sourceSetId: s.sourceSetId, copySetId: s.copySetId, kind: s.kind, addedColumns: s.addedColumns })),
        credentials: result.credentials
          .filter((c) => c.kind !== 'alreadyThere')
          .map((c) => ({ id: c.id, kind: c.kind, roles: c.copiedRoles })),
        filesCopied: result.filesCopied,
        ...(result.stoppedAt ? { stoppedAt: result.stoppedAt } : {}),
      },
      result: result.stoppedAt ? 'failure' : 'success',
      ...(result.stoppedAt ? { failureReason: `Stopped while ${result.stoppedAt}` } : {}),
    })
  } catch (err) {
    console.warn(`[audit] failed to record testData.imported: ${err instanceof Error ? err.message : String(err)}`)
  }
}
