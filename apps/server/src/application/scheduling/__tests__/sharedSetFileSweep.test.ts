/**
 * runSharedSetFileSweep on a real disk store, with the data set
 * repository mocked so the sweep's decisions can be driven per file.
 * The real-database version, including the claim racing a reference,
 * lives in `sharedSetFileSweep.integration.test.ts`.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DiskSharedSetFileStore } from '@server/infrastructure/runArtifacts/diskSharedSetFileStore.js'

const hoisted = vi.hoisted(() => ({
  store: null as unknown,
  claimable: new Set<string>(),
  liveSets: new Set<string>(),
  leftovers: [] as Array<{ setId: string; workspaceId: string; columnId: string; sha256: string }>,
  claimUnusedFileForDelete: vi.fn(),
  releaseFileDelete: vi.fn(async (_setId: string, _columnId: string, _sha: string) => undefined),
}))

vi.mock('@server/domain/testDataSets/index.js', () => ({
  claimUnusedFileForDelete: (setId: string, columnId: string, sha: string) =>
    hoisted.claimUnusedFileForDelete(setId, columnId, sha),
  releaseFileDelete: (setId: string, columnId: string, sha: string) =>
    hoisted.releaseFileDelete(setId, columnId, sha),
  listFilesBeingDeleted: async () => hoisted.leftovers,
  setExists: async (setId: string) => hoisted.liveSets.has(setId),
}))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  getOrgIdForWorkspace: async () => ORG,
}))
vi.mock('@server/infrastructure/runArtifacts/index.js', () => ({
  getSharedSetFileStore: () => hoisted.store,
}))

import { runSharedSetFileSweep } from '../sharedSetFileSweep.js'

const ORG = '6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f'
const SET = 'e593b467-64de-4362-9627-fde53c662a8e'
const GONE_SET = '11111111-2222-4333-8444-555555555555'
const COL = 'd2b748bc-ae1d-4a53-903c-e878e02a5e4f'
const USED = 'a'.repeat(64)
const UNUSED = 'b'.repeat(64)
const NEW = 'c'.repeat(64)
const NOW = new Date('2026-10-29T12:00:00Z')
const TWO_DAYS_AGO = new Date(NOW.getTime() - 2 * 24 * 60 * 60 * 1000)
const ONE_HOUR_AGO = new Date(NOW.getTime() - 60 * 60 * 1000)

let baseDir: string
let store: DiskSharedSetFileStore
const log = vi.fn()

async function putAt(setId: string, sha: string, when: Date): Promise<void> {
  await store.put(ORG, setId, COL, sha, 'text/plain', Buffer.from(sha))
  const file = path.join(baseDir, 'sharedSets', ORG, setId, COL, sha)
  await fsp.utimes(file, when, when)
}

function exists(setId: string, sha: string): boolean {
  return fs.existsSync(path.join(baseDir, 'sharedSets', ORG, setId, COL, sha))
}

beforeEach(async () => {
  vi.clearAllMocks()
  baseDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'set-file-sweep-'))
  store = new DiskSharedSetFileStore(baseDir)
  hoisted.store = store
  hoisted.liveSets = new Set([SET])
  hoisted.leftovers = []
  // A file can be claimed only when no row uses it; USED stands for a
  // file a row still references.
  hoisted.claimUnusedFileForDelete.mockImplementation(async (_set: string, _col: string, sha: string) => sha !== USED)
})

afterEach(async () => {
  await fsp.rm(baseDir, { recursive: true, force: true })
})

describe('runSharedSetFileSweep', () => {
  it('deletes old unused files, and keeps used and new ones', async () => {
    await putAt(SET, USED, TWO_DAYS_AGO)
    await putAt(SET, UNUSED, TWO_DAYS_AGO)
    await putAt(SET, NEW, ONE_HOUR_AGO)

    const result = await runSharedSetFileSweep(log, NOW)

    expect(exists(SET, USED)).toBe(true)
    expect(exists(SET, UNUSED)).toBe(false)
    expect(exists(SET, NEW)).toBe(true)
    expect(result).toMatchObject({ filesScanned: 3, filesDeleted: 1, setsRemoved: 0 })
    // A new file is never even offered for a claim.
    expect(hoisted.claimUnusedFileForDelete).not.toHaveBeenCalledWith(SET, COL, NEW)
    // The claim is dropped once the bytes are gone.
    expect(hoisted.releaseFileDelete).toHaveBeenCalledWith(SET, COL, UNUSED)
  })

  it('deletes every file of a set that no longer exists, new ones included', async () => {
    await putAt(GONE_SET, USED, TWO_DAYS_AGO)
    await putAt(GONE_SET, NEW, ONE_HOUR_AGO)

    const result = await runSharedSetFileSweep(log, NOW)

    expect(fs.existsSync(path.join(baseDir, 'sharedSets', ORG, GONE_SET))).toBe(false)
    expect(result.setsRemoved).toBe(1)
    expect(hoisted.claimUnusedFileForDelete).not.toHaveBeenCalled()
  })

  it('leaves a file alone when an upload saved a reference first, so the claim fails', async () => {
    await putAt(SET, UNUSED, TWO_DAYS_AGO)
    hoisted.claimUnusedFileForDelete.mockResolvedValueOnce(false)

    await runSharedSetFileSweep(log, NOW)

    expect(exists(SET, UNUSED)).toBe(true)
    expect(hoisted.releaseFileDelete).not.toHaveBeenCalled()
  })

  it('finishes a delete an earlier run claimed but did not complete', async () => {
    await putAt(SET, UNUSED, ONE_HOUR_AGO)
    hoisted.leftovers = [{ setId: SET, workspaceId: 'ws-1', columnId: COL, sha256: UNUSED }]

    const result = await runSharedSetFileSweep(log, NOW)

    expect(exists(SET, UNUSED)).toBe(false)
    expect(hoisted.releaseFileDelete).toHaveBeenCalledWith(SET, COL, UNUSED)
    expect(result.leftoversFinished).toBe(1)
  })

  it('keeps the claim when deleting the bytes fails, so the next run finishes it', async () => {
    await putAt(SET, UNUSED, TWO_DAYS_AGO)
    vi.spyOn(store, 'delete').mockRejectedValueOnce(new Error('EBUSY'))

    const result = await runSharedSetFileSweep(log, NOW)

    expect(result.filesDeleted).toBe(0)
    expect(hoisted.releaseFileDelete).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('EBUSY'))
  })
})
