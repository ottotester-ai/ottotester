/**
 * migrateGitRepoSlugs — pin the boot-migration behavior that
 * renames git-mirror dirs from the v1 name-derived slug to the v2
 * id-only slug. The migration is best-effort and idempotent; tests
 * cover every "case kind" the rename code distinguishes:
 *
 *   - v1 dir + uniquely-matching Application id8 → rename to v2
 *   - v1 dir + zero / multiple matching apps → skip (ambiguous)
 *   - v2 dir + matching app → leave (already migrated)
 *   - v2 dir + no matching app → skip (orphaned)
 *   - v1 dir would rename to a v2 path that already exists → skip
 *     (conflict)
 *   - missing repos/ root → no-op
 *
 * Filesystem is real (fs.mkdir + fs.rename on a tmp dir under
 * `process.cwd()`); the Application + Workspace models are mocked
 * so the test doesn't need Mongo.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

// Each test cwds into its own tmp dir so the migration finds
// THAT dir's `repos/` and doesn't touch the real repo tree on
// disk. process.cwd() is the only thing the migration reads to
// find the root, so chdir is the cheapest isolation.
const originalCwd = process.cwd()
let tmpRoot: string
let reposDir: string

const mockApplicationFind = vi.fn()
const mockWorkspaceFindById = vi.fn()

vi.mock('@server/db/models/Application.js', () => ({
  Application: {
    find: (...args: unknown[]) => mockApplicationFind(...args),
  },
}))

vi.mock('@server/db/models/Workspace.js', () => ({
  Workspace: {
    findById: (...args: unknown[]) => mockWorkspaceFindById(...args),
  },
}))

const { migrateGitRepoSlugs } = await import('../migrateGitRepoSlugs.js')

beforeEach(async () => {
  tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'slug-mig-'))
  reposDir = path.join(tmpRoot, 'repos')
  process.chdir(tmpRoot)
  mockApplicationFind.mockReset()
  mockWorkspaceFindById.mockReset()
  // Default: no apps, no workspaces. Tests override per-case.
  mockApplicationFind.mockReturnValue({ lean: async () => [] })
  mockWorkspaceFindById.mockReturnValue({
    select: () => ({ lean: async () => null }),
  })
})

afterEach(async () => {
  process.chdir(originalCwd)
  try {
    await fsp.rm(tmpRoot, { recursive: true, force: true })
  } catch {
    /* best-effort cleanup */
  }
  vi.restoreAllMocks()
})

function applicationFindReturns(rows: Array<{ _id: string; workspaceId: string }>) {
  mockApplicationFind.mockReturnValue({ lean: async () => rows })
}

function workspaceFindByIdReturns(orgId: string | null) {
  mockWorkspaceFindById.mockReturnValue({
    select: () => ({ lean: async () => (orgId ? { orgId } : null) }),
  })
}

describe('migrateGitRepoSlugs — no-op cases', () => {
  it('returns zero-counts when repos/ does not exist', async () => {
    const result = await migrateGitRepoSlugs()
    expect(result).toEqual({
      renamed: 0,
      alreadyMigrated: 0,
      ambiguous: 0,
      conflicts: 0,
    })
  })

  it('returns zero-counts when repos/ is empty', async () => {
    await fsp.mkdir(reposDir, { recursive: true })
    const result = await migrateGitRepoSlugs()
    expect(result.renamed).toBe(0)
    expect(result.alreadyMigrated).toBe(0)
  })
})

describe('migrateGitRepoSlugs — v1 → v2 happy path', () => {
  it('renames a single matching v1 dir to its v2 slug', async () => {
    await fsp.mkdir(path.join(reposDir, 'acme-marketing-deadbeef'), { recursive: true })
    // Sentinel file so we can verify the rename moved the content.
    await fsp.writeFile(
      path.join(reposDir, 'acme-marketing-deadbeef', 'sentinel.txt'),
      'content',
    )

    applicationFindReturns([
      { _id: 'deadbeef-aaaa-bbbb-cccc-dddddddddddd', workspaceId: 'ws-1' },
    ])
    workspaceFindByIdReturns('61b3f2a8000000000000000000000000')

    const result = await migrateGitRepoSlugs()
    expect(result.renamed).toBe(1)
    expect(result.ambiguous).toBe(0)
    // New dir exists with the sentinel content; old dir is gone.
    const newDir = path.join(reposDir, '61b3f2a8-deadbeef')
    expect(fs.existsSync(newDir)).toBe(true)
    expect(await fsp.readFile(path.join(newDir, 'sentinel.txt'), 'utf8')).toBe('content')
    expect(fs.existsSync(path.join(reposDir, 'acme-marketing-deadbeef'))).toBe(false)
  })
})

describe('migrateGitRepoSlugs — ambiguous + orphaned cases', () => {
  it('skips a v1 dir whose id-segment matches no Application', async () => {
    await fsp.mkdir(path.join(reposDir, 'acme-marketing-deadbeef'), { recursive: true })
    applicationFindReturns([])

    const result = await migrateGitRepoSlugs()
    expect(result.ambiguous).toBe(1)
    expect(result.renamed).toBe(0)
    // Dir untouched.
    expect(fs.existsSync(path.join(reposDir, 'acme-marketing-deadbeef'))).toBe(true)
  })

  it('skips a v1 dir whose id-segment matches MULTIPLE Applications', async () => {
    await fsp.mkdir(path.join(reposDir, 'acme-marketing-deadbeef'), { recursive: true })
    // Two distinct apps share the first 8 hex chars of their id —
    // rare but possible with UUID v4 collisions or with hand-
    // seeded ids. Migration refuses to guess.
    applicationFindReturns([
      { _id: 'deadbeef-aaaa-bbbb-cccc-111111111111', workspaceId: 'ws-1' },
      { _id: 'deadbeef-bbbb-cccc-dddd-222222222222', workspaceId: 'ws-2' },
    ])

    const result = await migrateGitRepoSlugs()
    expect(result.ambiguous).toBe(1)
    expect(result.renamed).toBe(0)
  })

  it('skips a v1 dir without a -<8hex> tail (manual operator dir, junk)', async () => {
    await fsp.mkdir(path.join(reposDir, 'random-manual-dir'), { recursive: true })
    const result = await migrateGitRepoSlugs()
    expect(result.ambiguous).toBe(1)
    expect(fs.existsSync(path.join(reposDir, 'random-manual-dir'))).toBe(true)
  })
})

describe('migrateGitRepoSlugs — v2 cases', () => {
  it('leaves a v2-shaped dir alone when its app id matches', async () => {
    await fsp.mkdir(path.join(reposDir, '61b3f2a8-deadbeef'), { recursive: true })
    applicationFindReturns([
      { _id: 'deadbeef-aaaa-bbbb-cccc-dddddddddddd', workspaceId: 'ws-1' },
    ])
    workspaceFindByIdReturns('61b3f2a8000000000000000000000000')

    const result = await migrateGitRepoSlugs()
    expect(result.alreadyMigrated).toBe(1)
    expect(result.renamed).toBe(0)
    expect(fs.existsSync(path.join(reposDir, '61b3f2a8-deadbeef'))).toBe(true)
  })

  it('treats a v2-shaped dir with no matching app as ambiguous (orphan)', async () => {
    await fsp.mkdir(path.join(reposDir, '12345678-aaaaaaaa'), { recursive: true })
    applicationFindReturns([])

    const result = await migrateGitRepoSlugs()
    expect(result.ambiguous).toBe(1)
    expect(result.alreadyMigrated).toBe(0)
  })
})

describe('migrateGitRepoSlugs — conflict (target already exists)', () => {
  it('refuses to overwrite a pre-existing v2 dir', async () => {
    // Two dirs on disk: the v1 source AND the v2 target the
    // rename would land in. Migration must refuse to overwrite.
    await fsp.mkdir(path.join(reposDir, 'acme-marketing-deadbeef'), { recursive: true })
    await fsp.mkdir(path.join(reposDir, '61b3f2a8-deadbeef'), { recursive: true })
    await fsp.writeFile(
      path.join(reposDir, '61b3f2a8-deadbeef', 'existing.txt'),
      'do-not-overwrite',
    )

    applicationFindReturns([
      { _id: 'deadbeef-aaaa-bbbb-cccc-dddddddddddd', workspaceId: 'ws-1' },
    ])
    workspaceFindByIdReturns('61b3f2a8000000000000000000000000')

    const result = await migrateGitRepoSlugs()
    expect(result.conflicts).toBe(1)
    expect(result.renamed).toBe(0)
    // v1 dir still there (source untouched).
    expect(fs.existsSync(path.join(reposDir, 'acme-marketing-deadbeef'))).toBe(true)
    // v2 dir's existing content preserved.
    expect(
      await fsp.readFile(path.join(reposDir, '61b3f2a8-deadbeef', 'existing.txt'), 'utf8'),
    ).toBe('do-not-overwrite')
  })
})

describe('migrateGitRepoSlugs — idempotency', () => {
  it('re-running after a successful migration is a no-op (alreadyMigrated counter only)', async () => {
    await fsp.mkdir(path.join(reposDir, 'acme-marketing-deadbeef'), { recursive: true })
    applicationFindReturns([
      { _id: 'deadbeef-aaaa-bbbb-cccc-dddddddddddd', workspaceId: 'ws-1' },
    ])
    workspaceFindByIdReturns('61b3f2a8000000000000000000000000')

    const first = await migrateGitRepoSlugs()
    expect(first.renamed).toBe(1)

    const second = await migrateGitRepoSlugs()
    expect(second.renamed).toBe(0)
    expect(second.alreadyMigrated).toBe(1)
  })
})
