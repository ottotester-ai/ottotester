/**
 * stateLayout — single source of truth for on-disk paths used by the
 * per-app git repo plumbing. Resolves the OttoTester state directory on
 * every call (env override or `process.cwd()` fallback — repos are
 * persistent, not temporary, so they don't live under tmp/) and
 * computes every downstream path off it. Per-call resolution is
 * intentional so tests can mutate process.env between cases without
 * resetting module state.
 *
 * Path-segment validation: variant/run ids passed in from
 * caller-controlled storage could contain separators or traversal
 * sequences. Strict UUID-shape segments only; bad input throws.
 */
import { createHash } from 'crypto'
import * as os from 'os'
import * as path from 'path'

import { assertSafePathSegment } from '../pathSafety.js'

/** Returns the absolute state directory. Read each call so tests can
 * mutate process.env between cases without resetting module state. */
export function getStateDir(): string {
  const fromEnv = process.env.OTTOTESTER_STATE_DIR
  if (fromEnv && fromEnv.trim().length > 0) {
    return path.resolve(fromEnv)
  }
  return path.resolve(process.cwd())
}

export function getReposRoot(): string {
  return path.join(getStateDir(), 'repos')
}

export function getRepoPath(slug: string): string {
  return path.join(getReposRoot(), slug)
}

/**
 * Where live runs keep their checkouts and their users' homes: outside the
 * saved state (`RUN_CHECKOUT_DIR`, or the machine's temp folder). The saved state is closed to
 * every test user, and a run's test code works in its checkout, so the
 * checkout can't live inside it. Nothing here outlives a server restart:
 * startup clears it (`prepareRunUsers` in `infrastructure/playwright/
 * testUser.ts`), and a run's reports are copied into the saved state when
 * it ends. Read on every call, like the state folder.
 */
export function getLiveRunsRoot(): string {
  // `RUN_CHECKOUT_DIR` when set: the shipped Compose file mounts a volume of
  // its own there, so a large run doesn't fill the machine's main disk.
  const set = process.env.RUN_CHECKOUT_DIR?.trim()
  if (set) return path.resolve(set)
  // Otherwise named after the state folder, so two servers (or two test files) with
  // their own state never share or clear each other's live runs.
  const of = createHash('sha256').update(getStateDir()).digest('hex').slice(0, 12)
  return path.join(os.tmpdir(), `ottotester-runs-${of}`)
}

/** The folder of every app's live run checkouts. */
export function getRunCheckoutsRoot(): string {
  return path.join(getLiveRunsRoot(), 'checkouts')
}

export function getWorktreePath(slug: string, runId: string): string {
  assertSafePathSegment(runId, 'runId')
  return path.join(getWorktreesRoot(slug), runId)
}

export function getArtifactsPath(slug: string, variantId: string, runId: string): string {
  assertSafePathSegment(variantId, 'variantId')
  assertSafePathSegment(runId, 'runId')
  return path.join(getRepoPath(slug), 'runs', variantId, runId)
}

export function getRunsRoot(slug: string): string {
  return path.join(getRepoPath(slug), 'runs')
}

/** One app's live run checkouts. */
export function getWorktreesRoot(slug: string): string {
  return path.join(getRunCheckoutsRoot(), slug)
}

/** Worktree retention window in days. 0 = remove on abandon, > 0 = keep
 * for forensic inspection until the sweeper picks them up. */
export function getWorktreeRetentionDays(): number {
  const raw = process.env.OTTOTESTER_WORKTREE_RETENTION_DAYS
  if (!raw) return 0
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) && n >= 0 ? n : 0
}
