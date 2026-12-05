/**
 * Migrate git mirror repo directories from the v1 name-derived slug
 * (`<orgName>-<appName>-<id8>`) to the v2 id-only slug
 * (`<orgId8>-<appId8>`). Boot-time migration; idempotent.
 *
 * Why
 * ────
 * The v1 slug embedded org and app NAMES. Renaming the org or the
 * app would change the slug, which would change the on-disk path
 * `apps/server/repos/<slug>/`. The next git op then init'd an empty
 * repo at the new path and the rename silently orphaned all the
 * test commit history. See `canonicalNames.ts` + ADR follow-up for
 * the full rationale.
 *
 * v2 makes the bug structurally impossible: slug is the id pair, so
 * renames at any tier leave it stable. This migration is the
 * one-shot rename of every existing repo directory from its v1
 * slug to its v2 slug.
 *
 * Strategy
 * ────────
 * 1. List every directory under `apps/server/repos/`.
 * 2. For each directory:
 *    - Try the v2-already case first: parse the dir name as
 *      `<8-hex>-<8-hex>` — if it matches and an Application exists
 *      with that id prefix, the dir is already migrated; skip.
 *    - Otherwise, try to back-resolve the v1 slug to an Application
 *      by matching its trailing 8-hex id segment against existing
 *      `_id`s. If exactly one Application matches, compute its v2
 *      slug and `fs.rename` the directory.
 *    - If zero or multiple Applications match (ambiguous v1 dir,
 *      orphaned dir, manual operator dir), log and skip. The dir
 *      stays on disk; ops can investigate.
 * 3. If the target v2 slug directory ALREADY exists (e.g. partial
 *    earlier migration + a manual rename), log a conflict and
 *    skip — refuse to overwrite an existing tree.
 *
 * Failure mode
 * ────────────
 * Migration runs at boot; errors are logged but don't fail boot.
 * A failed-to-rename dir is just an unreachable orphan — the new
 * git path will init fresh and the old history is recoverable by
 * an operator with `mv` access. Best-effort matches the rest of
 * the boot-migration suite (backfillWelcomeEmailSentAt, etc.).
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { Application } from '@server/db/models/Application.js'
import { Workspace } from '@server/db/models/Workspace.js'
import { appRepoSlug } from '@server/infrastructure/git/canonicalNames.js'
// `getReposRoot` reads OTTOTESTER_STATE_DIR — the same env override
// the rest of the git mirror code honors. Using the shared helper
// is load-bearing: a deployment that sets OTTOTESTER_STATE_DIR
// would otherwise have this migration scan the wrong directory
// (process.cwd()/repos) while runtime git operations target the
// configured state dir.
import { getReposRoot } from '@server/infrastructure/git/stateLayout.js'

export interface SlugMigrationResult {
  /** Number of directories successfully renamed v1 → v2. */
  renamed: number
  /** Number of directories already in v2 shape and left alone. */
  alreadyMigrated: number
  /** Number of directories where the back-resolve couldn't find a
   * unique Application — skipped, dir left as-is. */
  ambiguous: number
  /** Number of directories where v2 target already existed — skipped
   * to avoid overwriting a partially-migrated state. */
  conflicts: number
}

const V2_SLUG_RE = /^[a-f0-9]{8}-[a-f0-9]{8}$/i

/** Walk `repos/` and rename every v1 directory to its v2 slug.
 * Safe to re-run. */
export async function migrateGitRepoSlugs(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<SlugMigrationResult> {
  const result: SlugMigrationResult = {
    renamed: 0,
    alreadyMigrated: 0,
    ambiguous: 0,
    conflicts: 0,
  }

  const reposRoot = getReposRoot()
  if (!fs.existsSync(reposRoot)) {
    log('info', `repos dir ${reposRoot} does not exist; nothing to migrate`)
    return result
  }

  let entries: fs.Dirent[]
  try {
    entries = await fsp.readdir(reposRoot, { withFileTypes: true })
  } catch (err) {
    log('warn', `failed to readdir ${reposRoot}: ${err instanceof Error ? err.message : String(err)}`)
    return result
  }

  // Pre-load every Application id once. We use the first 8 chars of
  // each id as the back-resolution key — that's the same shortening
  // the v1 slug formula did, so we can match v1 dirs by their
  // trailing `-<id8>` segment. Wrapped in try/catch so a transient
  // Mongo blip never blocks server boot — the rest of the boot
  // migrations follow the same fail-soft contract.
  const byIdPrefix = new Map<string, Array<{ _id: string; workspaceId: string }>>()
  try {
    const allApps = await Application.find({}, { _id: 1, workspaceId: 1 }).lean()
    for (const app of allApps) {
      const id8 = String(app._id).replace(/-/g, '').slice(0, 8).toLowerCase()
      const list = byIdPrefix.get(id8) ?? []
      list.push({ _id: String(app._id), workspaceId: String(app.workspaceId) })
      byIdPrefix.set(id8, list)
    }
  } catch (err) {
    log('warn', `Application.find failed: ${err instanceof Error ? err.message : String(err)}; skipping migration this boot`)
    return result
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dirName = entry.name

    // v2-already path: dir name matches `<8hex>-<8hex>` AND the
    // appId prefix maps to a known Application. Leave it.
    if (V2_SLUG_RE.test(dirName)) {
      const [, appId8] = dirName.split('-')
      const candidates = byIdPrefix.get(appId8?.toLowerCase() ?? '') ?? []
      if (candidates.length >= 1) {
        result.alreadyMigrated++
        continue
      }
      // Looks like v2 shape but doesn't resolve to a known app —
      // treat as orphan, leave it for ops.
      log('warn', `repo dir '${dirName}' has v2 shape but no matching Application; skipping`)
      result.ambiguous++
      continue
    }

    // v1 path: trailing `-<8hex>` is the appId prefix.
    const segments = dirName.split('-')
    const tail = segments[segments.length - 1]
    if (!tail || !/^[a-f0-9]{8}$/i.test(tail)) {
      log('warn', `repo dir '${dirName}' doesn't end in a -<8hex> id segment; skipping (manual operator dir?)`)
      result.ambiguous++
      continue
    }
    const candidates = byIdPrefix.get(tail.toLowerCase()) ?? []
    if (candidates.length === 0) {
      log('warn', `repo dir '${dirName}' has no matching Application by id prefix '${tail}'; skipping (orphaned)`)
      result.ambiguous++
      continue
    }
    if (candidates.length > 1) {
      log('warn', `repo dir '${dirName}' matches ${candidates.length} Applications by id prefix '${tail}'; skipping`)
      result.ambiguous++
      continue
    }

    const app = candidates[0]!
    // Compute the v2 slug. We need the orgId, which lives on the
    // Workspace doc — single point lookup.
    let orgId = ''
    try {
      const ws = await Workspace.findById(app.workspaceId).select('orgId').lean()
      if (ws?.orgId) orgId = String(ws.orgId)
    } catch (err) {
      log('warn', `repo dir '${dirName}': workspace lookup failed (${err instanceof Error ? err.message : String(err)}); skipping`)
      result.ambiguous++
      continue
    }
    const newSlug = appRepoSlug({ orgId, appId: app._id })

    if (newSlug === dirName) {
      // Hash collision case — v1 happened to produce the same
      // string. Nothing to do.
      result.alreadyMigrated++
      continue
    }

    const oldPath = path.join(reposRoot, dirName)
    const newPath = path.join(reposRoot, newSlug)

    if (fs.existsSync(newPath)) {
      log('warn', `repo dir '${dirName}' → '${newSlug}': target already exists; skipping (partial earlier migration?)`)
      result.conflicts++
      continue
    }

    try {
      await fsp.rename(oldPath, newPath)
      log('info', `renamed repo dir '${dirName}' → '${newSlug}' (app ${app._id})`)
      result.renamed++
    } catch (err) {
      log('warn', `failed to rename '${dirName}' → '${newSlug}': ${err instanceof Error ? err.message : String(err)}`)
      result.ambiguous++
    }
  }

  return result
}
