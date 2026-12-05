/**
 * flattenTestFilePaths — remove the invented category sub-folders
 * from every non-fixture TestCase's `file`.
 *
 * Background
 * ──────────
 * The planner assigned each test a `file` path that included a model-invented
 * category folder (`tests/search/…`, `tests/health/…`), driven only by an
 * example in the planner prompt — no rule, not surfaced in the app, not
 * user-controllable, and NOT tracking Suites (the real, dynamic grouping in
 * the database). The prompt is now flat for FUTURE tests; this migration
 * flattens the EXISTING rows: `tests/<folder>/<name>.spec.ts` →
 * `tests/<name>.spec.ts`. Fixtures (`tests/_fixtures/…`) are left alone —
 * that folder is where a run looks for setup steps.
 *
 * The folder is baked into the stored spec imports: a spec one level deep
 * imports its `tests/`-root helpers with `../` (e.g. `from '../totp'`).
 * Flattening the file to the root means those must become `./`, so each
 * flattened TestCase's linked TestScript(s) get their `../` import specifiers
 * rewritten to `./` in the same pass.
 *
 * Safety
 * ──────
 *   - Preflight: group the affected cases by (variantId, flattened basename);
 *     if any two would collide onto one path, ABORT without writing anything.
 *     (Live data has 0 collisions; the check guards future idempotent boots.)
 *   - The import rewrite refuses anything but the verified single `from '../x'`
 *     form — a deeper `../../` or a residual parent-relative specifier after
 *     rewrite leaves that pair UNTOUCHED (counted, not half-migrated), so a
 *     broken spec never ships.
 *   - Rollback: BEFORE each pair is mutated, its old `TestCase.file` and each
 *     rewritten script's old `scriptCode` are snapshotted (idempotent
 *     `$setOnInsert`, keyed by testCaseId) so a crash mid-migration never
 *     leaves a flattened row without a restorable snapshot. Written only when
 *     a pair is actually flattened.
 *   - Idempotent: already-flat files are skipped, so a second boot processes
 *     0 rows and writes no snapshot.
 *   - After the database is flattened, each affected app's `main` is
 *     re-materialized (syncApplicationToMain) so the download reflects the
 *     flat layout; a per-app sync failure is logged and skipped.
 *
 * NEVER logs script bodies or specs — `scriptCode` can carry user data,
 * selectors, and fixture values. Only names + counts are logged.
 */
import mongoose from 'mongoose'

import { Application } from '@server/db/models/Application.js'
import { TestCase } from '@server/db/models/TestCase.js'
import { TestScript } from '@server/db/models/TestScript.js'
import { syncApplicationToMain } from '@server/infrastructure/git/appRepo.js'

const ROLLBACK_COLLECTION = 'flattentestfilepaths_rollback'
// Customer-visible in the per-app git history (and repo downloads), so it is
// plain and user-oriented — no issue number, no dev prefixes.
const COMMIT_MESSAGE = 'Reorganize test files into a flat folder'

export interface FlattenResult {
  /** Non-fixture foldered cases found. */
  casesFoldered: number
  /** Cases whose `file` (+ scripts) were flattened. */
  casesFlattened: number
  /** TestScripts whose imports were rewritten `../` → `./`. */
  scriptsRewritten: number
  /** Pairs left foldered because their imports weren't the safe single form. */
  skippedUnhandledImport: number
  /** Affected apps whose `main` was re-materialized with a commit. */
  appsResynced: number
  /** Affected apps whose `main` re-sync errored (logged, skipped). */
  appsResyncErrored: number
  /** True when a preflight collision aborted the run — nothing was written. */
  aborted: boolean
  /** Rollback collection name, set only when snapshots were written. */
  rollbackCollection: string | null
}

/** A `file` under `tests/` that carries a sub-folder and is NOT a fixture. */
export function isFolderedNonFixture(file: string | undefined): boolean {
  if (!file || !file.startsWith('tests/')) return false
  if (file.startsWith('tests/_fixtures/')) return false
  return file.split('/').length > 2 // tests/<folder>/<name>
}

/** `tests/<folder>/<name>.spec.ts` → `tests/<name>.spec.ts`. */
export function flattenFile(file: string): string {
  return `tests/${file.split('/').pop() as string}`
}

/**
 * Rewrite the verified single form `from '../x'` → `from './x'`, then refuse
 * (leave the code untouched) if ANY parent-relative import specifier remains.
 * A one-level-deep spec's only handled form is `import … from '../x'`; a
 * side-effect `import '../x'`, a `require('../x')`, a dynamic `import('../x')`,
 * or a deeper `../../` are NOT handled, so a spec that still carries any of
 * them after the rewrite is never half-migrated.
 */
export function flattenImports(scriptCode: string): { code: string; safe: boolean } {
  const code = scriptCode.replace(/(\bfrom\s+["'])\.\.\//g, '$1./')
  // Any quoted specifier still containing a `../` segment (after optional
  // `./` prefixes) is an unhandled parent-relative import — refuse.
  if (/["'](?:\.\/)*\.\.\//.test(code)) return { code: scriptCode, safe: false }
  return { code, safe: true }
}

export async function flattenTestFilePaths(
  log: (level: 'info' | 'warn' | 'error', msg: string) => void = () => {},
): Promise<FlattenResult> {
  const db = mongoose.connection.db
  if (!db) throw new Error('[flattenTestFilePaths] mongoose.connection.db is undefined')

  const result: FlattenResult = {
    casesFoldered: 0,
    casesFlattened: 0,
    scriptsRewritten: 0,
    skippedUnhandledImport: 0,
    appsResynced: 0,
    appsResyncErrored: 0,
    aborted: false,
    rollbackCollection: null,
  }

  // Narrow the scan to foldered non-fixture paths (excludes flat files AND
  // `tests/_fixtures/…`) so a post-migration boot returns 0 rows instead of
  // pulling every TestCase into memory. `isFolderedNonFixture` still runs as
  // the belt-and-suspenders predicate.
  const foldered = (
    await TestCase.find({ file: { $regex: '^tests/(?!_fixtures/)[^/]+/' } })
      .select('_id file variantId applicationId')
      .lean<Array<{ _id: string; file: string; variantId: string; applicationId: string }>>()
  ).filter((tc) => isFolderedNonFixture(tc.file))
  result.casesFoldered = foldered.length
  if (foldered.length === 0) {
    log('info', 'no foldered non-fixture test cases; nothing to do')
    return result
  }

  // Preflight: no two flattened files within a variant may share a path.
  const seen = new Set<string>()
  for (const tc of foldered) {
    const key = `${tc.variantId}::${flattenFile(tc.file).toLowerCase()}`
    if (seen.has(key)) {
      result.aborted = true
      log(
        'error',
        `ABORT: flattening would collide two files onto ${flattenFile(tc.file)} in variant ${tc.variantId.slice(0, 8)} — no changes written`,
      )
      return result
    }
    seen.add(key)
  }

  // Apply per case. The rollback snapshot for each pair is written DURABLY
  // BEFORE that pair is mutated, so a crash mid-loop never leaves a flattened
  // row without a restorable snapshot.
  const affectedAppIds = new Set<string>()
  let wroteSnapshot = false
  for (const tc of foldered) {
    const scripts = await TestScript.find({ testCaseId: tc._id })
      .select('_id scriptCode')
      .lean<Array<{ _id: string; scriptCode: string }>>()

    const rewrites: Array<{ _id: string; code: string; oldCode: string }> = []
    let unsafe = false
    for (const s of scripts) {
      const { code, safe } = flattenImports(s.scriptCode ?? '')
      if (!safe) {
        unsafe = true
        break
      }
      if (code !== s.scriptCode) rewrites.push({ _id: s._id, code, oldCode: s.scriptCode })
    }
    if (unsafe) {
      // Leave both file and scripts untouched — never half-migrate a pair.
      result.skippedUnhandledImport++
      continue
    }

    // Durable rollback snapshot BEFORE any mutation, keyed by testCaseId.
    // `$setOnInsert` keeps a crash-retry idempotent AND preserves the ORIGINAL
    // snapshot — a retry after the scripts were already rewritten (file not yet
    // flipped, so the case is still foldered) must not overwrite it with an
    // empty rewrite set.
    await db.collection(ROLLBACK_COLLECTION).updateOne(
      { _id: tc._id as never },
      {
        $setOnInsert: {
          testCaseId: tc._id,
          oldFile: tc.file,
          newFile: flattenFile(tc.file),
          scripts: rewrites.map((r) => ({ scriptId: r._id, oldScriptCode: r.oldCode })),
          snapshotAt: new Date(),
        },
      },
      { upsert: true },
    )
    wroteSnapshot = true

    // Rewrite the scripts FIRST, then flip the file. A crash between the two
    // leaves the case still foldered (its scripts already `./`), so the next
    // boot revisits it — the rewrite is then a no-op and only the file flip
    // remains. Flipping the file first would strand a flat path whose script
    // still imports `../`, which the foldered selector would never revisit.
    for (const r of rewrites) {
      await TestScript.updateOne({ _id: r._id }, { $set: { scriptCode: r.code } })
      result.scriptsRewritten++
    }
    await TestCase.updateOne({ _id: tc._id }, { $set: { file: flattenFile(tc.file) } })
    result.casesFlattened++
    affectedAppIds.add(tc.applicationId)
  }

  // The rollback collection is written per-pair above (only when a pair is
  // actually flattened), so it exists iff work happened — the boot-migration
  // "artifacts only when there is work" rule still holds.
  if (wroteSnapshot) {
    result.rollbackCollection = ROLLBACK_COLLECTION
    log('info', `rollback snapshots written to ${ROLLBACK_COLLECTION}`)
  }

  // Re-materialize each affected app's `main` so the download shows flat.
  const apps = await Application.find({ _id: { $in: [...affectedAppIds] } })
    .select('_id name workspaceId')
    .lean<Array<{ _id: string; name: string; workspaceId: string }>>()
  for (const app of apps) {
    try {
      const r = await syncApplicationToMain(app, COMMIT_MESSAGE, 'system')
      if (r.committed) result.appsResynced++
    } catch (err) {
      result.appsResyncErrored++
      log('warn', `[${app.name}] main re-sync failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  log(
    'info',
    `flattened ${result.casesFlattened}/${result.casesFoldered} case(s), rewrote ${result.scriptsRewritten} script(s), ` +
      `skipped ${result.skippedUnhandledImport} (unhandled imports), re-synced ${result.appsResynced} app(s)`,
  )
  return result
}
