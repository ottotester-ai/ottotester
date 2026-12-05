/**
 * cleanupTestDbs — strict-allowlist database cleanup for the test
 * Mongo. Drops every database against the target URI that is NOT in
 * the `PROTECTED_DATABASES` set.
 *
 * Targets host port 27018 by default — the dedicated test Mongo
 * container the `*.integration.test.ts` files connect to. Pointing
 * `--target` at the dev Mongo (port 27017) or any other Mongo is
 * supported, and the same allowlist semantics apply: anything not on
 * the protected set gets dropped. The protected set today is
 * `admin`, `config`, `local`, `ottotester`, `ottotester_bi` — no
 * regex, no test-pattern matching, no implicit assumptions about
 * naming.
 *
 * **Adding a new database to ottotester? Update `PROTECTED_DATABASES`
 * in this file in the same PR that creates it.** Otherwise the next
 * cleanup pass (CLI or vitest globalSetup) will drop it.
 *
 * Dry-run by default. Pass `--apply` to commit the drops. The
 * combination of `--apply` + `--target=<some-other-mongo>` is
 * destructive against an unfamiliar Mongo: it will drop every
 * database there that is not in `PROTECTED_DATABASES`. Read the dry
 * run output before re-running with `--apply`, and never point this
 * script at a Mongo whose database inventory you can't recite.
 *
 * Usage:
 *   npx tsx src/scripts/cleanupTestDbs.ts                              # dry-run, default URI
 *   npx tsx src/scripts/cleanupTestDbs.ts --apply                      # commit drops
 *   npx tsx src/scripts/cleanupTestDbs.ts --target=mongodb://...       # override URI
 */

// Pull the underlying MongoDB driver from mongoose's re-export so the
// script doesn't need `mongodb` as a direct dep (mongoose ships the
// driver under `mongoose.mongo`). Avoids adding a package dependency
// for a one-shot housekeeping utility.
import mongoose from 'mongoose'
const { MongoClient } = mongoose.mongo

export const DEFAULT_TEST_MONGO_URI = 'mongodb://localhost:27018'

/**
 * Strict allowlist of database names the cleanup will NEVER drop.
 *
 * **Adding a new database to the system? Add its name here in the
 * same PR that creates it.** Anything not in this set is dropped by
 * the cleanup pass — that includes brand-new legitimate databases
 * that haven't been allowlisted yet.
 *
 * Rationale (testDataUnify post-mortem): a boot-time loop, since
 * removed, wrote `testdata_backup_<timestamp>` collections
 * inside the dev DB on every restart. This script doesn't see those
 * (it enumerates databases, not collections), but the same shape of
 * mistake at the database level — a loop that writes an unexpected
 * database name on every boot — is the failure mode the prior
 * regex-plus-allowlist would have missed entirely. The strict
 * allowlist removes that hole: anything not pre-declared is gone,
 * regardless of name.
 *
 * Three Mongo built-ins (`admin`, `config`, `local`) are always
 * preserved. The canonical `ottotester` dev DB + the `ottotester_bi`
 * BI DB are protected. New databases for legitimate purposes (search
 * index, analytics warehouse, etc.) must be added here BEFORE the
 * next test run against the same Mongo. */
export const PROTECTED_DATABASES: ReadonlySet<string> = new Set([
  // Mongo built-ins.
  'admin',
  'config',
  'local',
  // ottotester canonical dev + BI. Removing either of these from the
  // set is destruction of production data — never do it without an
  // explicit migration plan that names the replacement.
  'ottotester',
  'ottotester_bi',
])

/**
 * Drop every database against the target URI that is NOT in
 * `PROTECTED_DATABASES`. Dry-run by default; pass `apply: true` to
 * commit. Returns the names that were dropped (or would have been
 * dropped) and the names that were skipped.
 *
 * Used as a library function by the vitest globalSetup teardown so a
 * test crash (no afterAll hook) doesn't leave orphan databases
 * piling up. The CLI `main()` below wraps the same logic for
 * operator-invoked ad-hoc cleanup.
 *
 * Connect failures are NOT thrown — when the test Mongo is unreachable
 * (e.g. the global cleanup running on a machine that doesn't have a
 * test Mongo container) the function returns an empty result rather
 * than failing the test run. */
export async function cleanupTestDatabases(opts: { apply: boolean; target?: string }): Promise<{
  matched: string[]
  skipped: string[]
  dropped: string[]
  connectError?: string
}> {
  const target = opts.target ?? DEFAULT_TEST_MONGO_URI
  const client = new MongoClient(target, { serverSelectionTimeoutMS: 2000 })
  try {
    await client.connect()
  } catch (err) {
    await client.close().catch(() => {})
    return {
      matched: [],
      skipped: [],
      dropped: [],
      connectError: err instanceof Error ? err.message : String(err),
    }
  }
  try {
    const { databases } = await client.db('admin').admin().listDatabases()
    const matched: string[] = []
    const skipped: string[] = []
    for (const db of databases) {
      if (PROTECTED_DATABASES.has(db.name)) {
        skipped.push(db.name)
      } else {
        matched.push(db.name)
      }
    }
    if (!opts.apply) {
      return { matched, skipped, dropped: [] }
    }
    const dropped: string[] = []
    for (const name of matched) {
      await client.db(name).dropDatabase()
      dropped.push(name)
    }
    return { matched, skipped, dropped }
  } finally {
    await client.close()
  }
}

interface Args {
  apply: boolean
  target: string
}

function parseArgs(argv: readonly string[]): Args {
  let apply = false
  let target = DEFAULT_TEST_MONGO_URI
  for (const arg of argv) {
    if (arg === '--apply') {
      apply = true
    } else if (arg.startsWith('--target=')) {
      target = arg.slice('--target='.length)
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        `Usage: tsx src/scripts/cleanupTestDbs.ts [--apply] [--target=<uri>]\n` +
        `  --apply           drop matching DBs (without this flag, dry-run only)\n` +
        `  --target=<uri>    Mongo URI to connect to (default ${DEFAULT_TEST_MONGO_URI})`,
      )
      process.exit(0)
    } else {
      console.error(`unknown arg: ${arg}`)
      process.exit(2)
    }
  }
  return { apply, target }
}

async function main(): Promise<void> {
  const { apply, target } = parseArgs(process.argv.slice(2))

  console.log(`[cleanupTestDbs] target: ${target}`)
  console.log(`[cleanupTestDbs] mode:   ${apply ? 'APPLY (drops will be committed)' : 'dry-run'}`)

  const result = await cleanupTestDatabases({ apply, target })

  if (result.connectError) {
    console.error(`[cleanupTestDbs] could not reach Mongo: ${result.connectError}`)
    process.exit(1)
  }

  console.log(`\n[cleanupTestDbs] ${result.matched.length} matched, ${result.skipped.length} skipped (kept)`)
  if (result.matched.length === 0) {
    console.log('[cleanupTestDbs] nothing to do')
    return
  }

  console.log('\nmatched (would be dropped):')
  for (const name of result.matched) console.log(`  - ${name}`)

  if (result.skipped.length > 0) {
    console.log('\nkept:')
    for (const name of result.skipped) console.log(`  - ${name}`)
  }

  if (!apply) {
    console.log('\n[cleanupTestDbs] dry-run — pass --apply to commit')
    return
  }

  for (const name of result.dropped) {
    console.log(`  dropped ${name}`)
  }
  console.log(`\n[cleanupTestDbs] done — ${result.dropped.length} database(s) dropped`)
}

// Only run main() when invoked as a script — importing the library
// from vitest globalSetup must not trigger the CLI.
const invokedAsScript = (() => {
  const entry = process.argv[1]
  if (!entry) return false
  return entry.endsWith('cleanupTestDbs.ts') || entry.endsWith('cleanupTestDbs.js')
})()
if (invokedAsScript) {
  main().catch((err) => {
    console.error('[cleanupTestDbs] failed:', err)
    process.exit(1)
  })
}
