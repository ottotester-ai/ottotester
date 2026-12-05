import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as os from 'os'
import * as path from 'path'
import {
  getLiveRunsRoot,
  getStateDir,
  getReposRoot,
  getRepoPath,
  getWorktreePath,
  getArtifactsPath,
  getWorktreeRetentionDays,
} from '@server/infrastructure/git/stateLayout.js'

describe('stateLayout', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    delete process.env.OTTOTESTER_STATE_DIR
    delete process.env.OTTOTESTER_WORKTREE_RETENTION_DAYS
  })

  afterEach(() => {
    process.env = { ...originalEnv }
  })

  it('uses OTTOTESTER_STATE_DIR when set', () => {
    process.env.OTTOTESTER_STATE_DIR = '/var/ottotester-state'
    expect(getStateDir()).toBe(path.resolve('/var/ottotester-state'))
  })

  it('falls back to <cwd> (not <cwd>/tmp) when env is unset', () => {
    // Repos are persistent, not temporary — they don't live under tmp/.
    expect(getStateDir()).toBe(path.resolve(process.cwd()))
  })

  it('treats whitespace-only env as unset', () => {
    process.env.OTTOTESTER_STATE_DIR = '   '
    expect(getStateDir()).toBe(path.resolve(process.cwd()))
  })

  it('composes the repos root, repo path, worktree path, and artifacts path', () => {
    process.env.OTTOTESTER_STATE_DIR = '/state'
    expect(getReposRoot()).toBe(path.resolve('/state', 'repos'))
    expect(getRepoPath('myslug')).toBe(path.resolve('/state', 'repos', 'myslug'))
    // UUID-shape ids only — path-segment validation rejects others.
    // A live run's checkout is outside the saved state, in the machine's
    // temp folder, in a folder of this state folder's own.
    expect(getWorktreePath('myslug', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')).toBe(
      path.join(getLiveRunsRoot(), 'checkouts', 'myslug', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'),
    )
    expect(path.dirname(getLiveRunsRoot())).toBe(os.tmpdir())
    process.env.OTTOTESTER_STATE_DIR = '/other-state'
    const other = getLiveRunsRoot()
    process.env.OTTOTESTER_STATE_DIR = '/state'
    expect(getLiveRunsRoot()).not.toBe(other)
    // The setting wins, as the Compose file's own volume.
    process.env.RUN_CHECKOUT_DIR = '/run-checkouts'
    try {
      expect(getWorktreePath('myslug', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')).toBe(
        path.resolve('/run-checkouts', 'checkouts', 'myslug', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'),
      )
    } finally {
      delete process.env.RUN_CHECKOUT_DIR
    }
    expect(getArtifactsPath('myslug', '11111111-2222-3333-4444-555555555555', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')).toBe(
      path.resolve('/state', 'repos', 'myslug', 'runs', '11111111-2222-3333-4444-555555555555', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'),
    )
  })

  it('rejects path-traversal attempts in runId/variantId', () => {
    expect(() => getWorktreePath('slug', '../etc')).toThrow(/runId/)
    expect(() => getWorktreePath('slug', 'a/b')).toThrow(/runId/)
    expect(() => getWorktreePath('slug', '')).toThrow(/runId/)
    expect(() => getArtifactsPath('slug', '../bad', 'aaaa-bbbb')).toThrow(/variantId/)
    expect(() => getArtifactsPath('slug', 'aaaa-bbbb', '..\\windows')).toThrow(/runId/)
  })

  it('parses OTTOTESTER_WORKTREE_RETENTION_DAYS as integer; defaults to 0', () => {
    expect(getWorktreeRetentionDays()).toBe(0)
    process.env.OTTOTESTER_WORKTREE_RETENTION_DAYS = '7'
    expect(getWorktreeRetentionDays()).toBe(7)
    process.env.OTTOTESTER_WORKTREE_RETENTION_DAYS = 'garbage'
    expect(getWorktreeRetentionDays()).toBe(0)
    process.env.OTTOTESTER_WORKTREE_RETENTION_DAYS = '-3'
    expect(getWorktreeRetentionDays()).toBe(0)
  })
})
