/**
 * What the two downloads hold (`createRepoArchive`).
 *
 * The load-bearing guarantees:
 * - Both carry the canonical repo at the version saved for the download,
 *   and never the run data that lives under the same repo path (`runs/`,
 *   `.worktrees/`, `.auth/`: traces, reports, screenshots, credentials).
 * - A variant export holds that variant's tests, its Test Data read now
 *   (not the repository's copy), each uploaded file's bytes beside its Set,
 *   `logins.yaml` and `export.json`, and refuses rather than leave out a
 *   file it can't read.
 *
 * Real git repos in a temp state dir; the save, the Set and login reads
 * and storage are stand-ins. The zip is read back with `jszip`.
 */
import { promises as fsp } from 'fs'
import * as os from 'os'
import * as path from 'path'
import { Readable } from 'stream'
import { createHash } from 'crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { simpleGit } from 'simple-git'
import { buffer } from 'stream/consumers'
import { Uint8ArrayReader, Uint8ArrayWriter, ZipReader, ZipWriter } from '@zip.js/zip.js'

const state = vi.hoisted(() => ({
  sets: new Map<string, Record<string, unknown>>(),
  logins: [] as Array<Record<string, unknown>>,
  unreadableLogins: [] as string[],
  suites: [] as Array<Record<string, unknown>>,
  stored: new Map<string, Buffer>(),
  saves: 0,
}))

// The slug is the app's id here, and the save commits nothing new: it
// returns the version main is at.
vi.mock('../appRepo.js', async () => {
  const { getRepoPath } = await import('../stateLayout.js')
  const { simpleGit: sg } = await import('simple-git')
  return {
    resolveSlug: async (app: { _id: string }) => app._id,
    saveApplicationHistory: async (app: { _id: string }) => {
      state.saves += 1
      return { version: (await sg({ baseDir: getRepoPath(app._id) }).revparse(['HEAD'])).trim(), committed: false }
    },
  }
})
vi.mock('@server/domain/testDataSets/index.js', () => ({
  findById: async (workspaceId: string, setId: string) => {
    const set = state.sets.get(setId)
    return set && set.workspaceId === workspaceId ? set : null
  },
}))
vi.mock('@server/domain/credentials/index.js', () => ({
  getCredentialsEachRead: async () => ({ credentials: state.logins, unreadable: state.unreadableLogins }),
}))
vi.mock('@server/domain/testSuites/suiteRepository.js', () => ({
  listByWorkspace: async (opts: { workspaceId: string; variantId?: string }) =>
    state.suites.filter((s) => s.workspaceId === opts.workspaceId && s.variantId === opts.variantId),
}))
vi.mock('@server/infrastructure/runArtifacts/index.js', () => ({
  getSharedSetFileStore: () => ({
    openReadStream: async (orgId: string, setId: string, columnId: string, sha: string) => {
      const body = state.stored.get(`${orgId}|${setId}|${columnId}|${sha}`)
      if (!body) throw new Error('no such object')
      return Readable.from([body])
    },
  }),
}))

import {
  cappedWriter,
  createRepoArchive,
  ExportReadError,
  ExportTooLargeError,
  NothingToExportError,
  openExport,
  PassphraseTooShortError,
  WrongPassphraseError,
} from '../repoArchive.js'
import { parseExportManifest, parseLogins, parseSuites, parseTestDataSet, serializeTestCase, EXPORT_FORMAT_VERSION } from '../serializers.js'
import { getRepoPath } from '../stateLayout.js'
import type { TestCaseRow } from '@server/db/models/TestCase.js'

/** What a route passes about the download. */
const MANIFEST = {
  application: { id: 'app-1', name: 'Shop' },
  exportedAt: '2026-11-20T12:00:00.000Z',
  ottotesterVersion: 'v1.2.3',
}
const VARIANT_MANIFEST = { ...MANIFEST, variant: { id: 'vA', name: 'Staging' } }

/** The passphrase every export in these tests is locked with. */
const PASSPHRASE = 'correct horse battery staple'

/** The zip's bytes, as the person downloads them. */
async function zipBytes(app: { _id: string; name: string; workspaceId: string }, opts: { variantId?: string }): Promise<Uint8Array> {
  const zip = await createRepoArchive(app, {
    ...opts, orgId: 'org-1', passphrase: PASSPHRASE, manifest: opts.variantId ? VARIANT_MANIFEST : MANIFEST,
  })
  return new Uint8Array(await buffer(zip as Readable))
}

/** The zip's files, opened with the passphrase. */
async function zipOf(app: { _id: string; name: string; workspaceId: string }, opts: { variantId?: string }): Promise<Map<string, Buffer>> {
  return openExport(await zipBytes(app, opts), PASSPHRASE)
}

const names = (zip: Map<string, Buffer>) => [...zip.keys()]
const text = (zip: Map<string, Buffer>, name: string) => zip.get(name)!.toString('utf8')

/** A test's file as the repository holds it, linked to a Set. */
function testFile(id: string, name: string, setId?: string): string {
  return serializeTestCase(
    { _id: id, name, workspaceId: 'ws-1', intent: 'happy-path', priority: 'P1', status: 'planned', mcpSteps: [] } as unknown as TestCaseRow,
    setId ? { setId, fieldMappings: {}, overrides: {}, consumption: 'reusable', archived: false } : null,
  )
}

async function commitRepo(slug: string, files: Record<string, string>): Promise<void> {
  const repoPath = getRepoPath(slug)
  for (const [rel, body] of Object.entries(files)) {
    await fsp.mkdir(path.dirname(path.join(repoPath, rel)), { recursive: true })
    await fsp.writeFile(path.join(repoPath, rel), body)
  }
  const g = simpleGit({ baseDir: repoPath })
  await g.init()
  await g.addConfig('user.email', 'test@x.io')
  await g.addConfig('user.name', 'Test')
  await g.add(Object.keys(files))
  await g.commit('init')
}

const column = (name: string, over: Record<string, unknown> = {}) => ({ id: `c-${name}`, name, type: 'string', sensitive: false, system: false, ...over })
const RECEIPT = Buffer.from('%PDF receipt bytes')
const RECEIPT_SHA = createHash('sha256').update(RECEIPT).digest('hex')
const ID_CARD = Buffer.from('PNG id card bytes')
const ID_SHA = createHash('sha256').update(ID_CARD).digest('hex')

describe('createRepoArchive', () => {
  let stateDir: string
  const prevEnv = process.env.OTTOTESTER_STATE_DIR

  beforeEach(async () => {
    stateDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'otto-repoarch-'))
    process.env.OTTOTESTER_STATE_DIR = stateDir
    state.sets.clear()
    state.logins = []
    state.unreadableLogins = []
    state.suites = []
    state.stored.clear()
    state.saves = 0
  })
  afterEach(async () => {
    if (prevEnv === undefined) delete process.env.OTTOTESTER_STATE_DIR
    else process.env.OTTOTESTER_STATE_DIR = prevEnv
    await fsp.rm(stateDir, { recursive: true, force: true }).catch(() => {})
  })

  it('the application download saves first and holds every tracked file at that version, with history, and no run data', async () => {
    const app = { _id: 'testorg-app12345678', name: 'Shop', workspaceId: 'ws-1' }
    const repoPath = getRepoPath(app._id)
    await commitRepo(app._id, {
      'README.md': '# app\n',
      '.gitignore': 'runs/\n.worktrees/\n.auth/\n',
      'tests/_cases/v1/foo.spec.ts': "test('saved', async () => {})\n",
    })
    // Run data and an unsaved change in the working folder.
    await fsp.mkdir(path.join(repoPath, 'runs', 'v1', 'r1'), { recursive: true })
    await fsp.writeFile(path.join(repoPath, 'runs', 'v1', 'r1', 'trace.zip'), 'BINARY-TRACE')
    await fsp.mkdir(path.join(repoPath, '.auth'), { recursive: true })
    await fsp.writeFile(path.join(repoPath, '.auth', 'admin.json'), '{"secret":1}')
    await fsp.writeFile(path.join(repoPath, 'tests/_cases/v1/foo.spec.ts'), 'NOT SAVED\n')

    const zip = await zipOf(app, {})
    expect(state.saves).toBe(1)
    expect(names(zip)).toContain('README.md')
    expect(text(zip, 'tests/_cases/v1/foo.spec.ts')).toBe("test('saved', async () => {})\n")
    expect(names(zip).some((n) => n.startsWith('.git/'))).toBe(true)
    expect(names(zip).some((n) => n.startsWith('runs/') || n.startsWith('.auth/') || n.startsWith('.worktrees/'))).toBe(false)
    const manifest = parseExportManifest(text(zip, 'export.json'))
    expect(manifest).toMatchObject({ formatVersion: EXPORT_FORMAT_VERSION, application: { id: 'app-1', name: 'Shop' } })
    expect(manifest.variant).toBeUndefined()
    expect(manifest.secretsIncluded).toBe(false)
  })

  it('the application download streams files of any size exactly, a large one and an empty one included', async () => {
    const app = { _id: 'testorg-bigfiles1', name: 'Shop', workspaceId: 'ws-1' }
    const big = 'x'.repeat(1_500_000)
    await commitRepo(app._id, {
      'README.md': '# app' + String.fromCharCode(10),
      'tests/_cases/v1/big.spec.ts': big,
      'tests/_cases/v1/empty.yaml': '',
      'tests/_cases/v1/after.yaml': 'name: after',
    })
    const zip = await zipOf(app, {})
    expect(text(zip, 'tests/_cases/v1/big.spec.ts')).toBe(big)
    expect(text(zip, 'tests/_cases/v1/empty.yaml')).toBe('')
    expect(text(zip, 'tests/_cases/v1/after.yaml')).toBe('name: after')
  })

  describe('one variant', () => {
    const app = { _id: 'testorg-twovar1234', name: 'Shop', workspaceId: 'ws-1' }

    async function twoVariantRepo(): Promise<void> {
      await commitRepo(app._id, {
        'README.md': '# app\n',
        'tests/_cases/vA/login.yaml': testFile('tc-login', 'Login', 'set-aaaa1111'),
        'tests/_cases/vA/login.spec.ts': 'test a\n',
        'tests/_cases/vA/suite/nested.yaml': testFile('tc-nested', 'Nested'),
        'tests/_docs/vA/login.md': '# login\n',
        // The repository's own copy of the Set, written earlier.
        'tests/_sets/vA/old-set/data.csv': '$ROW_ID,email\nr1,stale@example.com',
        'tests/_cases/vB/other.yaml': testFile('tc-other', 'Other', 'set-bbbb2222'),
        'tests/_docs/vB/other.md': '# other\n',
        // A folder whose name merely starts with vA must not match.
        'tests/_cases/vAB/x.yaml': testFile('tc-x', 'X'),
      })
      state.sets.set('set-aaaa1111', {
        _id: 'set-aaaa1111', workspaceId: 'ws-1', name: 'Login data',
        columns: [
          column('$CONSUMED', { type: 'boolean', system: true }),
          column('email'),
          column('password', { sensitive: true, default: 'def-pw' }),
          column('receipt', { type: 'file' }),
          column('idCard', { type: 'file', sensitive: true }),
        ],
        rows: [{
          id: 'r1', values: { email: 'fresh@example.com', password: 'pw-secret' }, consumed: true,
          // One file reference, as an upload saves it.
          fileValues: {
            'c-receipt': { sha256: RECEIPT_SHA, size: RECEIPT.length, originalName: 'receipt.pdf', detectedMime: 'application/pdf', uploadedMime: 'application/pdf', scanResult: 'clean', scanProvider: 'mock', uploadedAt: new Date(0) },
            'c-idCard': { sha256: ID_SHA, size: ID_CARD.length, originalName: 'id.png', detectedMime: 'image/png', uploadedMime: 'image/png', scanResult: 'clean', scanProvider: 'mock', uploadedAt: new Date(0) },
          },
        }],
      })
      state.sets.set('set-bbbb2222', { _id: 'set-bbbb2222', workspaceId: 'ws-1', name: 'Other data', columns: [column('$CONSUMED', { type: 'boolean', system: true })], rows: [] })
      state.stored.set(`org-1|set-aaaa1111|c-receipt|${RECEIPT_SHA}`, RECEIPT)
      state.stored.set(`org-1|set-aaaa1111|c-idCard|${ID_SHA}`, ID_CARD)
      state.logins = [{ id: 'login-1', roles: ['Admin'], key: 'admin', steps: [{ name: 'default', method: 'basic', username: 'ada', password: 'pw-login', loginUrl: 'https://app.example.com/login' }] }]
      // A workflow suite on this variant, its labels in a Map as a Mongoose
      // document holds them, and a suite on the other variant.
      state.suites = [
        {
          workspaceId: 'ws-1', variantId: 'vA', name: 'Checkout', description: 'Buy one thing', isWorkflow: true, onMemberFailure: 'skip-rest', ciProtected: true,
          testCaseIds: ['tc-2', 'tc-1'], workflowMetadata: new Map([['tc-2', { stepLabel: 'Sign in' }], ['tc-1', { stepLabel: 'Pay' }]]),
        },
        { workspaceId: 'ws-1', variantId: 'vB', name: 'Other variant', testCaseIds: ['tc-9'] },
      ]
    }

    it("holds that variant's tests, its Test Data read now with each file beside its Set, logins.yaml, suites.yaml and export.json", async () => {
      await twoVariantRepo()
      const zip = await zipOf(app, { variantId: 'vA' })
      const setDir = 'tests/_sets/vA/login-data-set-aaaa'
      expect(names(zip).sort()).toEqual([
        'export.json',
        'logins.yaml',
        'suites.yaml',
        'tests/_cases/vA/login.spec.ts',
        'tests/_cases/vA/login.yaml',
        'tests/_cases/vA/suite/nested.yaml',
        'tests/_docs/vA/login.md',
        `${setDir}/data.csv`,
        `${setDir}/files/${ID_SHA.slice(0, 16)}-id.png`,
        `${setDir}/files/${RECEIPT_SHA.slice(0, 16)}-receipt.pdf`,
        `${setDir}/settings.yaml`,
      ])
      const set = parseTestDataSet(text(zip, `${setDir}/data.csv`), text(zip, `${setDir}/settings.yaml`))
      expect(set.rows[0].values).toEqual({ email: 'fresh@example.com', password: 'pw-secret' })
      expect(zip.get(`${setDir}/files/${RECEIPT_SHA.slice(0, 16)}-receipt.pdf`)!).toEqual(RECEIPT)
      expect(parseLogins(text(zip, 'logins.yaml')).logins.map((l) => l.id)).toEqual(['login-1'])
      expect(parseExportManifest(text(zip, 'export.json')).variant).toEqual({ id: 'vA', name: 'Staging' })
      // This variant's suite only, its members in order, with its settings.
      expect(parseSuites(text(zip, 'suites.yaml'))).toEqual([{
        name: 'Checkout', description: 'Buy one thing', isWorkflow: true, onMemberFailure: 'skip-rest', ciProtected: true,
        testCaseIds: ['tc-2', 'tc-1'], workflowMetadata: { 'tc-2': { stepLabel: 'Sign in' }, 'tc-1': { stepLabel: 'Pay' } },
      }])
    })

    it('holds the main Set of a Set of rows to refuse that a test reads, though no test reads it', async () => {
      await twoVariantRepo()
      state.sets.get('set-aaaa1111')!.refusedRowsOf = 'set-bbbb2222'
      const zip = await zipOf(app, { variantId: 'vA' })
      expect(names(zip)).toContain('tests/_sets/vA/other-data-set-bbbb/settings.yaml')
      const refused = parseTestDataSet(text(zip, 'tests/_sets/vA/login-data-set-aaaa/data.csv'), text(zip, 'tests/_sets/vA/login-data-set-aaaa/settings.yaml'))
      expect(refused.refusedRowsOf).toBe('set-bbbb2222')
    })

    it("holds every secret as saved: secret columns' values, defaults and files, and login secrets", async () => {
      await twoVariantRepo()
      const zip = await zipOf(app, { variantId: 'vA' })
      const setDir = 'tests/_sets/vA/login-data-set-aaaa'
      const set = parseTestDataSet(text(zip, `${setDir}/data.csv`), text(zip, `${setDir}/settings.yaml`))
      expect(set.secretsLeftOut).toBe(false)
      expect(set.rows[0].values.password).toBe('pw-secret')
      expect(set.columns.find((c) => c.name === 'password')!.default).toBe('def-pw')
      expect(zip.get(`${setDir}/files/${ID_SHA.slice(0, 16)}-id.png`)).toEqual(ID_CARD)
      const logins = parseLogins(text(zip, 'logins.yaml'))
      expect(logins.secretsLeftOut).toBe(false)
      expect(logins.logins[0].steps[0].password).toBe('pw-login')
      expect(parseExportManifest(text(zip, 'export.json')).secretsIncluded).toBe(true)
    })

    it('locks every file with the passphrase, and a wrong passphrase opens nothing', async () => {
      await twoVariantRepo()
      const bytes = await zipBytes(app, { variantId: 'vA' })
      const reader = new ZipReader(new Uint8ArrayReader(bytes))
      const entries = await reader.getEntries()
      await reader.close()
      expect(entries.length).toBeGreaterThan(0)
      expect(entries.every((e) => e.encrypted)).toBe(true)
      // File names stay readable; what's in each file is locked.
      expect(entries.map((e) => e.filename)).toContain('logins.yaml')
      await expect(openExport(bytes, 'not the passphrase')).rejects.toBeInstanceOf(WrongPassphraseError)
      await expect(openExport(bytes, 'not the passphrase')).rejects.toThrow('Wrong passphrase.')
    })

    it('refuses a passphrase shorter than 12 characters, before saving anything', async () => {
      await twoVariantRepo()
      await expect(createRepoArchive(app, { variantId: 'vA', orgId: 'org-1', passphrase: 'short pass', manifest: VARIANT_MANIFEST }))
        .rejects.toBeInstanceOf(PassphraseTooShortError)
      expect(state.saves).toBe(0)
    })

    it('refuses rather than leave out an uploaded file it cannot read, or one whose bytes changed', async () => {
      await twoVariantRepo()
      state.stored.clear()
      await expect(createRepoArchive(app, { variantId: 'vA', orgId: 'org-1', passphrase: PASSPHRASE, manifest: VARIANT_MANIFEST })).rejects.toBeInstanceOf(ExportReadError)
      state.stored.set(`org-1|set-aaaa1111|c-receipt|${RECEIPT_SHA}`, Buffer.from('other bytes'))
      await expect(createRepoArchive(app, { variantId: 'vA', orgId: 'org-1', passphrase: PASSPHRASE, manifest: VARIANT_MANIFEST })).rejects.toThrow('do not match')
    })

    it("refuses rather than export a login it can't decrypt, naming it", async () => {
      await twoVariantRepo()
      state.unreadableLogins = ['Shopper']
      await expect(createRepoArchive(app, { variantId: 'vA', orgId: 'org-1', passphrase: PASSPHRASE, manifest: VARIANT_MANIFEST }))
        .rejects.toThrow("The login for Shopper on Staging can't be read, so its password can't be exported. Save it again on the Credentials tab, then export.")
    })

    it('refuses a variant with no files, and an id that could leave the variant folders, before streaming', async () => {
      await twoVariantRepo()
      await expect(createRepoArchive(app, { variantId: 'vNone', orgId: 'org-1', passphrase: PASSPHRASE, manifest: VARIANT_MANIFEST })).rejects.toBeInstanceOf(NothingToExportError)
      await expect(createRepoArchive(app, { variantId: '../vB', orgId: 'org-1', passphrase: PASSPHRASE, manifest: VARIANT_MANIFEST })).rejects.toBeInstanceOf(NothingToExportError)
    })
  })
})

describe('openExport size limit', () => {
  /** A plain zip of the given files. */
  async function plainZip(files: Record<string, Buffer>): Promise<Uint8Array> {
    const writer = new ZipWriter(new Uint8ArrayWriter())
    for (const [name, body] of Object.entries(files)) await writer.add(name, new Uint8ArrayReader(new Uint8Array(body)))
    return writer.close()
  }

  /** Rewrite every size the zip states for its files to `size`, in both
   * the file headers and the closing directory, so a zip can claim to be
   * small while it unpacks to much more. */
  function claimSize(zip: Uint8Array, size: number): Uint8Array {
    const out = Buffer.from(zip)
    for (let i = 0; i + 4 <= out.length; i++) {
      const sig = out.readUInt32LE(i)
      if (sig === 0x04034b50) out.writeUInt32LE(size, i + 22)
      if (sig === 0x02014b50) out.writeUInt32LE(size, i + 24)
    }
    return new Uint8Array(out)
  }

  it('opens a zip under the limit', async () => {
    const files = await openExport(await plainZip({ 'a.txt': Buffer.from('hello') }), undefined, { maxUnpackedBytes: 1024 })
    expect(files.get('a.txt')?.toString()).toBe('hello')
  })

  it('refuses a zip whose stated sizes pass the limit, before unpacking', async () => {
    const zip = await plainZip({ 'a.txt': Buffer.alloc(4096, 1) })
    await expect(openExport(zip, undefined, { maxUnpackedBytes: 1024 })).rejects.toBeInstanceOf(ExportTooLargeError)
  })

  it('refuses a file whose stated size is false, without putting the whole file together', async () => {
    // 8 MB of one byte packs to a few KB; the zip claims each file is 10 bytes.
    const big = Buffer.alloc(8 * 1024 * 1024, 7)
    const zip = claimSize(await plainZip({ 'big.bin': big, 'after.txt': Buffer.from('never read') }), 10)
    const chunks: number[] = []
    const realConcat = Buffer.concat
    const concat = vi.spyOn(Buffer, 'concat').mockImplementation((list, total) => {
      chunks.push(list.length)
      return realConcat(list as Uint8Array[], total)
    })
    try {
      // zip.js stops a file that runs past its stated size, and
      // `openExport` counts each chunk against the limit as a second guard.
      await expect(openExport(zip, undefined, { maxUnpackedBytes: 1024 * 1024 })).rejects.toThrow()
      // No file was put together: the read stopped inside the first one.
      expect(chunks).toEqual([])
    } finally {
      concat.mockRestore()
    }
  })

  it('counts chunks across files against one limit, and stops at the chunk that passes it', async () => {
    const budget = { unpacked: 0, max: 100 }
    const first: Uint8Array[] = []
    const second: Uint8Array[] = []
    const a = cappedWriter(first, budget).getWriter()
    await a.write(new Uint8Array(60))
    await a.close()
    const b = cappedWriter(second, budget).getWriter()
    await b.write(new Uint8Array(30))
    await expect(b.write(new Uint8Array(30))).rejects.toBeInstanceOf(ExportTooLargeError)
    // The chunk that passed the limit was never kept.
    expect(second.map(c => c.length)).toEqual([30])
  })
})
