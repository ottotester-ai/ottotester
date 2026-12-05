/**
 * `ensureNodeModulesLink` makes `@playwright/test` resolvable from a run
 * worktree that lives outside the app tree.
 *
 * A generated Playwright config imports `@playwright/test` by bare name, and a
 * run directory is a git worktree with no `node_modules` of its own. When the
 * state directory is a separate mount, the worktree sits outside the app tree,
 * so Node's upward resolution never reaches the app's `node_modules`. The
 * symlink this helper creates is the only bridge. The first test resolves the
 * package rather than only checking the link exists, because a link can point
 * at a `node_modules` that lacks it. The second shows the call can throw, which
 * is why its caller runs it inside the run's finalizing `try`.
 */
import { mkdtemp, rm, unlink } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { createRequire } from 'node:module'
import { describe, it, expect, afterEach } from 'vitest'
import { ensureNodeModulesLink } from '../executor.js'

let worktree: string | undefined

afterEach(async () => {
  if (!worktree) return
  // Remove the symlink itself first, never recursing through it into the host's
  // real `node_modules` (the junction hazard this repo has hit), then the dir.
  await unlink(path.join(worktree, 'node_modules')).catch(() => {})
  await rm(worktree, { recursive: true, force: true }).catch(() => {})
  worktree = undefined
})

describe('ensureNodeModulesLink', () => {
  it('makes @playwright/test resolve through the linked node_modules from a worktree outside the app tree', async () => {
    // tmpdir is outside the repo — the same shape as a separate state-dir
    // mount, where upward resolution never reaches the app's node_modules.
    const dir = (worktree = await mkdtemp(path.join(tmpdir(), 'otto-worktree-')))

    ensureNodeModulesLink(dir)

    // The package's own files are reachable at the worktree THROUGH the link,
    // not just that a symlink exists: following `node_modules` into the real
    // tree lands on @playwright/test's package.json, so the generated config's
    // bare import has a real target. (Asserted via the worktree path, which is
    // how a spec run from here resolves it, rather than a realpath that pnpm
    // would send off into the workspace store.)
    expect(existsSync(path.join(dir, 'node_modules', '@playwright', 'test', 'package.json'))).toBe(true)

    // And Node resolves the bare specifier from the worktree base.
    expect(() => createRequire(path.join(dir, 'noop.js')).resolve('@playwright/test')).not.toThrow()
  })

  it('throws when it cannot create the link, so the caller must run it where a run is finalized', () => {
    // A path whose parent does not exist cannot receive the symlink. The throw
    // is the reason the orchestrator calls this inside the run's `try`: a
    // failure here has to reach the `finally`, not bypass it.
    const missing = path.join(tmpdir(), 'otto-does-not-exist-xyz', 'child')
    expect(() => ensureNodeModulesLink(missing)).toThrow()
  })
})
