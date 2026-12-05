/**
 * Read-side helpers for the per-app git repo: surface the commit
 * history for a single test case + read a single revision's content.
 *
 * Sibling to `appRepo.ts` (the write side). Separate file because:
 *   - `appRepo.ts` is already 570+ lines of write-path lifecycle.
 *   - This module is purely read-only — never mutates state — and the
 *     separation lets a reader confirm that at a glance.
 *   - Future paginate/since/until refinements live here without
 *     bloating the write-side surface.
 *
 * Layering: same as `appRepo.ts`. Counts as a "materialized projections"
 * exception per CLAUDE.md — infrastructure that reads the source-of-
 * truth canonical tree to produce a derived view (history) for the UI.
 *
 * Endpoints that consume this:
 *   - `GET /api/test-cases/:id/history`     → listHistoryForTestCase
 *   - `GET /api/test-cases/:id/revisions/:sha` → readRevisionForTestCase
 *   - `POST /api/test-cases/:id/restore/:sha` → readRevisionForTestCase
 *
 * A test's history starts when the test was created. History is read by
 * file path, and a path can outlive the test that used it: delete a test,
 * write a new one with the same name, and both use the same file. Commits
 * older than the test's `createdAt` belong to the earlier test, so the list
 * leaves them out and the revision read refuses them. Telling the two tests
 * apart by date is one comparison; reading each commit's script to find its
 * owner would cost a git read per commit, and older scripts don't all name
 * their test.
 */
import * as fs from 'fs'
import * as path from 'path'
import type { IApplication } from '@server/db/models/index.js'
import type { TestCaseRow } from '@server/db/models/TestCase.js'
import { resolveSlug } from './appRepo.js'
import { canonicalRelpath, firstFormatPlan, parseTestCase } from './serializers.js'
import { getRepoPath } from './stateLayout.js'
import { git } from './gitClient.js'

/** UI-facing categorization of a commit author. Derived from the
 * commit's author email pattern — server-side so the frontend doesn't
 * need to know about the `<phase>@ottotester.local` email convention
 * (the matching author NAME is `ottotester-<phase>` — we classify off
 * the email because it's the more stable key).
 *
 * The frontend's filter-chip union is a STRICT SUBSET of this type
 * (today: All / Manual / Generator / Healer). When adding a new
 * phase, decide explicitly whether it should also become a chip —
 * the chip list is curated, not auto-derived.
 *
 * `planner` is kept in the union because the classifier may still
 * produce it for a one-off raw lookup, but `listHistoryForTestCase`
 * filters planner commits out — planner only touches the .yaml, so
 * the script-pane diff against a planner commit shows no change,
 * which is a confusing UX. If/when we add a plan-pane diff this
 * filter can be removed (and a Planner chip can join the frontend
 * union). */
export type CommitPhase =
  | 'planner'
  | 'generator'
  | 'executor'
  | 'healer'
  | 'system'
  | 'manual-anon' // anonymous `ui-edit` PhaseAuthor (saves from before
                  // manual saves recorded the user, and any future
                  // caller that omits an override)
  | 'manual'      // a real user — name + email come from the commit

export interface HistoryEntry {
  /** Short sha (7 chars) — what the UI displays. */
  sha: string
  /** Full sha — what the UI sends back to fetch revision content. */
  fullSha: string
  /** Subject line of the commit message. */
  message: string
  /** Body of the commit message (everything after the blank line), or
   * empty when there's no body. Surfaced in row hover / details. */
  body: string
  /** ISO 8601 commit date. */
  date: string
  /** Git author name (verbatim from `--format`). For `manual-anon` /
   * phase commits this is the synthetic `ottotester-<phase>` literal;
   * for `manual` it's the real user. */
  authorName: string
  /** Git author email. Used by the classifier — and surfaced for
   * `manual` rows so the UI can show `<name> <email>`. */
  authorEmail: string
  /** Derived bucket — see `CommitPhase`. */
  phase: CommitPhase
}

export interface RevisionContent {
  /** Full sha the content was read at. */
  sha: string
  /** Contents of the canonical .spec.ts at this revision, or `null`
   * if the file didn't exist at this revision (e.g. a planner commit
   * before the script was generated). */
  scriptCode: string | null
  /** Contents of the canonical .yaml at this revision, or `null`
   * if the file didn't exist. */
  yamlContent: string | null
  /** The test file read with `parseTestCase`, or `null` when there's no
   * file or it can't be read. The restore dialog compares two versions'
   * `fields` when they share a format, and their `firstFormatFields` when
   * they don't, so a field the older format couldn't hold doesn't read as a
   * different plan, while a field removed between two files of the same
   * format still does. */
  plan: RevisionPlan | null
}

export interface RevisionPlan {
  /** The format that wrote the file; 0 before formats had a version. */
  format: number
  /** Every field the file holds, its data link left out. */
  fields: Record<string, unknown>
  /** The fields the first format held (`firstFormatPlan`). */
  firstFormatFields: Record<string, unknown>
}

/** A revision's test file read into fields, or null when it can't be. */
function planOf(yamlContent: string | null): RevisionPlan | null {
  if (yamlContent === null) return null
  try {
    const parsed = parseTestCase(yamlContent)
    return {
      format: parsed.formatVersion,
      fields: parsed.testCase,
      firstFormatFields: firstFormatPlan(parsed.testCase),
    }
  } catch {
    return null
  }
}

/**
 * `git log --follow` over both the .yaml AND .spec.ts paths for this
 * test case. Returns every commit that touched either file — matches
 * the user's "history scope" choice: the test case is the unit, not
 * the spec alone.
 *
 * Repo missing (app created but no run yet) → returns `[]` rather than
 * throwing. The UI then renders an empty-history state instead of an
 * error toast — same idempotency posture as `upsertCanonicalOnMain`.
 *
 * Newest commit first (simple-git's default). No pagination yet — a
 * single test case's history maxes out in the tens of commits in
 * practice; if a customer pushes past that we add `?limit` later.
 *
 * Commits made before the test was created are left out: they belong to
 * an earlier test that used the same file (see `historyStartEpoch`).
 */
export async function listHistoryForTestCase(
  app: Pick<IApplication, '_id' | 'name' | 'workspaceId'>,
  tc: Pick<TestCaseRow, '_id' | 'name' | 'file' | 'variantId' | 'createdAt'>,
): Promise<HistoryEntry[]> {
  const slug = await resolveSlug(app)
  const repoPath = getRepoPath(slug)
  if (!fs.existsSync(path.join(repoPath, '.git'))) return []

  const variantDir = path.join('tests', '_cases', tc.variantId)
  const yamlPath = path.posix.join(
    variantDir.replace(/\\/g, '/'),
    canonicalRelpath(tc, 'yaml'),
  )
  const specPath = path.posix.join(
    variantDir.replace(/\\/g, '/'),
    canonicalRelpath(tc, 'spec'),
  )

  // `git log` with --follow accepts ONE path. To cover both files we
  // run two queries and merge by sha. The result set is small (~tens
  // of commits) so the union + dedupe is cheap and clearer than
  // teaching simple-git the OR form.
  //
  // A path with no commits in a non-empty repo exits successfully with
  // empty output — NOT an exception. Anything thrown here is therefore
  // an operational problem (corrupt repo, git unavailable, lock
  // contention) and is left to bubble up to the route, which maps it
  // to a 500 the operator can see.
  const repo = git(repoPath)
  const rawLog = async (filepath: string): Promise<RawCommit[]> => {
    const out = await repo.raw([
      'log',
      '--follow',
      '--pretty=format:' + GIT_LOG_FORMAT,
      '--',
      filepath,
    ])
    return parseRawLog(out)
  }

  const [yamlLog, specLog] = await Promise.all([rawLog(yamlPath), rawLog(specPath)])

  const start = historyStartEpoch(tc.createdAt)
  const bySha = new Map<string, RawCommit>()
  for (const c of [...yamlLog, ...specLog]) {
    if (start !== null && c.committerEpoch < start) continue
    if (!bySha.has(c.fullSha)) bySha.set(c.fullSha, c)
  }

  // Sort newest-first by commit timestamp (UNIX seconds). Same key git
  // would use for a single combined --follow. Stable for ties.
  const merged = [...bySha.values()].sort((a, b) => b.committerEpoch - a.committerEpoch)

  // Two categories of commit are dropped at the list boundary
  // because they are noise from the operator's perspective:
  //
  //   - `planner` only mutates the .yaml; diffing it against the
  //     current spec shows no script change. (If we later add a
  //     plan-pane diff this part can lift and Planner can rejoin
  //     the frontend chip union.)
  //   - `system` is run-lifecycle housekeeping — `checkoutWorktree`
  //     commits every run-start as "run start: from Mongo" with
  //     `system@ottotester.local` as the author, and
  //     `finalizeSuccessfulRun` does the merge with the same
  //     identity. Neither represents content an operator authored;
  //     long-running tests pile up dozens of them and crowd out the
  //     real edits. The first run's bootstrap commit captures the
  //     test case's initial existence; subsequent runs' bootstraps
  //     just snapshot identical (or planner-modified) Mongo state.
  return merged
    .map(toHistoryEntry)
    .filter(e => e.phase !== 'planner' && e.phase !== 'system')
}

/**
 * Read the canonical .yaml and .spec.ts at a specific commit. Both
 * are returned (or `null` per file if it didn't exist at that sha),
 * so the diff view doesn't need a second round trip when the operator
 * switches view modes.
 *
 * Throws on an unknown sha — the route maps that to 404. A commit made
 * before the test was created gets the same answer: it belongs to an
 * earlier test that used the same file, so to this test it is unknown.
 * Restore reads through here, which is what stops it from putting another
 * test's script into this one.
 */
export async function readRevisionForTestCase(
  app: Pick<IApplication, '_id' | 'name' | 'workspaceId'>,
  tc: Pick<TestCaseRow, '_id' | 'name' | 'file' | 'variantId' | 'createdAt'>,
  sha: string,
): Promise<RevisionContent> {
  if (!/^[0-9a-f]{4,40}$/i.test(sha)) {
    throw new Error('invalid sha format')
  }
  const slug = await resolveSlug(app)
  const repoPath = getRepoPath(slug)
  if (!fs.existsSync(path.join(repoPath, '.git'))) {
    throw new Error('repo does not exist')
  }

  const variantDir = path.posix.join('tests', '_cases', tc.variantId)
  const yamlPath = path.posix.join(variantDir, canonicalRelpath(tc, 'yaml'))
  const specPath = path.posix.join(variantDir, canonicalRelpath(tc, 'spec'))

  const repo = git(repoPath)
  // Resolve to a full sha so the response carries the canonical form
  // (matches what listHistory returns and gives `git show` a stable
  // anchor even if the caller passed a short prefix).
  //
  // `--verify` is load-bearing: plain `git rev-parse <hex>` returns
  // the input unchanged when the value LOOKS like a sha but isn't
  // actually in the object DB (git treats it as a raw oid). `--verify`
  // forces a lookup and exits non-zero on unknown.
  let fullSha: string
  try {
    fullSha = (await repo.revparse(['--verify', `${sha}^{commit}`])).trim()
  } catch {
    throw new Error('unknown sha')
  }

  const start = historyStartEpoch(tc.createdAt)
  if (start !== null) {
    const committerEpoch = Number((await repo.raw(['show', '-s', '--format=%ct', fullSha])).trim())
    if (committerEpoch < start) throw new Error('unknown sha')
  }

  const showOrNull = async (filepath: string): Promise<string | null> => {
    try {
      return await repo.raw(['show', `${fullSha}:${filepath}`])
    } catch {
      return null
    }
  }

  // Read each file at the path it had AS OF `fullSha`, following
  // renames. `canonicalRelpath` gives today's path; a revision from
  // before the file was renamed (the flatten-folders migration is the
  // one that trips this in practice) has the file under a different path
  // at its own commit, so a fixed `git show <sha>:<today's-path>` finds
  // nothing and the viewer falls back to an empty pane. The history
  // LISTING already crosses renames with `--follow`; this makes the read
  // follow the same rename instead of assuming today's layout.
  const [specAtSha, yamlAtSha] = await Promise.all([
    pathAtCommit(repo, specPath, fullSha),
    pathAtCommit(repo, yamlPath, fullSha),
  ])

  const [scriptCode, yamlContent] = await Promise.all([
    showOrNull(specAtSha),
    showOrNull(yamlAtSha),
  ])

  return { sha: fullSha, scriptCode, yamlContent, plan: planOf(yamlContent) }
}

// ── internals ──────────────────────────────────────────────────────

/**
 * The first second of a test's own history, as a UNIX time in seconds.
 * Commits from before it were made by an earlier test that used the same
 * file.
 *
 * Git keeps commit times in whole seconds and the database keeps
 * milliseconds, so the creation time is rounded down to its second. A
 * test's first commit can land in the same second it was created, and
 * comparing milliseconds would drop it.
 *
 * `null` when the row has no usable creation date, and then nothing is cut.
 * Showing the whole file history, as before, is the safer miss than hiding
 * a test's own changes.
 */
function historyStartEpoch(createdAt: Date | string | undefined | null): number | null {
  if (!createdAt) return null
  const ms = new Date(createdAt).getTime()
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null
}

/** Per-record format. NUL (`%x00`) separates the six leading scalar
 * fields, then ASCII Record Separator (`%x1e`) terminates the record.
 *
 * The record terminator must differ from the field separator: git
 * outputs records back-to-back with no delimiter between them, and
 * the `%b` body can be empty, so `<...subject>\0<empty body>\0\0`
 * (when terminator was `%x00%x00`) and the next record's leading
 * bytes were indistinguishable. ASCII RS (0x1E) was reserved for
 * exactly this purpose and never appears in legitimate source code
 * or commit messages. */
const GIT_LOG_FORMAT = '%H%x00%h%x00%an%x00%ae%x00%ct%x00%s%x00%b%x1e'

interface RawCommit {
  fullSha: string
  sha: string
  authorName: string
  authorEmail: string
  committerEpoch: number
  subject: string
  body: string
}

function parseRawLog(out: string): RawCommit[] {
  if (!out) return []
  return out
    .split('\x1e')
    .filter(rec => rec.length > 0)
    .map(rec => {
      // Trim any leading whitespace/newlines git may have left between
      // records (the trailer is RS but git can still emit a newline
      // around it depending on platform). Trailing whitespace inside
      // the body is preserved by NOT trimming the whole record.
      const cleaned = rec.replace(/^[\r\n]+/, '')
      const [fullSha, sha, authorName, authorEmail, committerEpochStr, subject, body] =
        cleaned.split('\x00')
      return {
        fullSha: fullSha ?? '',
        sha: sha ?? '',
        authorName: authorName ?? '',
        authorEmail: authorEmail ?? '',
        committerEpoch: Number(committerEpochStr) || 0,
        subject: subject ?? '',
        body: body ?? '',
      }
    })
    .filter(c => c.fullSha.length > 0)
}

/**
 * The path a canonical file had at a specific commit, following renames.
 *
 * `readRevisionForTestCase` resolves a revision by the file's CURRENT
 * canonical path. A revision from before the file was renamed has the
 * file under a different path at its own commit, so reading
 * `git show <sha>:<current-path>` finds nothing and the viewer shows an
 * empty pane. `listHistoryForTestCase` already lists these commits with
 * `--follow`; this walks the same `--follow` history and returns the path
 * the file carried at `fullSha`.
 *
 * `--follow` takes a single path, so callers resolve the spec and the
 * yaml separately. A path with no history in a non-empty repo exits 0
 * with empty output (same as `listHistoryForTestCase`), so a `fullSha`
 * not in the file's follow history — an unrelated sha, or the file did
 * not exist yet — falls through to `currentRelPath`, and the caller's
 * `git show` then correctly yields null for that revision. A genuine git
 * failure (corrupt repo, lock contention, git missing) throws and is left
 * to bubble to the route as a 500, matching `listHistoryForTestCase`
 * rather than masking an operational problem as empty content.
 *
 * Output shape (verified): one record per commit — `\0<fullSha>`, a blank
 * line, then the path `--name-only` prints. Splitting on NUL groups each
 * sha with its path; the `%x00` prefix is what lets the parser tell a sha
 * line from a path line, since canonical paths never start with a NUL.
 */
async function pathAtCommit(
  repo: ReturnType<typeof git>,
  currentRelPath: string,
  fullSha: string,
): Promise<string> {
  const raw = await repo.raw([
    'log', '--follow', '--name-only', '--format=%x00%H', '--', currentRelPath,
  ])
  for (const record of raw.split('\0')) {
    const lines = record.split('\n').map(l => l.trim()).filter(Boolean)
    if (lines.length < 2) continue
    const [sha, ...paths] = lines
    if (sha === fullSha) return paths[0] ?? currentRelPath
  }
  return currentRelPath
}

function toHistoryEntry(c: RawCommit): HistoryEntry {
  return {
    sha: c.sha,
    fullSha: c.fullSha,
    message: c.subject,
    body: c.body.trim(),
    date: new Date(c.committerEpoch * 1000).toISOString(),
    authorName: c.authorName,
    authorEmail: c.authorEmail,
    phase: classifyPhase(c.authorEmail),
  }
}

/** Phase is derived from the synthetic email convention used by
 * `authorIdentity()` in `gitClient.ts`: `<phase>@ottotester.local`.
 * Anything that doesn't match the convention is categorized as a real
 * user. Centralized here so the route layer and tests share one truth. */
export function classifyPhase(email: string): CommitPhase {
  const m = /^([a-z-]+)@ottotester\.local$/i.exec(email)
  if (!m) return 'manual'
  switch (m[1].toLowerCase()) {
    case 'planner':   return 'planner'
    case 'generator': return 'generator'
    case 'executor':  return 'executor'
    case 'healer':    return 'healer'
    case 'system':    return 'system'
    case 'ui-edit':   return 'manual-anon'
    default:          return 'manual'
  }
}
