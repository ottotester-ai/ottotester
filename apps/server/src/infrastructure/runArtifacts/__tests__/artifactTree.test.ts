/**
 * The artifact upload reads only files really inside the run's folder
 * (`artifactTree.ts`, `openInsideFolder`). A team's test code can leave
 * links in its run folder, or point a report folder somewhere else; none of
 * that may come back as one of the run's artifacts. Exercised through the
 * real disk store, as the upload uses it.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DiskRunArtifactStore } from '../diskRunArtifactStore.js'
import { uploadRunArtifacts } from '../uploadRunArtifacts.js'
import { walkArtifactTree } from '../artifactTree.js'
import { openInsideFolder } from '../../pathSafety.js'

const ref = {
  orgId: '55555555-5555-5555-5555-555555555555',
  workspaceId: '11111111-1111-1111-1111-111111111111',
  applicationId: '22222222-2222-2222-2222-222222222222',
  variantId: '33333333-3333-3333-3333-333333333333',
  runId: '44444444-4444-4444-4444-444444444444',
}

let root: string
let runDir: string
let outside: string
let storeDir: string

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-tree-')))
  runDir = path.join(root, 'run')
  outside = path.join(root, 'server')
  storeDir = path.join(root, 'store')
  for (const d of [runDir, outside, storeDir]) fs.mkdirSync(d)
  fs.writeFileSync(path.join(outside, 'settings.txt'), 'SERVER SECRET')
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

async function uploadedKeys(): Promise<string[]> {
  const store = new DiskRunArtifactStore(storeDir)
  await uploadRunArtifacts(store, ref, runDir)
  const keys: string[] = []
  const walk = (dir: string, prefix: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const key = prefix ? `${prefix}/${e.name}` : e.name
      if (e.isDirectory()) walk(path.join(dir, e.name), key)
      else keys.push(key)
    }
  }
  if (fs.existsSync(storeDir)) walk(storeDir, '')
  return keys
}

function storedContents(): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(dir, e.name))
      else out.push(fs.readFileSync(path.join(dir, e.name), 'utf8'))
    }
  }
  walk(storeDir)
  return out
}

describe('uploading a run\'s artifacts', () => {
  it('uploads the plain files of a report', async () => {
    fs.mkdirSync(path.join(runDir, 'html-report', 'data'), { recursive: true })
    fs.writeFileSync(path.join(runDir, 'html-report', 'index.html'), '<html>')
    fs.writeFileSync(path.join(runDir, 'html-report', 'data', 'a.zip'), 'trace')
    const keys = await uploadedKeys()
    expect(keys.some(k => k.endsWith('html-report/index.html'))).toBe(true)
    expect(keys.some(k => k.endsWith('html-report/data/a.zip'))).toBe(true)
  })

  it('uploads nothing from a report folder that is a link to a server folder', async () => {
    fs.symlinkSync(outside, path.join(runDir, 'html-report'))
    await uploadedKeys()
    expect(storedContents()).not.toContain('SERVER SECRET')
  })

  it('skips a link to a server file inside a report', async () => {
    fs.mkdirSync(path.join(runDir, 'test-results'))
    fs.writeFileSync(path.join(runDir, 'test-results', 'ok.txt'), 'ok')
    fs.symlinkSync(path.join(outside, 'settings.txt'), path.join(runDir, 'test-results', 'leak.txt'))
    fs.symlinkSync(outside, path.join(runDir, 'test-results', 'leakdir'))
    await uploadedKeys()
    expect(storedContents()).toEqual(['ok'])
  })

  it('skips a hard link to a server file', async () => {
    fs.mkdirSync(path.join(runDir, 'traces'))
    fs.linkSync(path.join(outside, 'settings.txt'), path.join(runDir, 'traces', 'leak.zip'))
    await uploadedKeys()
    expect(storedContents()).not.toContain('SERVER SECRET')
  })
})

describe('walkArtifactTree', () => {
  it('names each file by the key prefix and its path inside the folder', async () => {
    fs.mkdirSync(path.join(runDir, 'rows', 'row-2'), { recursive: true })
    fs.writeFileSync(path.join(runDir, 'rows', 'row-2', 'results.json'), '{}')
    const seen: string[] = []
    await walkArtifactTree(path.join(runDir, 'rows'), 'rows', async (key) => { seen.push(key) })
    expect(seen).toEqual(['rows/row-2/results.json'])
  })

  it('does nothing for a missing folder', async () => {
    const seen: string[] = []
    await walkArtifactTree(path.join(runDir, 'nope'), 'nope', async (key) => { seen.push(key) })
    expect(seen).toEqual([])
  })
})

describe('openInsideFolder', () => {
  it('opens a plain file inside the folder', () => {
    fs.writeFileSync(path.join(runDir, 'a.txt'), 'a')
    const opened = openInsideFolder(runDir, path.join(runDir, 'a.txt'), 'file')
    expect(opened).not.toBeNull()
    fs.closeSync(opened!.fd)
  })

  it('refuses a link, a file outside, and a hard-linked file', () => {
    fs.symlinkSync(path.join(outside, 'settings.txt'), path.join(runDir, 'link.txt'))
    fs.linkSync(path.join(outside, 'settings.txt'), path.join(runDir, 'hard.txt'))
    expect(openInsideFolder(runDir, path.join(runDir, 'link.txt'), 'file')).toBeNull()
    expect(openInsideFolder(runDir, path.join(outside, 'settings.txt'), 'file')).toBeNull()
    expect(openInsideFolder(runDir, path.join(runDir, 'hard.txt'), 'file')).toBeNull()
  })

  it('refuses a file reached through a folder that is a link', () => {
    fs.symlinkSync(outside, path.join(runDir, 'via'))
    expect(openInsideFolder(runDir, path.join(runDir, 'via', 'settings.txt'), 'file')).toBeNull()
  })
})
