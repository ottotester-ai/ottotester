/**
 * backfillTestDocs — materialize the human-readable Markdown docs
 * (`tests/_docs/`) into existing app git mirrors that predate the feature.
 *
 * Going forward the docs are written by `materializeAppIntoWorktree` (runs,
 * reconciles) and `upsertCanonicalOnMain` (UI edits), so new activity
 * produces them naturally. This pass adds them to repos materialized BEFORE
 * the feature, so the repo download carries them immediately.
 *
 * Bounded on every boot: an app is SKIPPED (no `syncApplicationToMain`, no
 * git work) when its repo already has a `tests/_docs/` directory or has no
 * repo yet — so once an app carries docs, the pass costs a single
 * `fs.existsSync`. Only pre-feature repos missing `_docs` do work, once.
 * Idempotent + fail-soft: a per-app error is logged and the pass continues.
 */
import * as fs from 'fs'
import * as path from 'path'

import { Application } from '@server/db/models/Application.js'
import { resolveSlug, syncApplicationToMain } from '@server/infrastructure/git/appRepo.js'
import { getRepoPath } from '@server/infrastructure/git/stateLayout.js'

// Customer-visible in the per-app git history / repo download — kept plain.
const COMMIT_MESSAGE = 'Add readable Markdown for each test'

export interface BackfillTestDocsResult {
  appsScanned: number
  appsCommitted: number
  /** Apps skipped because their repo already has `_docs` (or has no repo). */
  appsSkipped: number
  appsErrored: number
}

export async function backfillTestDocs(
  log: (level: 'info' | 'warn' | 'error', msg: string) => void = () => {},
): Promise<BackfillTestDocsResult> {
  const result: BackfillTestDocsResult = {
    appsScanned: 0,
    appsCommitted: 0,
    appsSkipped: 0,
    appsErrored: 0,
  }

  const apps = await Application.find({})
    .select('_id name workspaceId')
    .lean<Array<{ _id: string; name: string; workspaceId: string }>>()

  for (const app of apps) {
    result.appsScanned++
    try {
      const repoPath = getRepoPath(await resolveSlug(app))
      // Bounded gate: skip apps with no repo yet, or that already carry docs.
      if (
        !fs.existsSync(path.join(repoPath, '.git')) ||
        fs.existsSync(path.join(repoPath, 'tests', '_docs'))
      ) {
        result.appsSkipped++
        continue
      }
      const r = await syncApplicationToMain(app, COMMIT_MESSAGE, 'system')
      if (r.committed) {
        result.appsCommitted++
        log('info', `[${app.name}] materialized test docs`)
      } else {
        result.appsSkipped++
      }
    } catch (err) {
      result.appsErrored++
      log('error', `[${app.name}] doc backfill failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  return result
}
