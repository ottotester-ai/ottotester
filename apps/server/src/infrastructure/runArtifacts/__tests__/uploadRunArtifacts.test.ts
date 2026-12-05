/**
 * uploadRunArtifacts on a real disk store, including the case where the
 * run's record disappeared (its workspace was deleted) while it was
 * still going: the files it just wrote are removed again.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { DiskRunArtifactStore } from '@server/infrastructure/runArtifacts/diskRunArtifactStore.js'
import type { RunArtifactRef } from '@server/infrastructure/runArtifacts/runArtifactStore.js'
import { dataRowReportDir, reportFileRelPath, uploadRunArtifacts } from '@server/infrastructure/runArtifacts/uploadRunArtifacts.js'

const REF: RunArtifactRef = {
  orgId: '6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f',
  workspaceId: 'e593b467-64de-4362-9627-fde53c662a8e',
  applicationId: 'd2b748bc-ae1d-4a53-903c-e878e02a5e4f',
  variantId: '41de9382-388f-48ca-af3e-b27b922572d3',
  runId: '82e59270-e8cd-4d87-9791-ebad70d36e20',
}

describe('uploadRunArtifacts', () => {
  let baseDir: string
  let worktree: string
  let store: DiskRunArtifactStore

  beforeEach(async () => {
    baseDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'upload-base-'))
    worktree = await fsp.mkdtemp(path.join(os.tmpdir(), 'upload-src-'))
    await fsp.mkdir(path.join(worktree, 'html-report'))
    await fsp.writeFile(path.join(worktree, 'html-report', 'index.html'), 'report')
    store = new DiskRunArtifactStore(baseDir)
  })

  afterEach(async () => {
    await fsp.rm(baseDir, { recursive: true, force: true })
    await fsp.rm(worktree, { recursive: true, force: true })
  })

  it('keeps the files when the run still exists, or when nothing is asked', async () => {
    await uploadRunArtifacts(store, REF, worktree, async () => true)
    expect((await store.head(REF, 'html-report/index.html')).exists).toBe(true)

    await store.deleteRun(REF)
    await uploadRunArtifacts(store, REF, worktree)
    expect((await store.head(REF, 'html-report/index.html')).exists).toBe(true)
  })

  it('removes the files it just wrote when the run was deleted while it was going', async () => {
    let asked = false
    await uploadRunArtifacts(store, REF, worktree, async () => {
      // Asked only after the upload, so the files are there at this point.
      asked = (await store.head(REF, 'html-report/index.html')).exists
      return false
    })
    expect(asked).toBe(true)
    expect(fs.existsSync(path.join(baseDir, 'runs', REF.orgId, REF.workspaceId))).toBe(true)
    expect((await store.head(REF, 'html-report/index.html')).exists).toBe(false)
  })

  // A run that used every row of its Set keeps each later row's reports
  // in that row's own folder.
  it("uploads each later data row's reports, and deleting the run's files removes them", async () => {
    const row2 = path.join(worktree, dataRowReportDir(2))
    await fsp.mkdir(path.join(row2, 'html-report'), { recursive: true })
    await fsp.mkdir(path.join(row2, 'test-results', 'patent'), { recursive: true })
    await fsp.writeFile(path.join(row2, 'html-report', 'index.html'), 'row 2 report')
    await fsp.writeFile(path.join(row2, 'test-results', 'patent', 'trace.zip'), 'row 2 trace')

    await uploadRunArtifacts(store, REF, worktree)
    expect((await store.head(REF, 'rows/row-2/html-report/index.html')).exists).toBe(true)
    expect((await store.head(REF, 'rows/row-2/test-results/patent/trace.zip')).exists).toBe(true)

    await store.deleteRun(REF)
    expect((await store.head(REF, 'rows/row-2/html-report/index.html')).exists).toBe(false)
    expect((await store.head(REF, 'rows/row-2/test-results/patent/trace.zip')).exists).toBe(false)
  })
})

describe('reportFileRelPath', () => {
  it("serves the run's own report without a row", () => {
    expect(reportFileRelPath('index.html')).toBe('html-report/index.html')
    expect(reportFileRelPath('data/abc.png')).toBe('html-report/data/abc.png')
  })

  it("serves a later data row's report from that row's folder", () => {
    expect(reportFileRelPath('index.html', '2')).toBe('rows/row-2/html-report/index.html')
    expect(reportFileRelPath('trace/index.html', '11')).toBe('rows/row-11/html-report/trace/index.html')
  })

  it("refuses row 1, which is the run's own report, and anything that isn't a row number", () => {
    for (const bad of ['1', '0', '02', '-2', '+2', '2.5', '1e3', 'x', '', '../2', ' 2', '99999999999999999999']) {
      expect(reportFileRelPath('index.html', bad)).toBeNull()
    }
  })

  it('serves any row a Set can have, with no cap on its number', () => {
    expect(reportFileRelPath('index.html', '10000')).toBe('rows/row-10000/html-report/index.html')
  })
})
