/**
 * gitClient — thin wrapper around simple-git. Encapsulates the raw worktree
 * commands (simple-git's typed API doesn't cover `git worktree add/remove`)
 * and the per-phase author identity used for blame/log forensics.
 */
import type { Dirent } from 'fs'
import * as fsp from 'fs/promises'
import * as path from 'path'
import { simpleGit, type SimpleGit } from 'simple-git'

export type PhaseAuthor =
  | 'planner'
  | 'generator'
  | 'executor'
  | 'healer'
  | 'system'
  | 'ui-edit'

/** Author identity for a git commit. Two shapes:
 *
 *   - A `PhaseAuthor` literal → resolves to `ottotester-<phase>`
 *     with a `<phase>@ottotester.local` email. The default for
 *     automated phase commits (planner, generator, healer, …) and
 *     for fallback "anonymous" UI edits (when the operator didn't
 *     provide identity).
 *
 *   - A `UserAuthor` object → uses the operator's real name + email
 *     verbatim. The default for UI edits that came through the
 *     save-with-commit-message flow so `git log` and `git blame`
 *     attribute the change to the actual user. The `userId` field
 *     is captured here for cross-referencing audit rows but is NOT
 *     stamped into the git commit (git doesn't have a userId field).
 */
export interface UserAuthor {
  kind: 'user'
  name: string
  email: string
  userId: string
}

export type CommitAuthor = PhaseAuthor | UserAuthor

export function authorIdentity(author: CommitAuthor): { name: string; email: string } {
  if (typeof author === 'string') {
    return {
      name: `ottotester-${author}`,
      email: `${author}@ottotester.local`,
    }
  }
  return { name: author.name, email: author.email }
}

/** The git variables our commits set through `.env()` to stamp who wrote
 * them. simple-git 4 blocks every git variable it is not told to allow, and
 * would throw on these. Nothing else is allowed: the ambient environment's
 * git variables still stay out of the child process, which is the point of
 * the guard. */
const COMMIT_IDENTITY_ENV = ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']

/** The one way this codebase opens a repository, so every caller gets the
 * same allowed environment. */
export function git(repoPath: string): SimpleGit {
  return simpleGit({ baseDir: repoPath, allowEnvironment: COMMIT_IDENTITY_ENV })
}

/** `git worktree add <path> -b <branch> <ref>` — simple-git's typed API
 * doesn't cover this; we go through `raw()`. Branch is created off `ref`. */
export async function worktreeAdd(opts: {
  repoPath: string
  worktreePath: string
  branch: string
  ref: string
}): Promise<void> {
  await git(opts.repoPath).raw([
    'worktree', 'add', opts.worktreePath, '-b', opts.branch, opts.ref,
  ])
}

/** `git worktree remove --force <path>` — `--force` so an in-progress run
 * directory with untracked artifacts is cleaned even though the issue
 * locks artifacts move out before this is called (defense-in-depth).
 *
 * Every link inside the folder is removed first. Git for Windows follows a
 * junction while it deletes a worktree, and deletes what the junction points
 * at. A run folder holds one: its `node_modules` (`ensureNodeModulesLink`),
 * which points at the server's own packages. With the links gone, git meets
 * only real files and folders. If a link can't be removed, this throws before
 * git runs, so git never reaches it. On Linux git doesn't follow links, so
 * there the result is the same as git alone. */
export async function worktreeRemove(opts: {
  repoPath: string
  worktreePath: string
}): Promise<void> {
  await removeLinksInside(opts.worktreePath)
  await git(opts.repoPath).raw([
    'worktree', 'remove', '--force', opts.worktreePath,
  ])
}

/** Remove every symlink and junction under `dir`, at any depth, and leave
 * everything else. Node lists a Windows junction as a symbolic link, and
 * `unlink` removes the link itself, never what it points at, so nothing here
 * follows a link. A folder that is already gone is skipped; git reports a
 * missing worktree itself. Any other failure throws. */
async function removeLinksInside(dir: string): Promise<void> {
  let entries: Dirent[]
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
    throw err
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isSymbolicLink()) {
      await fsp.unlink(full).catch((err: NodeJS.ErrnoException) => {
        throw new Error(
          `Couldn't remove the link ${full} before deleting the run folder, so the folder was kept (${err.code ?? err.message})`,
          { cause: err },
        )
      })
    } else if (entry.isDirectory()) {
      await removeLinksInside(full)
    }
  }
}

/** `git worktree list --porcelain` parsed to (worktreePath, branch). Used
 * by the sweeper to enumerate active worktrees. */
export async function worktreeList(repoPath: string): Promise<Array<{ path: string; branch?: string }>> {
  const out = await git(repoPath).raw(['worktree', 'list', '--porcelain'])
  const blocks = out.split(/\n\n+/).map(b => b.trim()).filter(Boolean)
  const result: Array<{ path: string; branch?: string }> = []
  for (const block of blocks) {
    const wp = block.match(/^worktree\s+(.+)$/m)
    const br = block.match(/^branch\s+refs\/heads\/(.+)$/m)
    if (wp) result.push({ path: wp[1].trim(), branch: br?.[1].trim() })
  }
  return result
}
