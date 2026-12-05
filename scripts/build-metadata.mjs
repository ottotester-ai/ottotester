#!/usr/bin/env node
/**
 * Host-side build-metadata compute.
 *
 * The localhost backend runs in a docker container (Dockerfile.dev,
 * docker-compose.dev.yml) that has no `.git`. Its runtime git fallbacks
 * — `git describe` for the version, `git rev-list --count` for the
 * build number — therefore throw inside the container, so the version
 * read as the package.json fallback and the build number read as `0`.
 *
 * Fix: compute the metadata HERE, on the host, where `.git` is present,
 * and inject it into the container's environment via the
 * `${BUILD_VERSION:-}` / `${BUILD_NUMBER:-}` placeholders in
 * docker-compose.dev.yml. The runtime already prefers
 * `process.env.BUILD_VERSION` / `BUILD_NUMBER` over its own git
 * fallback, so once the container receives them both just work.
 *
 * This mirrors the two other surfaces that derive the same values:
 *   - the deploy workflow bakes them into the cloud image as ARGs;
 *   - vite.config.ts computes them for the frontend bundle.
 *
 * Pure Node, zero deps, cross-platform — the operator is on Windows, so
 * no bash-isms. `git` invocations go through `execFileSync` (no shell —
 * args passed as an array, never string-interpolated) and degrade
 * gracefully: on a `.git`-less tree (a source tarball) the version
 * falls back to the package.json `version` and the build number to '0',
 * which is exactly the earlier behavior.
 *
 * A later change added the auto-generated release-notes change list.
 * It computes through this same host-compute path — `computeBuildMetadata()`
 * returns a `changes` field and the wrapper (docker-compose-dev.mjs)
 * injects it as one more env var (`BUILD_CHANGES`, JSON-stringified).
 * Keep new derivations in `computeBuildMetadata()` so the wrapper stays
 * a thin env-inject + spawn.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// The git executable — no shell, so the literal name is needed
// (`git.exe` on Windows: `execFileSync` does no PATHEXT resolution
// without a shell).
const GIT = process.platform === 'win32' ? 'git.exe' : 'git'

/** Run a git command from the repo root; return trimmed stdout, or null
 * if git is unavailable / the command fails (e.g. no `.git`). `args` is
 * an array passed straight to git — no shell — so an interpolated value
 * (e.g. a tag name in a `<tag>..HEAD` range) can never be shell-parsed.
 * @param {string[]} args */
function git(args) {
  try {
    return execFileSync(GIT, args, {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return null
  }
}

/** The package.json `version` — the version fallback when git is
 * unavailable. Vestigial as a release signal now, but still the
 * graceful degradation for a `.git`-less tree. */
function packageVersion() {
  try {
    const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'))
    if (pkg && typeof pkg.version === 'string') return pkg.version
  } catch {
    // fall through
  }
  return 'dev'
}

/** Cap on the total number of change-list entries surfaced. A release
 * with more commits than this shows the first CHANGES_CAP and an
 * `overflow` count for the rest — the panel renders "and N more". The
 * change list is a build-time digest, not a full changelog; ~25 is
 * enough to be useful without bloating the env value. */
export const CHANGES_CAP = 25

/**
 * Parse a list of conventional-commit subject lines into the grouped,
 * capped change list.
 *
 * The repo squash-merges PRs one-commit-per-PR with conventional-commit
 * subjects (`feat(#7): …`, `fix(#8): …`, `docs(infra): …`), so the
 * commit log IS a pre-classified change log — no LLM needed. Each
 * subject is split on its `type(scope): ` prefix and bucketed:
 *   - `feat`            -> new
 *   - `fix`             -> fixed
 *   - everything else   -> other  (docs / chore / refactor / test / …)
 * A subject with no recognizable `type:` prefix at all also lands in
 * `other` unchanged — better to surface it than drop it.
 *
 * The `type(scope):` prefix is dropped from the displayed entry; any
 * trailing `(#NNN)` (the squash-merge PR number GitHub appends) is
 * kept — it's the human-useful link back to the PR.
 *
 * Entries past CHANGES_CAP are dropped and counted in `overflow`. The
 * cap applies to the combined total across all three groups, filled in
 * log order (newest first), so the most recent changes always survive.
 *
 * Factored out as an exported pure function so the parse/group/cap
 * logic is unit-testable without spawning git.
 *
 * @param {string[]} subjects - commit subject lines, newest first
 * @returns {{ groups: { new: string[], fixed: string[], other: string[] }, overflow: number }}
 */
export function parseChangeList(subjects) {
  const groups = { new: [], fixed: [], other: [] }
  let kept = 0
  let overflow = 0

  for (const raw of subjects) {
    const commit = classifyCommit(raw)
    if (!commit) continue

    if (kept >= CHANGES_CAP) {
      overflow += 1
      continue
    }

    groups[commit.group].push(commit.entry)
    kept += 1
  }

  return { groups, overflow }
}

/** Conventional-commit prefix: `type` optionally `(scope)`, then `: `. */
const COMMIT_PREFIX = /^([a-zA-Z]+)(?:\(([^)]*)\))?!?:\s+(.+)$/

/**
 * Sort one commit subject into the change list's groups: `feat` is new,
 * `fix` is fixed, anything else (or no prefix at all) is other. Returns
 * the group, the lower-cased type, the scope (`#7`, `auth`, or empty)
 * and the entry with the `type(scope):` prefix dropped. A subject with no
 * recognizable prefix is kept verbatim as the entry. Null for a blank
 * subject.
 *
 * The one copy of this rule for the scripts: the build's change list
 * above and the release-notes draft both sort through it, so the two
 * can't put the same commit in different groups.
 *
 * @param {string} raw - one commit subject line
 * @returns {{ group: 'new' | 'fixed' | 'other', type: string | null, scope: string, entry: string } | null}
 */
export function classifyCommit(raw) {
  const subject = (raw || '').trim()
  if (!subject) return null
  const match = COMMIT_PREFIX.exec(subject)
  const type = match ? match[1].toLowerCase() : null
  return {
    group: type === 'feat' ? 'new' : type === 'fix' ? 'fixed' : 'other',
    type,
    scope: match?.[2]?.trim() ?? '',
    entry: match ? match[3].trim() : subject,
  }
}

/**
 * Compute the auto-generated change list — "what's in this build since
 * the last release".
 *
 * `git log <last tag>..HEAD` against the host's full history; each
 * commit subject is parsed/grouped/capped by parseChangeList(). The
 * last release tag is `git describe --tags --abbrev=0`. When HEAD is
 * exactly on that tag (a release-tagged commit) the range is empty and
 * the list carries no entries — the panel renders "up to date".
 *
 * Degrades gracefully on a `.git`-less tree (a source tarball): no tag
 * resolves, so `since` is empty and all groups are empty — the panel
 * simply shows nothing, exactly as before there was a change list.
 *
 * @returns {{ since: string, groups: { new: string[], fixed: string[], other: string[] }, overflow: number }}
 */
export function computeChangeList() {
  const lastTag = git(['describe', '--tags', '--abbrev=0'])
  if (!lastTag) {
    // No tags reachable (or no `.git`) — nothing to diff against.
    return { since: '', groups: { new: [], fixed: [], other: [] }, overflow: 0 }
  }

  // `%s` is the subject line only. `<tag>..HEAD` is empty when HEAD is
  // the tagged commit, so `log` yields an empty string and the parse
  // returns empty groups.
  const out = git(['log', `${lastTag}..HEAD`, '--pretty=format:%s', '--no-merges'])
  const subjects = out ? out.split('\n') : []
  const { groups, overflow } = parseChangeList(subjects)
  return { since: lastTag, groups, overflow }
}

/**
 * Compute the build metadata derived from git at this moment.
 *
 *   version — `git describe --tags --dirty`:
 *               v0.4.0                 on a release-tagged commit
 *               v0.4.0-7-g<sha>        seven commits past it
 *               v0.4.0-7-g<sha>-dirty  + uncommitted working-tree edits
 *             Falls back to the package.json version if git is absent.
 *   buildNumber — `git rev-list --count HEAD`, the total commit count;
 *             a monotonic value comparable across localhost / dev /
 *             prod. Falls back to '0' if git is absent.
 *   changes — the auto-generated release-notes change list since the
 *             last release tag (see computeChangeList). Empty groups +
 *             empty `since` if git is absent.
 *
 * @returns {{ version: string, buildNumber: string, changes: { since: string, groups: { new: string[], fixed: string[], other: string[] }, overflow: number } }}
 */
export function computeBuildMetadata() {
  const described = git(['describe', '--tags', '--dirty'])
  const count = git(['rev-list', '--count', 'HEAD'])

  return {
    version: described || packageVersion(),
    // Accept a non-negative integer only — guards against unexpected
    // git output baking a bad value into the container env.
    buildNumber: count && /^\d+$/.test(count) ? count : '0',
    changes: computeChangeList(),
  }
}

// When run directly (`node scripts/build-metadata.mjs`), print the
// resolved values — used for the static-verification check and handy
// for ad-hoc inspection. The wrapper imports computeBuildMetadata()
// instead of shelling out to this.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const meta = computeBuildMetadata()
  console.log(`BUILD_VERSION=${meta.version}`)
  console.log(`BUILD_NUMBER=${meta.buildNumber}`)
  console.log(`BUILD_CHANGES=${JSON.stringify(meta.changes)}`)
}
