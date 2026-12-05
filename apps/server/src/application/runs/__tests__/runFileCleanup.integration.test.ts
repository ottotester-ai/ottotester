/**
 * Real-database, real-disk test of run file cleanup on a disk install.
 *
 * **What this pins.** The paths a mocked test cannot reach:
 *   1. The daily cleanup's whole-run pass, against real Mongoose and a
 *      real disk store: an old finished run's folder is deleted and the
 *      run is stamped; a recent run and an unfinished run keep their
 *      folders; a second pass deletes nothing more.
 *   2. The shared run-file lookup returns the deleted marker and the
 *      start time, which the file routes read to answer "deleted".
 *   3. Removing a workspace or an organization deletes its run folder and
 *      its data sets' uploaded files from disk, then its records.
 *   4. A run that was still going when its workspace was deleted leaves
 *      no files behind when it finishes and uploads. The same holds for
 *      a data set file upload that lands after the delete.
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
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const TEST_DB = 'ottotester-run-file-cleanup-integration'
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
  describe.skip('run file cleanup — real-Mongoose integration', () => {
    it('skipped — local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { TestRun } = await import('@server/db/models/TestRun.js')
  const { Workspace } = await import('@server/db/models/Workspace.js')
  const { TestDataSet } = await import('@server/db/models/TestDataSet.js')
  const { discardFilesIfSetDeleted } = await import('@server/domain/testDataSets/index.js')
  const {
    getRunArtifactStore,
    getSharedSetFileStore,
    resetRunArtifactStoreForTests,
    resetSharedSetFileStoreForTests,
    uploadRunArtifacts,
  } = await import('@server/infrastructure/runArtifacts/index.js')
  const { findRunForArtifactsLookup, existsByIdInWorkspace } = await import(
    '@server/domain/testRuns/runRepository.js'
  )
  const { runTraceRetentionSweep } = await import('../traceRetentionSweep.js')
  const { hardDeleteWorkspace, hardDeleteOrg } = await import(
    '@server/application/provisioning/hardDelete.js'
  )

  const noopLog = (_lvl: 'info' | 'warn', _msg: string) => {}
  const DAY = 24 * 60 * 60 * 1000
  const NOW = new Date('2026-10-29T12:00:00Z')

  let tmp: string
  let runDir: string
  let setDir: string
  const savedEnv = {
    store: process.env.RUN_ARTIFACT_STORE,
    runDir: process.env.RUN_ARTIFACT_DIR,
    setDir: process.env.SHARED_SET_FILE_DIR,
  }

  const orgId = randomUUID()
  const workspaceId = randomUUID()
  const applicationId = randomUUID()
  const variantId = randomUUID()

  async function seedRun(opts: { ageDays: number; finished: boolean }): Promise<string> {
    const runId = randomUUID()
    await TestRun.collection.insertOne({
      _id: runId as unknown as never,
      workspaceId,
      applicationId,
      variantId,
      templateId: 'tpl',
      status: opts.finished ? 'completed' : 'running',
      results: [],
      startedAt: new Date(NOW.getTime() - opts.ageDays * DAY),
      ...(opts.finished ? { completedAt: new Date(NOW.getTime() - opts.ageDays * DAY + 60_000) } : {}),
    })
    const src = await fsp.mkdtemp(path.join(tmp, 'src-'))
    await fsp.writeFile(path.join(src, 'index.html'), `report ${runId}`)
    await getRunArtifactStore().putTree({ orgId, workspaceId, applicationId, variantId, runId }, src, 'html-report')
    return runId
  }

  function runFolder(runId: string): string {
    return path.join(runDir, 'runs', orgId, workspaceId, applicationId, variantId, runId)
  }

  beforeAll(async () => {
    await TestRun.syncIndexes()
  })

  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase()
    await mongoose.disconnect()
  })

  beforeEach(async () => {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'run-file-cleanup-'))
    runDir = path.join(tmp, 'artifacts')
    setDir = path.join(tmp, 'sharedSetFiles')
    delete process.env.RUN_ARTIFACT_STORE
    process.env.RUN_ARTIFACT_DIR = runDir
    process.env.SHARED_SET_FILE_DIR = setDir
    resetRunArtifactStoreForTests()
    resetSharedSetFileStoreForTests()
    await TestRun.deleteMany({})
    await Workspace.collection.deleteMany({})
    await TestDataSet.collection.deleteMany({})
    await Workspace.collection.insertOne({
      _id: workspaceId as unknown as never,
      orgId,
      name: 'Cleanup test',
    })
  })

  afterEach(async () => {
    for (const [key, value] of [
      ['RUN_ARTIFACT_STORE', savedEnv.store],
      ['RUN_ARTIFACT_DIR', savedEnv.runDir],
      ['SHARED_SET_FILE_DIR', savedEnv.setDir],
    ] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    resetRunArtifactStoreForTests()
    resetSharedSetFileStoreForTests()
    await fsp.rm(tmp, { recursive: true, force: true })
  })

  describe('daily cleanup on disk', () => {
    it('deletes old finished runs, keeps recent and unfinished ones, and stamps once', async () => {
      const old = await seedRun({ ageDays: 120, finished: true })
      const recent = await seedRun({ ageDays: 10, finished: true })
      const unfinished = await seedRun({ ageDays: 200, finished: false })

      const first = await runTraceRetentionSweep(noopLog, NOW)

      expect(first.maxAgeDays).toBe(90)
      expect(first.runsDeleted).toBe(1)
      expect(fs.existsSync(runFolder(old))).toBe(false)
      expect(fs.existsSync(runFolder(recent))).toBe(true)
      expect(fs.existsSync(runFolder(unfinished))).toBe(true)

      const oldDoc = await TestRun.findById(old).lean<{ artifactsDeletedAt?: Date }>()
      expect(oldDoc?.artifactsDeletedAt).toEqual(NOW)
      const recentDoc = await TestRun.findById(recent).lean<{ artifactsDeletedAt?: Date }>()
      expect(recentDoc?.artifactsDeletedAt).toBeUndefined()

      const second = await runTraceRetentionSweep(noopLog, NOW)
      expect(second.oldRunsScanned).toBe(0)
      expect(second.runsDeleted).toBe(0)
    })

    it('the run-file lookup reports a deleted run and when it started', async () => {
      const old = await seedRun({ ageDays: 104, finished: true })
      await runTraceRetentionSweep(noopLog, NOW)

      const lookup = await findRunForArtifactsLookup(old)
      expect(lookup?.artifactsDeletedAt).toEqual(NOW)
      expect(lookup?.startedAt).toEqual(new Date(NOW.getTime() - 104 * DAY))
    })
  })

  describe('removing a workspace or an organization', () => {
    async function seedSetFile(setId: string): Promise<void> {
      await TestDataSet.collection.insertOne({
        _id: setId as unknown as never,
        workspaceId,
        name: `set ${setId}`,
        columns: [],
        rows: [],
      })
      await getSharedSetFileStore().put(orgId, setId, randomUUID(), 'a'.repeat(64), 'text/plain', Buffer.from('x'))
    }

    it('hardDeleteWorkspace deletes its run folder and data set files, then its records', async () => {
      const runId = await seedRun({ ageDays: 1, finished: true })
      const setId = randomUUID()
      await seedSetFile(setId)

      await hardDeleteWorkspace(workspaceId)

      expect(fs.existsSync(path.join(runDir, 'runs', orgId, workspaceId))).toBe(false)
      expect(fs.existsSync(path.join(setDir, 'sharedSets', orgId, setId))).toBe(false)
      expect(await TestRun.findById(runId).lean()).toBeNull()
      expect(await Workspace.collection.findOne({ _id: workspaceId as unknown as never })).toBeNull()
    })

    it('a run that finishes after its workspace was deleted leaves no files behind', async () => {
      // The run is still going: its record exists but nothing is uploaded yet.
      const runId = randomUUID()
      await TestRun.collection.insertOne({
        _id: runId as unknown as never,
        workspaceId,
        applicationId,
        variantId,
        templateId: 'tpl',
        status: 'running',
        results: [],
        startedAt: NOW,
      })

      // The workspace is deleted mid-run.
      await hardDeleteWorkspace(workspaceId)

      // The run then finishes and uploads, asking the real database
      // whether its record still exists, the way the orchestrator does.
      const worktree = await fsp.mkdtemp(path.join(tmp, 'worktree-'))
      await fsp.mkdir(path.join(worktree, 'html-report'))
      await fsp.writeFile(path.join(worktree, 'html-report', 'index.html'), 'late report')
      await uploadRunArtifacts(
        getRunArtifactStore(),
        { orgId, workspaceId, applicationId, variantId, runId },
        worktree,
        () => existsByIdInWorkspace(runId, workspaceId),
      )

      expect(fs.existsSync(runFolder(runId))).toBe(false)
    })

    it('a data set upload that lands after its workspace was deleted leaves no files behind', async () => {
      const setId = randomUUID()
      await seedSetFile(setId)
      await hardDeleteWorkspace(workspaceId)

      // The upload was in flight: its bytes land after both delete passes.
      await getSharedSetFileStore().put(orgId, setId, randomUUID(), 'b'.repeat(64), 'text/plain', Buffer.from('late'))
      expect(fs.existsSync(path.join(setDir, 'sharedSets', orgId, setId))).toBe(true)

      // Saving its reference fails, so the caller asks the real database
      // whether the set still exists.
      await expect(discardFilesIfSetDeleted(workspaceId, orgId, setId)).resolves.toBe(true)
      expect(fs.existsSync(path.join(setDir, 'sharedSets', orgId, setId))).toBe(false)
    })

    it('hardDeleteOrg deletes every run folder and data set file of the organization', async () => {
      await seedRun({ ageDays: 1, finished: true })
      await seedSetFile(randomUUID())

      await hardDeleteOrg(orgId)

      expect(fs.existsSync(path.join(runDir, 'runs', orgId))).toBe(false)
      expect(fs.existsSync(path.join(setDir, 'sharedSets', orgId))).toBe(false)
      expect(await Workspace.collection.findOne({ _id: workspaceId as unknown as never })).toBeNull()
    })
  })
}
