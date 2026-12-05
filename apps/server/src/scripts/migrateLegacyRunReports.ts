/**
 * migrateLegacyRunReports — one-time migration of run reports written
 * before the RunArtifactStore existed into that store.
 *
 * Background
 * ----------
 * Before the `RunArtifactStore` existed, a finished
 * run's Playwright outputs (`html-report`, `test-results`, `traces`)
 * were left on disk inside the per-app git mirror. The current report
 * route reads from the store under the orgId-led UUID key
 *
 *   runs/<orgId>/<workspaceId>/<applicationId>/<variantId>/<runId>/<relPath>
 *
 * so every historical (pre-store) run's "detailed report" 404s — its
 * artifacts were never written to the store.
 *
 * Legacy on-disk layout (traced from `infrastructure/git/stateLayout.ts`
 * — `getArtifactsPath(slug, variantId, runId)`):
 *
 *   <stateDir>/repos/<orgId8>-<appId8>/runs/<variantId>/<runId>/
 *       html-report/   test-results/   traces/
 *
 * Note the extra directory level vs the store's per-run root: the
 * legacy `runs/` nests `<variantId>/<runId>/`, whereas the store's
 * per-run key already carries the variant as its own key segment.
 * The `<orgId8>-<appId8>` repo dir name is the git-repo slug (an
 * `appRepoSlug` id pair) — opaque, and NOT used by the migration; the
 * authoritative ids are resolved from Mongo via the runId.
 *
 * What this script does
 * ---------------------
 * For every legacy run directory under `repos/<slug>/runs/<variantId>/
 * <runId>/`:
 *   1. Resolve `{ applicationId, variantId, workspaceId }` from the
 *      TestRun document (keyed by `runId`), then the workspace's
 *      `orgId`. Together these form a `RunArtifactRef`.
 *   2. Copy the run's artifact subdirs into the store, reusing
 *      `uploadRunArtifacts` (which calls the store's `putTree`). The
 *      legacy source is never deleted — copy only.
 *
 * Idempotent: `putTree` overwrites file-by-file, so a run already in
 * the store is cleanly re-copied, never duplicated. Re-running is safe.
 *
 * Graceful skips: a legacy run dir whose TestRun document no longer
 * exists in Mongo (deleted run) is skipped + logged; one bad entry
 * never aborts the pass.
 *
 * Targets whatever store `getRunArtifactStore()` resolves from env —
 * disk locally, S3 in cloud. It is an OPERATOR-RUN, PER-ENVIRONMENT
 * script: localhost and each cloud box hold their own legacy artifacts
 * on disk, so it must be run once on every environment that has them.
 *
 * Usage:
 *   npx tsx apps/server/src/scripts/migrateLegacyRunReports.ts            # apply
 *   npx tsx apps/server/src/scripts/migrateLegacyRunReports.ts --dry-run  # preview only
 *
 * Run it on the environment whose disk holds the legacy `repos/` tree:
 *   - Local dev: run on the host. Leave RUN_ARTIFACT_STORE unset so it
 *     targets the disk store under `<stateDir>/artifacts`.
 *   - Cloud: run on the box that holds the legacy `repos/` directory,
 *     with the environment's deploy config loaded so RUN_ARTIFACT_STORE=s3
 *     and the artifacts land in the env's bucket. The legacy `repos/`
 *     tree must be reachable on that box's disk (set OTTOTESTER_STATE_DIR
 *     if it is not at the default location).
 *
 * Set MONGODB_HOST_URI in your env if Mongo is host-mapped on a
 * non-default port (same convention as the other one-off scripts).
 *
 * Out of scope: deleting the legacy `repos/` artifact trees — a
 * separate decision once reports are confirmed resolving from the
 * store.
 */
import { config } from 'dotenv'
import path from 'node:path'
import fsp from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

// Resolve repo-root .env from the script's own location so the
// invocation works regardless of CWD (mirrors bootstrapOrgFromExisting).
const __dirname = path.dirname(fileURLToPath(import.meta.url))
config({ path: path.resolve(__dirname, '../../../../.env') })

// Host-side scripts talk to the mongo container via its host-mapped
// port; MONGODB_URI in .env points at the compose-internal URI. Prefer
// MONGODB_HOST_URI when set — connectDB reads process.env.MONGODB_URI.
if (process.env.MONGODB_HOST_URI) {
  process.env.MONGODB_URI = process.env.MONGODB_HOST_URI
}

import { connectDB, disconnectDB } from '@server/db/connection.js'
import { getReposRoot } from '@server/infrastructure/git/stateLayout.js'
import {
  getRunArtifactStore,
  uploadRunArtifacts,
  type RunArtifactRef,
  type RunArtifactStore,
} from '@server/infrastructure/runArtifacts/index.js'
import * as runRepo from '@server/domain/testRuns/runRepository.js'
import { getWorkspaceByIdIncludingDeleted } from '@server/domain/workspaces/index.js'

/**
 * Artifact subdirectories a legacy run could hold. A legacy run dir
 * counts as a migration candidate only if at least one of these
 * exists — `uploadRunArtifacts` itself no-ops on any that are absent.
 */
const ARTIFACT_SUBDIRS = ['html-report', 'test-results', 'traces'] as const

/** A legacy run directory discovered on disk, before Mongo resolution. */
export interface LegacyRunDir {
  /** The git-repo slug — the `repos/<slug>/` directory name. */
  slug: string
  /** The `<variantId>` directory level under the legacy `runs/`. */
  variantDir: string
  /** The `<runId>` leaf directory — the TestRun `_id` lookup key. */
  runId: string
  /** Absolute path of the run directory holding the artifact subdirs. */
  absPath: string
}

/**
 * Parse a legacy run directory from its three path levels. Pure — no
 * filesystem or Mongo. The legacy layout is
 * `repos/<slug>/runs/<variantId>/<runId>/`; the `runId` is the leaf,
 * the `variantId` is its parent, the `slug` is the repo dir.
 */
export function parseLegacyRunDir(
  reposRoot: string,
  slug: string,
  variantDir: string,
  runId: string,
): LegacyRunDir {
  return {
    slug,
    variantDir,
    runId,
    absPath: path.join(reposRoot, slug, 'runs', variantDir, runId),
  }
}

/** Outcome of attempting to resolve + migrate one legacy run dir. */
export type MigrateOutcome =
  | { kind: 'migrated'; runId: string; ref: RunArtifactRef; subdirs: string[] }
  | { kind: 'skipped'; runId: string; reason: string }
  | { kind: 'failed'; runId: string; error: string }

/** Dependencies the per-run migration step needs — injected so the
 * unit tests can drive it with fakes instead of a live Mongo. */
export interface MigrateDeps {
  store: RunArtifactStore
  /** Resolve `{ applicationId, variantId, workspaceId }` for a runId,
   * or null when the TestRun document is gone. */
  lookupRun: (
    runId: string,
  ) => Promise<runRepo.RunArtifactsLookupProjection | null>
  /** Resolve the `orgId` for a workspaceId, or null when missing. */
  lookupOrgId: (workspaceId: string) => Promise<string | null>
  /** List the artifact subdirs that actually exist under a run dir. */
  listArtifactSubdirs: (absPath: string) => Promise<string[]>
  dryRun: boolean
}

/**
 * Resolve a `RunArtifactRef` for a legacy run from Mongo, copy its
 * artifact subdirs into the store, and report the outcome. Never
 * throws for an expected miss (deleted run, no artifacts) — those are
 * `skipped`; an unexpected error is `failed`. Either way the caller's
 * pass continues.
 */
export async function migrateLegacyRun(
  legacy: LegacyRunDir,
  deps: MigrateDeps,
): Promise<MigrateOutcome> {
  const { runId } = legacy
  try {
    const subdirs = await deps.listArtifactSubdirs(legacy.absPath)
    if (subdirs.length === 0) {
      return { kind: 'skipped', runId, reason: 'no artifact subdirs on disk' }
    }

    const run = await deps.lookupRun(runId)
    if (!run) {
      return {
        kind: 'skipped',
        runId,
        reason: 'TestRun document not found in Mongo (deleted run)',
      }
    }

    const orgId = await deps.lookupOrgId(run.workspaceId)
    if (!orgId) {
      return {
        kind: 'skipped',
        runId,
        reason: `workspace ${run.workspaceId} not found or has no orgId`,
      }
    }

    const ref: RunArtifactRef = {
      orgId,
      workspaceId: run.workspaceId,
      applicationId: run.applicationId,
      variantId: run.variantId,
      runId,
    }

    if (deps.dryRun) {
      return { kind: 'migrated', runId, ref, subdirs }
    }

    // uploadRunArtifacts copies each artifact subdir via the store's
    // putTree (file-by-file overwrite — idempotent, never duplicates).
    // It reads from `absPath`, treating it as the run's source dir.
    await uploadRunArtifacts(deps.store, ref, legacy.absPath)
    return { kind: 'migrated', runId, ref, subdirs }
  } catch (err) {
    return {
      kind: 'failed',
      runId,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

/**
 * Walk the legacy `repos/` tree and return every run directory under
 * `repos/<slug>/runs/<variantId>/<runId>/`. A repo with no `runs/`
 * directory contributes nothing. Filesystem-only — no Mongo.
 */
export async function discoverLegacyRunDirs(
  reposRoot: string,
): Promise<LegacyRunDir[]> {
  const found: LegacyRunDir[] = []

  let slugs: string[]
  try {
    slugs = await readdirDirs(reposRoot)
  } catch (err) {
    // No repos/ root at all — nothing to migrate. A real I/O fault
    // (permissions, etc.) must surface, not read as a clean "Found 0".
    if (isMissingDirError(err)) return found
    throw err
  }

  for (const slug of slugs) {
    // Compose paths relative to the passed `reposRoot` rather than via
    // stateLayout's getRunsRoot — that helper resolves against the
    // process state dir, which would ignore an explicit reposRoot.
    const runsRoot = path.join(reposRoot, slug, 'runs')
    let variantDirs: string[]
    try {
      variantDirs = await readdirDirs(runsRoot)
    } catch (err) {
      if (isMissingDirError(err)) continue // repo has no runs/ directory
      throw err
    }
    for (const variantDir of variantDirs) {
      const variantPath = path.join(runsRoot, variantDir)
      let runIds: string[]
      try {
        runIds = await readdirDirs(variantPath)
      } catch (err) {
        if (isMissingDirError(err)) continue
        throw err
      }
      for (const runId of runIds) {
        found.push(parseLegacyRunDir(reposRoot, slug, variantDir, runId))
      }
    }
  }
  return found
}

/** True only for the errno codes that legitimately mean "directory not
 * there" — ENOENT (no such path) and ENOTDIR (a path component is a
 * file). Any other code (EACCES, EIO, …) is a real fault that must
 * surface rather than be silently read as "nothing to migrate". */
function isMissingDirError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/** List the immediate sub-directory names of a directory. */
async function readdirDirs(dir: string): Promise<string[]> {
  const entries = await fsp.readdir(dir, { withFileTypes: true })
  return entries.filter((e) => e.isDirectory()).map((e) => e.name)
}

/** List which artifact subdirs (`html-report` / `test-results` /
 * `traces`) actually exist under a run directory. */
async function listArtifactSubdirsOnDisk(absPath: string): Promise<string[]> {
  const present: string[] = []
  for (const sub of ARTIFACT_SUBDIRS) {
    try {
      const st = await fsp.stat(path.join(absPath, sub))
      if (st.isDirectory()) present.push(sub)
    } catch (err) {
      // Absent — skip. A real I/O fault surfaces rather than being
      // mistaken for a missing artifact subdir.
      if (!isMissingDirError(err)) throw err
    }
  }
  return present
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run')
  const banner = dryRun ? 'DRY-RUN' : 'APPLY'
  console.log(`migrateLegacyRunReports — ${banner} mode`)

  const reposRoot = getReposRoot()
  console.log(`  legacy repos root: ${reposRoot}`)
  console.log()

  await connectDB()
  try {
    const store = getRunArtifactStore()
    const legacyDirs = await discoverLegacyRunDirs(reposRoot)
    console.log(`Found ${legacyDirs.length} legacy run director(ies).\n`)

    const deps: MigrateDeps = {
      store,
      lookupRun: (runId) => runRepo.findRunForArtifactsLookup(runId),
      lookupOrgId: async (workspaceId) => {
        const ws = await getWorkspaceByIdIncludingDeleted(workspaceId)
        return ws?.orgId ?? null
      },
      listArtifactSubdirs: listArtifactSubdirsOnDisk,
      dryRun,
    }

    let migrated = 0
    let skipped = 0
    let failed = 0

    for (const legacy of legacyDirs) {
      const outcome = await migrateLegacyRun(legacy, deps)
      switch (outcome.kind) {
        case 'migrated': {
          migrated++
          const verb = dryRun ? 'would migrate' : 'migrated'
          console.log(
            `  [${verb}] run ${outcome.runId} ` +
              `→ ${outcome.subdirs.join(', ')} ` +
              `(org ${outcome.ref.orgId})`,
          )
          break
        }
        case 'skipped':
          skipped++
          console.log(`  [skip] run ${outcome.runId} — ${outcome.reason}`)
          break
        case 'failed':
          failed++
          console.error(`  [FAIL] run ${outcome.runId} — ${outcome.error}`)
          break
      }
    }

    console.log()
    const summaryVerb = dryRun ? 'would migrate' : 'migrated'
    console.log(
      `Summary: ${summaryVerb} ${migrated}, skipped ${skipped}, failed ${failed}.`,
    )
    if (dryRun) {
      console.log('Dry-run complete — nothing written. Re-run without --dry-run to apply.')
    }
  } finally {
    await disconnectDB()
  }
}

// Only run when invoked as a script — importing it (e.g. from a test)
// must not connect to Mongo.
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error('migrateLegacyRunReports failed:', err)
    process.exit(1)
  })
}
