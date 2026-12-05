import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { DiskRunArtifactStore } from '@server/infrastructure/runArtifacts/diskRunArtifactStore.js'
import type { RunArtifactRef } from '@server/infrastructure/runArtifacts/runArtifactStore.js'

const REF: RunArtifactRef = {
  orgId: '6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f',
  workspaceId: 'e593b467-64de-4362-9627-fde53c662a8e',
  applicationId: 'd2b748bc-ae1d-4a53-903c-e878e02a5e4f',
  variantId: '41de9382-388f-48ca-af3e-b27b922572d3',
  runId: '82e59270-e8cd-4d87-9791-ebad70d36e20',
}

async function streamToString(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8')
}

describe('DiskRunArtifactStore', () => {
  let baseDir: string
  let srcDir: string
  let store: DiskRunArtifactStore

  beforeEach(async () => {
    baseDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ras-base-'))
    srcDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ras-src-'))
    store = new DiskRunArtifactStore(baseDir)
  })

  afterEach(async () => {
    await fsp.rm(baseDir, { recursive: true, force: true })
    await fsp.rm(srcDir, { recursive: true, force: true })
  })

  it('rejects a non-absolute baseDir', () => {
    expect(() => new DiskRunArtifactStore('relative/path')).toThrow(/absolute/)
  })

  it('putTree uploads a directory recursively under the keyPrefix', async () => {
    await fsp.writeFile(path.join(srcDir, 'index.html'), '<html>report</html>')
    await fsp.mkdir(path.join(srcDir, 'data'), { recursive: true })
    await fsp.writeFile(path.join(srcDir, 'data', 'trace.zip'), 'trace-bytes')

    await store.putTree(REF, srcDir, 'html-report')

    const top = await streamToString(await store.openReadStream(REF, 'html-report/index.html'))
    expect(top).toBe('<html>report</html>')
    const nested = await streamToString(
      await store.openReadStream(REF, 'html-report/data/trace.zip'),
    )
    expect(nested).toBe('trace-bytes')
  })

  it('putTree with no keyPrefix uploads at the run root', async () => {
    await fsp.writeFile(path.join(srcDir, 'results.json'), '{"ok":true}')
    await store.putTree(REF, srcDir)
    const body = await streamToString(await store.openReadStream(REF, 'results.json'))
    expect(body).toBe('{"ok":true}')
  })

  it('putTree is a no-op when the source directory is missing', async () => {
    await expect(
      store.putTree(REF, path.join(srcDir, 'does-not-exist'), 'html-report'),
    ).resolves.toBeUndefined()
  })

  it('putTree overwrites on re-upload', async () => {
    await fsp.writeFile(path.join(srcDir, 'index.html'), 'v1')
    await store.putTree(REF, srcDir, 'html-report')
    await fsp.writeFile(path.join(srcDir, 'index.html'), 'v2')
    await store.putTree(REF, srcDir, 'html-report')
    const body = await streamToString(await store.openReadStream(REF, 'html-report/index.html'))
    expect(body).toBe('v2')
  })

  it('head reports existence + metadata for a stored file', async () => {
    await fsp.writeFile(path.join(srcDir, 'index.html'), 'abcde')
    await store.putTree(REF, srcDir, 'html-report')
    const stat = await store.head(REF, 'html-report/index.html')
    expect(stat.exists).toBe(true)
    expect(stat.size).toBe(5)
    expect(stat.lastModified).toBeInstanceOf(Date)
  })

  it('head returns { exists: false } for a missing file rather than throwing', async () => {
    const stat = await store.head(REF, 'html-report/nope.html')
    expect(stat).toEqual({ exists: false })
  })

  it('openReadStream rejects for a missing file', async () => {
    await expect(store.openReadStream(REF, 'html-report/missing.html')).rejects.toThrow()
  })

  it('deleteRun removes every artifact for the run', async () => {
    await fsp.writeFile(path.join(srcDir, 'index.html'), 'x')
    await store.putTree(REF, srcDir, 'html-report')
    expect((await store.head(REF, 'html-report/index.html')).exists).toBe(true)

    await store.deleteRun(REF)
    expect((await store.head(REF, 'html-report/index.html')).exists).toBe(false)
  })

  it('deleteRun on a run with no artifacts is a no-op', async () => {
    await expect(store.deleteRun(REF)).resolves.toBeUndefined()
  })

  it('deleteTraces removes the traces/ tree and trace*.zip files but keeps the report', async () => {
    // Lay down a report, a traces/ subdir, a stray trace.zip beside the
    // report, and an error-context.md that must survive.
    await fsp.writeFile(path.join(srcDir, 'index.html'), 'report')
    await store.putTree(REF, srcDir, 'html-report')

    const tracesSrc = path.join(srcDir, 'traces')
    await fsp.mkdir(tracesSrc, { recursive: true })
    await fsp.writeFile(path.join(tracesSrc, 'trace.zip'), 'big-trace')
    await store.putTree(REF, tracesSrc, 'traces')

    const resultsSrc = path.join(srcDir, 'tr')
    await fsp.mkdir(resultsSrc, { recursive: true })
    await fsp.writeFile(path.join(resultsSrc, 'trace.zip'), 'inline-trace')
    await fsp.writeFile(path.join(resultsSrc, 'error-context.md'), 'context')
    await store.putTree(REF, resultsSrc, 'test-results')

    expect((await store.head(REF, 'traces/trace.zip')).exists).toBe(true)
    expect((await store.head(REF, 'test-results/trace.zip')).exists).toBe(true)

    await store.deleteTraces(REF)

    // Both trace files gone (the dir wholesale, the stray zip by name)…
    expect((await store.head(REF, 'traces/trace.zip')).exists).toBe(false)
    expect((await store.head(REF, 'test-results/trace.zip')).exists).toBe(false)
    // …report + the non-trace sibling stay.
    expect((await store.head(REF, 'html-report/index.html')).exists).toBe(true)
    expect((await store.head(REF, 'test-results/error-context.md')).exists).toBe(true)
  })

  it('deleteTraces on a run with no traces (or no run at all) is a no-op', async () => {
    await expect(store.deleteTraces(REF)).resolves.toBeUndefined()
    await fsp.writeFile(path.join(srcDir, 'index.html'), 'report')
    await store.putTree(REF, srcDir, 'html-report')
    await expect(store.deleteTraces(REF)).resolves.toBeUndefined()
    expect((await store.head(REF, 'html-report/index.html')).exists).toBe(true)
  })

  it('isolates artifacts per run — two refs do not collide', async () => {
    const otherRef: RunArtifactRef = { ...REF, runId: '00000000-0000-0000-0000-000000000001' }
    await fsp.writeFile(path.join(srcDir, 'index.html'), 'run-A')
    await store.putTree(REF, srcDir, 'html-report')
    await fsp.writeFile(path.join(srcDir, 'index.html'), 'run-B')
    await store.putTree(otherRef, srcDir, 'html-report')

    expect(
      await streamToString(await store.openReadStream(REF, 'html-report/index.html')),
    ).toBe('run-A')
    expect(
      await streamToString(await store.openReadStream(otherRef, 'html-report/index.html')),
    ).toBe('run-B')
  })

  it('rejects a ref id that is not UUID-shape', async () => {
    const bad: RunArtifactRef = { ...REF, runId: '../../etc/passwd' }
    await expect(store.head(bad, 'html-report/index.html')).rejects.toThrow(/runId/)
  })

  it('rejects a relPath containing a .. traversal segment', async () => {
    await expect(store.head(REF, 'html-report/../../../etc/passwd')).rejects.toThrow(
      /traversal|relPath/,
    )
  })

  it('rejects an absolute relPath', async () => {
    const abs = process.platform === 'win32' ? 'C:\\Windows\\win.ini' : '/etc/passwd'
    await expect(store.head(REF, abs)).rejects.toThrow(/relPath/)
  })

  it('rejects a relPath with a backslash', async () => {
    await expect(store.head(REF, 'html-report\\index.html')).rejects.toThrow(/relPath/)
  })

  it('written files land at the expected runs/<org>/<ws>/<app>/<variant>/<run> layout', async () => {
    await fsp.writeFile(path.join(srcDir, 'index.html'), 'layout-check')
    await store.putTree(REF, srcDir, 'html-report')
    const expected = path.join(
      baseDir,
      'runs',
      REF.orgId,
      REF.workspaceId,
      REF.applicationId,
      REF.variantId,
      REF.runId,
      'html-report',
      'index.html',
    )
    expect(fs.existsSync(expected)).toBe(true)
    expect(await fsp.readFile(expected, 'utf8')).toBe('layout-check')
  })

  it('does not expire runs itself, so the daily cleanup deletes them', () => {
    expect(store.expiresRunsItself).toBe(false)
  })

  it('deleteWorkspace removes every run of that workspace and nothing else', async () => {
    const otherWorkspace = { ...REF, workspaceId: 'a1a1a1a1-0000-4000-8000-000000000001' }
    const sameWorkspaceOtherRun = { ...REF, runId: 'b2b2b2b2-0000-4000-8000-000000000002' }
    await fsp.writeFile(path.join(srcDir, 'index.html'), 'x')
    await store.putTree(REF, srcDir)
    await store.putTree(sameWorkspaceOtherRun, srcDir)
    await store.putTree(otherWorkspace, srcDir)

    await store.deleteWorkspace(REF.orgId, REF.workspaceId)

    expect((await store.head(REF, 'index.html')).exists).toBe(false)
    expect((await store.head(sameWorkspaceOtherRun, 'index.html')).exists).toBe(false)
    expect((await store.head(otherWorkspace, 'index.html')).exists).toBe(true)
    // A second call, with nothing left to delete, is a no-op.
    await expect(store.deleteWorkspace(REF.orgId, REF.workspaceId)).resolves.toBeUndefined()
  })

  it('deleteOrg removes every run of that organization and nothing else', async () => {
    const otherOrg = { ...REF, orgId: 'c3c3c3c3-0000-4000-8000-000000000003' }
    await fsp.writeFile(path.join(srcDir, 'index.html'), 'x')
    await store.putTree(REF, srcDir)
    await store.putTree(otherOrg, srcDir)

    await store.deleteOrg(REF.orgId)

    expect(fs.existsSync(path.join(baseDir, 'runs', REF.orgId))).toBe(false)
    expect((await store.head(otherOrg, 'index.html')).exists).toBe(true)
    await expect(store.deleteOrg(REF.orgId)).resolves.toBeUndefined()
  })

  it('deleteWorkspace and deleteOrg reject an id that is not id-shaped', async () => {
    await expect(store.deleteOrg('../escape')).rejects.toThrow()
    await expect(store.deleteWorkspace(REF.orgId, '..')).rejects.toThrow()
  })
})
