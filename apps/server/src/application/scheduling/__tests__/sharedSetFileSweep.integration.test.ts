/**
 * Real-database, real-disk test of the unused data-set file cleanup.
 *
 * **What this pins.** The parts a mocked test cannot reach:
 *   1. The claim and a saved reference are each one update on the set's
 *      record, so on one file exactly one of them wins, whichever goes
 *      first. Only real Mongo evaluates those queries.
 *   2. A full cleanup run against real records and a real disk folder:
 *      used and new files stay, unused ones go, a deleted set's files
 *      go, and a claim left by a stopped run is finished.
 *
 * **Skip-when-unreachable.** Mirrors the other integration tests: probe
 * Mongo on the dev port (27018) and skip the suite when it is not open.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

import mongoose from 'mongoose'
import type { IFileRef } from '@server/domain/testDataSets/index.js'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'

const TEST_DB = 'ottotester-shared-set-file-sweep-integration'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500 })
    return true
  } catch {
    try { await mongoose.disconnect() } catch { /* ignore */ }
    return false
  }
}

const mongoReachable = await probeMongo()

if (!mongoReachable) {
  describe.skip('unused data-set file cleanup — real-Mongoose integration', () => {
    it('skipped — local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { TestDataSet } = await import('@server/db/models/TestDataSet.js')
  const { Workspace } = await import('@server/db/models/Workspace.js')
  const { claimUnusedFileForDelete, getFileDeleteGeneration, releaseFileDelete, setFileCell } = await import(
    '@server/domain/testDataSets/testDataSetRepository.js'
  )
  const { getSharedSetFileStore, resetSharedSetFileStoreForTests } = await import(
    '@server/infrastructure/runArtifacts/index.js'
  )
  const { runSharedSetFileSweep } = await import('../sharedSetFileSweep.js')

  const noopLog = (_lvl: 'info' | 'warn', _msg: string) => {}
  const NOW = new Date('2026-10-29T12:00:00Z')
  const OLD = new Date(NOW.getTime() - 2 * 24 * 60 * 60 * 1000)
  const RECENT = new Date(NOW.getTime() - 60 * 60 * 1000)

  const orgId = randomUUID()
  const workspaceId = randomUUID()
  const columnId = randomUUID()
  const rowId = randomUUID()
  const USED = 'a'.repeat(64)
  const UNUSED = 'b'.repeat(64)
  const FRESH = 'c'.repeat(64)

  let tmp: string
  let setId: string
  const savedDir = process.env.SHARED_SET_FILE_DIR
  const savedStore = process.env.RUN_ARTIFACT_STORE

  function fileRef(sha256: string): IFileRef {
    return {
      sha256,
      size: 1,
      originalName: 'file.png',
      detectedMime: 'image/png',
      uploadedMime: 'image/png',
      scanResult: 'clean',
      scanProvider: 'test',
      uploadedAt: OLD,
    }
  }

  async function seedSet(fileValues: Record<string, unknown> = {}): Promise<string> {
    const id = randomUUID()
    await TestDataSet.collection.insertOne({
      _id: id as unknown as never,
      workspaceId,
      name: `set ${id}`,
      columns: [{ id: columnId, name: 'Upload', type: 'file', sensitive: false, system: false }],
      rows: [{ id: rowId, values: {}, fileValues, consumed: false }],
      createdBy: 'test',
    })
    return id
  }

  async function storeAt(forSet: string, sha: string, when: Date): Promise<string> {
    await getSharedSetFileStore().put(orgId, forSet, columnId, sha, 'image/png', Buffer.from(sha))
    const file = path.join(tmp, 'sharedSets', orgId, forSet, columnId, sha)
    await fsp.utimes(file, when, when)
    return file
  }

  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase()
    await mongoose.disconnect()
  })

  beforeEach(async () => {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'set-file-sweep-int-'))
    delete process.env.RUN_ARTIFACT_STORE
    process.env.SHARED_SET_FILE_DIR = tmp
    resetSharedSetFileStoreForTests()
    await TestDataSet.collection.deleteMany({})
    await Workspace.collection.deleteMany({})
    await Workspace.collection.insertOne({ _id: workspaceId as unknown as never, orgId, name: 'Sweep test' })
    setId = await seedSet({ [columnId]: fileRef(USED) })
  })

  afterEach(async () => {
    if (savedDir === undefined) delete process.env.SHARED_SET_FILE_DIR
    else process.env.SHARED_SET_FILE_DIR = savedDir
    if (savedStore === undefined) delete process.env.RUN_ARTIFACT_STORE
    else process.env.RUN_ARTIFACT_STORE = savedStore
    resetSharedSetFileStoreForTests()
    await fsp.rm(tmp, { recursive: true, force: true })
  })

  describe('the claim and a saved reference take turns', () => {
    it('a claimed file cannot be referenced: the upload is told to try again', async () => {
      expect(await claimUnusedFileForDelete(setId, columnId, UNUSED, NOW)).toBe(true)

      const write = await setFileCell(workspaceId, setId, rowId, 'Upload', fileRef(UNUSED), undefined, { fileGeneration: 0 })

      expect(write).toEqual({ ok: false, reason: 'file-being-deleted' })
      const doc = await TestDataSet.findById(setId).lean<{ rows: Array<{ fileValues?: Record<string, { sha256: string }> }> }>()
      expect(doc?.rows[0]?.fileValues?.[columnId]?.sha256).toBe(USED)
    })

    it('a referenced file cannot be claimed', async () => {
      const write = await setFileCell(workspaceId, setId, rowId, 'Upload', fileRef(UNUSED), undefined, { fileGeneration: 0 })
      expect(write.ok).toBe(true)

      expect(await claimUnusedFileForDelete(setId, columnId, UNUSED, NOW)).toBe(false)
    })

    it('the same file is never claimed twice', async () => {
      expect(await claimUnusedFileForDelete(setId, columnId, UNUSED, NOW)).toBe(true)
      expect(await claimUnusedFileForDelete(setId, columnId, UNUSED, NOW)).toBe(false)
    })

    it('an upload that found the bytes cannot save once the cleanup deleted them in between', async () => {
      // The upload notes the count, then finds the bytes already stored,
      // so it skips writing them.
      const file = await storeAt(setId, UNUSED, OLD)
      const seen = await getFileDeleteGeneration(setId)
      expect(fs.existsSync(file)).toBe(true)

      // Before it saves, the cleanup claims, deletes and releases the file.
      expect(await claimUnusedFileForDelete(setId, columnId, UNUSED, NOW)).toBe(true)
      await getSharedSetFileStore().delete(orgId, setId, columnId, UNUSED)
      await releaseFileDelete(setId, columnId, UNUSED)

      // The upload resumes: no claim stands, but the count moved on.
      const write = await setFileCell(workspaceId, setId, rowId, 'Upload', fileRef(UNUSED), undefined, {
        fileGeneration: seen,
      })
      expect(write).toEqual({ ok: false, reason: 'file-being-deleted' })

      // Uploading again reads the new count, finds no bytes, stores them
      // afresh and saves.
      const again = await getFileDeleteGeneration(setId)
      expect(again).toBe(seen + 1)
      await storeAt(setId, UNUSED, NOW)
      const retry = await setFileCell(workspaceId, setId, rowId, 'Upload', fileRef(UNUSED), undefined, {
        fileGeneration: again,
      })
      expect(retry.ok).toBe(true)
    })

    it('a claim and a reference started together: exactly one wins', async () => {
      const [claimed, write] = await Promise.all([
        claimUnusedFileForDelete(setId, columnId, UNUSED, NOW),
        setFileCell(workspaceId, setId, rowId, 'Upload', fileRef(UNUSED), undefined, { fileGeneration: 0 }),
      ])
      expect([claimed, write.ok].filter(Boolean)).toHaveLength(1)
    })
  })

  describe('a cleanup run', () => {
    it('keeps used and new files, deletes unused ones and a deleted set\'s files', async () => {
      const used = await storeAt(setId, USED, OLD)
      const unused = await storeAt(setId, UNUSED, OLD)
      const fresh = await storeAt(setId, FRESH, RECENT)
      const goneSet = randomUUID()
      await storeAt(goneSet, UNUSED, OLD)

      const result = await runSharedSetFileSweep(noopLog, NOW)

      expect(fs.existsSync(used)).toBe(true)
      expect(fs.existsSync(unused)).toBe(false)
      expect(fs.existsSync(fresh)).toBe(true)
      expect(fs.existsSync(path.join(tmp, 'sharedSets', orgId, goneSet))).toBe(false)
      expect(result).toMatchObject({ filesDeleted: 1, setsRemoved: 1 })
      const doc = await TestDataSet.findById(setId).lean<{ filesBeingDeleted?: unknown[] }>()
      expect(doc?.filesBeingDeleted ?? []).toEqual([])
    })

    it('finishes a claim a stopped run left behind', async () => {
      const unused = await storeAt(setId, UNUSED, RECENT)
      await TestDataSet.collection.updateOne(
        { _id: setId as unknown as never },
        { $push: { filesBeingDeleted: { columnId, sha256: UNUSED, since: OLD } } as never },
      )

      const result = await runSharedSetFileSweep(noopLog, NOW)

      expect(fs.existsSync(unused)).toBe(false)
      expect(result.leftoversFinished).toBe(1)
      const doc = await TestDataSet.findById(setId).lean<{ filesBeingDeleted?: unknown[] }>()
      expect(doc?.filesBeingDeleted ?? []).toEqual([])
    })
  })
}
