/**
 * One-shot canonical-YAML re-sweep.
 *
 * Background
 * ──────────
 * The canonical TestCase YAML used to carry both `steps:` /
 * `expectedResult:` (legacy) and `mcpSteps:` (structured). The legacy
 * fields are gone from the schema AND from `serializeTestCase`, so
 * every NEW canonical write produces the mcpSteps-only shape. Existing
 * on-disk YAMLs still carry the legacy fields — they'd only get the
 * cleanup naturally as each test case happens to be edited / re-run.
 *
 * The user picked the one-shot path (over phase-out organically) so the
 * shape transition lands as a single commit per app rather than a
 * trickle of mixed-shape commits over weeks. This module walks every
 * Application's per-app repo, re-serializes every TestCase's YAML in
 * place, and commits the diff under a single canonical message.
 *
 * Strategy
 * ────────
 * Per Application:
 *   1. Resolve the on-disk repo path. Skip if no repo materialized yet
 *      (app exists in Mongo but no run has run yet — the repo doesn't
 *      get created until the first materializer call).
 *   2. `git checkout main` so writes land on the canonical branch
 *      regardless of any leftover worktree state.
 *   3. Walk every TestCase for the app's variants. For each:
 *      - Compute the new YAML body via `buildTestCaseFiles`, the builder
 *        every writer of the repository uses.
 *      - Read the existing on-disk YAML (if any).
 *      - When the content differs, write the new bytes.
 *   4. Stage `tests/_cases/` and commit ONLY if anything changed.
 *      `commitIfChanged` semantics — no diff means no commit, so
 *      re-running this migration after a clean pass is a no-op.
 *
 * Idempotency
 * ───────────
 * Skipping when on-disk content matches means re-running visits every
 * file but writes nothing and commits nothing. Safe to run on every
 * boot. The cost is a sequential per-app + per-TestCase read of the
 * existing YAML and a string compare against the serializer's output;
 * no writes, no commits, no git churn when nothing has drifted. If
 * the per-boot scan ever shows up in operator boot-time profiling,
 * add a "done-at" marker (env var or AppSettings row) and gate the
 * scan on its absence — until then the simplicity is worth the
 * cycles.
 *
 * Failures
 * ────────
 * Errors during one app's re-sweep are logged and the migration moves
 * on to the next app. We do NOT abort the entire migration on one bad
 * repo — the goal is partial-progress over none.
 */
import * as fs from 'fs'
import * as fsp from 'fs/promises'
import * as path from 'path'
import mongoose from 'mongoose'
import { Application } from '@server/db/models/Application.js'
import { TestCase, type TestCaseRow } from '@server/db/models/TestCase.js'
import { canonicalRelpath } from '@server/infrastructure/git/serializers.js'
import { buildTestCaseFiles, inSaveQueue, resolveSlug } from '@server/infrastructure/git/appRepo.js'
import { git as openRepo } from '@server/infrastructure/git/gitClient.js'
import { getRepoPath } from '@server/infrastructure/git/stateLayout.js'

export interface ResweepResult {
  /** Number of Applications visited. */
  appsScanned: number
  /** Number of Applications whose repo wasn't materialized yet (skipped). */
  appsSkippedNoRepo: number
  /** Number of TestCase YAMLs rewritten across all apps. */
  filesRewritten: number
  /** Number of Applications whose re-sweep ended with a commit. */
  appsCommitted: number
  /** Apps whose re-sweep errored — the error is logged and the
   * migration moves on. */
  appsErrored: number
}

// The re-sweep brings any test file written in an older format up to
// date, not only the first format change it was written for, so the
// message says that.
const COMMIT_MESSAGE = 'chore: rewrite test files in the current format'

export async function resweepCanonicalYaml(
  log: (level: 'info' | 'warn' | 'error', msg: string) => void = () => {},
): Promise<ResweepResult> {
  const db = mongoose.connection.db
  if (!db) throw new Error('[resweepCanonicalYaml] mongoose.connection.db is undefined')

  const result: ResweepResult = {
    appsScanned: 0,
    appsSkippedNoRepo: 0,
    filesRewritten: 0,
    appsCommitted: 0,
    appsErrored: 0,
  }

  const apps = await Application.find({})
    .select('_id name workspaceId')
    .lean<Array<{ _id: string; name: string; workspaceId: string }>>()

  for (const app of apps) {
    result.appsScanned++
    try {
      const slug = await resolveSlug(app)
      const repoPath = getRepoPath(slug)
      if (!fs.existsSync(path.join(repoPath, '.git'))) {
        result.appsSkippedNoRepo++
        continue
      }

      // In the app's save queue, so the re-sweep never mixes its files into
      // another save's commit.
      await inSaveQueue(String(app._id), async () => {
        const git = openRepo(repoPath)
        await git.checkout('main')

        const cases = await TestCase.find({ applicationId: app._id }).lean<TestCaseRow[]>()
        // The same builder as the full sync and a single test's write, so the
        // re-sweep keeps each test's data link rather than writing it out.
        const caseFiles = await buildTestCaseFiles(cases)
        let rewrittenForApp = 0
        for (const tc of cases) {
          const variantCasesDir = path.join(repoPath, 'tests', '_cases', tc.variantId)
          const yamlAbs = path.join(variantCasesDir, canonicalRelpath(tc, 'yaml'))
          const newContent = caseFiles.get(tc._id)!
          let existing: string | null = null
          try {
            existing = await fsp.readFile(yamlAbs, 'utf8')
          } catch (err) {
            // ENOENT → no file yet; treat as different so we write fresh.
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
          }
          if (existing === newContent) continue
          await fsp.mkdir(path.dirname(yamlAbs), { recursive: true })
          await fsp.writeFile(yamlAbs, newContent, 'utf8')
          rewrittenForApp++
        }

        if (rewrittenForApp === 0) return

        // Stage canonical-only paths and commit. Mirrors the discipline of
        // `commitIfChanged` in appRepo.ts — never `git add -A` here, the
        // worktree may also hold runtime artifacts that should NEVER
        // get committed.
        await git.add(['tests/_cases'])
        const status = await git.status()
        const dirty =
          status.created.length + status.modified.length + status.deleted.length +
          status.renamed.length + status.staged.length + status.not_added.length
        if (dirty === 0) {
          // Files written but staging picked nothing up — e.g. the writes
          // produced no actual diff because the file content was a no-op.
          // Defensive: don't try to commit empty.
          return
        }
        await git
          .env('GIT_AUTHOR_NAME', 'ottotester migration')
          .env('GIT_AUTHOR_EMAIL', 'migration@ottotester.local')
          .env('GIT_COMMITTER_NAME', 'ottotester migration')
          .env('GIT_COMMITTER_EMAIL', 'migration@ottotester.local')
          .commit(COMMIT_MESSAGE)
        result.appsCommitted++
        result.filesRewritten += rewrittenForApp
        log('info', `[${app.name}] re-swept ${rewrittenForApp} canonical YAML(s) and committed`)
      })
    } catch (err) {
      result.appsErrored++
      log('error', `[${app.name}] re-sweep failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  return result
}
