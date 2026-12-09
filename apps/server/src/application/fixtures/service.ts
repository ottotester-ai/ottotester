/**
 * Fixtures service — query helpers + spec materialization for the
 * fixture-as-TestCase model.
 *
 * Terminology (see CLAUDE.md): a *fixture* is the runtime `.spec.ts`
 * under `tests/_fixtures/` that a Playwright setup project
 * executes (matches Playwright's own use of the word). A
 * *fixture plan* is the TestCase row carrying `type='fixture'`, role,
 * status — the planning identity from which the fixture spec is
 * generated. This module operates on fixture plans (TestCase rows) and
 * materializes their resulting fixture specs to disk.
 *
 * Fixture-plan rows live in the same TestCase collection as regular
 * tests, sharing CRUD, healer, generator, and run machinery. This
 * module surfaces them where consumers need them as a distinct
 * concept: the planner agent (who needs to know what already exists
 * before proposing duplicates) and the dispatcher (who looks up
 * fixture plans by role to wire dependencies on regular tests via
 * `testCaseRepo.findFixturePlanByRole`).
 */
import * as fs from 'fs'
import * as path from 'path'
import type { TestCaseRow } from '@server/db/models/TestCase.js'
import { ensureProvenanceHeader } from '@server/domain/testScripts/provenanceHeader.js'
import * as testScriptRepo from '@server/domain/testScripts/scriptRepository.js'
import { readSpecAt, writeSpecAt } from '@server/domain/testScripts/scriptWriter.js'
import { testCaseRepo } from '@server/domain/testCases/index.js'
import { isSignInStep } from '@server/domain/testCases/caseRepository.js'
import { readChainRows, deletedPrerequisitesIn } from '@server/domain/testCases/stateFixtureGraph.js'
import { fixtureFilename } from './librarySelector.js'
import { TOTP_HELPER_SOURCE, composeCredentialEnv, applyFixtureLoginUrls } from './runtime.js'
import { findSignInPreflightBlocks, hasRoleTaggedTests, resolveSignInSetupRoles, type SignInPreflightBlock } from './signInPreflight.js'
import { getCredentials } from '@server/domain/credentials/credentialsRepository.js'

/** Returns every fixture-plan TestCase for a variant, sorted by
 * createdAt for deterministic prompt rendering. The query lives in the
 * test case repository, which owns the model. */
export async function getFixturePlans(variantId: string): Promise<TestCaseRow[]> {
  return testCaseRepo.findFixturePlans(variantId)
}

/**
 * The tests in `testCases` that cannot sign in, worked out from saved data
 * alone: no browser, no model call. Used before a Resume picks its batch,
 * so a test that can't sign in does not take the pass's one slot, and by
 * the retry route, which re-checks one blocked test.
 *
 * `authEnv` is the run's prepared saved logins, when the caller has them:
 * a Resume passes its own, so the check matches what the run will use. It
 * is worked on as a copy. Without it, the variant's current saved logins
 * are loaded, which is what the retry route wants after a person fixes a
 * login. Returns nothing, with no lookups, when no test has a role.
 *
 * `addSavedAddresses` (on by default) fills in each sign-in step's saved
 * address where the environment has none. The generator and the execute
 * phase pass the environment they will actually sign in with and turn it
 * off: adding an address there could pass a test that then can't sign in.
 *
 * In this module rather than beside the checks in `signInPreflight`
 * because it loads saved data, and `signInPreflight` stays free of data
 * loading so the routes that import it for its small block test do not
 * pull in the models.
 */
export async function findSignInBlocksForTests(
  variantId: string,
  testCases: TestCaseRow[],
  opts: { authEnv?: Record<string, string>; addSavedAddresses?: boolean } = {},
): Promise<SignInPreflightBlock[]> {
  if (!hasRoleTaggedTests(testCases)) return []
  const authEnv = opts.authEnv ? { ...opts.authEnv } : composeCredentialEnv(await getCredentials(variantId))
  if (opts.addSavedAddresses !== false) applyFixtureLoginUrls(authEnv, await getFixturePlans(variantId))
  const signInSetupRoles = await resolveSignInSetupRoles(variantId, testCases)
  return findSignInPreflightBlocks(testCases, authEnv, signInSetupRoles)
}

// `findFixtureByRole` previously lived here as a duplicate of
// `TestCaseRepository.findFixturePlanByRole`. Call sites now go
// through the repository directly (`testCaseRepo.findFixturePlanByRole`).

/**
 * Make a generator pass's work list carry the sign-in steps its tests
 * need. Returns the list to generate.
 *
 * Two gaps it closes. A sign-in step can be deleted while its tests keep
 * its id, so `relinkSignInDependencies` first re-points the links it can
 * prove, and the listed tests are re-read so their links are current. A
 * sign-in step can also sit `blocked` (kept, not deleted, when its first
 * draft could not be seen working), and the plan sweep adds only
 * `planned` tests, so a Resume scoped to one test would leave it out and
 * the test would be skipped for want of it. So every sign-in step a
 * listed test links to is added when it has no script yet and is planned
 * or blocked. Only linked sign-in steps are added, never other blocked
 * work. `hasScript` is the set of test ids that already have a script.
 */
export async function withLinkedSignInSteps(
  variantId: string,
  cases: TestCaseRow[],
  hasScript: ReadonlySet<string>,
  log: (level: 'info' | 'warn' | 'debug', msg: string) => void,
): Promise<TestCaseRow[]> {
  const repaired = new Set(await testCaseRepo.relinkSignInDependencies(variantId))
  if (repaired.size > 0) {
    log('debug', `Re-linked ${repaired.size} test(s) to the current sign-in step for their role`)
  }
  let list = cases
  const stale = cases.filter(tc => repaired.has(tc._id)).map(tc => tc._id)
  if (stale.length > 0) {
    const fresh = new Map((await testCaseRepo.findByIds(stale)).map(tc => [tc._id, tc]))
    list = cases.map(tc => fresh.get(tc._id) ?? tc)
  }

  const listed = new Set(list.map(tc => tc._id))
  const wanted = [...new Set(list.flatMap(tc => tc.dependencies ?? []))].filter(id => !listed.has(id))
  if (wanted.length === 0) return list
  // Scoped to this variant: links can be edited by hand, and a step from
  // another variant must never be pulled into this pass.
  const toAdd = (await testCaseRepo.findByIds(wanted)).filter(tc =>
    tc.variantId === variantId &&
    isSignInStep(tc) && !hasScript.has(tc._id) && (tc.status === 'planned' || tc.status === 'blocked'),
  )
  if (toAdd.length === 0) return list
  log('debug', `Also writing ${toAdd.length} sign-in step(s) the tests in this pass need`)
  return [...list, ...toAdd]
}

/** One regular test case whose fixture-plan dependencies aren't on
 * disk in the runDir. The orchestrator's pre-generation step is
 * supposed to materialize fixture specs from Mongo to disk; this
 * surfaces upstream regressions where that step gets skipped, runs
 * in the wrong order, or writes to the wrong path. */
export interface MissingFixtureSpec {
  testCaseId: string
  testCaseName: string
  /** Dependency entries for this test case whose spec file isn't on
   * disk. Each `file` is what TestCase.file claims; `expectedPath` is
   * the absolute path the generator's MCP server would look up. */
  missingDeps: Array<{ fixtureId: string; file: string; expectedPath: string }>
}

/** Preflight check for the generator phase.
 *
 * For every test case in `testCases` that declares fixture
 * `dependencies`, look up each dependency in `availableFixtures` and
 * verify its spec file exists at `<runDir>/<file>`. Returns one
 * `MissingFixtureSpec` entry per test case with at least one missing
 * dependency. An empty return means every dependency is materialized
 * and the generator phase can proceed.
 *
 * Pure, side-effect-free — does not mutate state, does not log. The
 * caller (`runGeneratorPhase`) interprets the result: emit a clear
 * log, checkpoint the test case as failed with the missing-paths
 * reason, and skip the MCP invocation entirely. Without this
 * preflight an upstream materialize-ordering regression manifests as
 * the agent burning iteration budget against cryptic
 * "Error: seed test not found." MCP errors.
 *
 * Fixture-typed test cases themselves are intentionally not checked —
 * the generator processes them first and writes their specs via
 * `generator_write_test`, so by the time a downstream regular test
 * reaches this preflight the fixture's spec is either freshly written
 * (this run) or pre-materialized (prior run).
 *
 * `availableFixtures` is the scripted-only menu (it backs the
 * generator's LLM seed picker, which must offer only ready fixtures).
 * But a fixture can be sitting at status='planned' while its passing
 * spec was already materialized to disk this run (orchestrator
 * materializes ALL fixture plans with a script, regardless of status).
 * Such a fixture is absent from the menu, so the dep would be reported
 * `<unknown>` and block the dependent test even though the spec is
 * right there. Pass `allFixtureFilesById` (every fixture's id→file, any
 * status) so the "not in menu" branch can fall back to the disk: if the
 * spec exists under tests/_fixtures/, the dependency is satisfied. The
 * status flag is advisory; disk is the source of truth for what
 * Playwright can actually run. */
export function findMissingFixtureSpecsOnDisk(
  runDir: string,
  testCases: TestCaseRow[],
  availableFixtures: ReadonlyArray<{ id: string; file: string }>,
  allFixtureFilesById?: ReadonlyMap<string, string>,
): MissingFixtureSpec[] {
  const fixtureFileById = new Map(availableFixtures.map(f => [f.id, f.file]))
  const runDirResolved = path.resolve(runDir)
  // Path-safety invariant, symmetric with `materializeFixtureSpecs`:
  // a needed spec MUST live strictly under
  // `tests/` within runDir. An absolute `file` value or one
  // containing `..` would be collapsed by `path.resolve` and might
  // (a) resolve to a real file outside the worktree that happens to
  // exist — making the preflight pass on a spec the run can't actually
  // load — or (b) report a confusing expectedPath that doesn't help the
  // operator. Treat any out-of-scope path as missing so the preflight
  // catches it. `tests/`, not `tests/_fixtures/`, because a needed test
  // can be a prerequisite test, a normal test whose spec lives with the
  // other tests (ADR 0041); a setup step's spec is still under
  // `tests/_fixtures/`, which is inside it.
  const fixturesRootResolved = path.resolve(runDirResolved, 'tests')
  const missing: MissingFixtureSpec[] = []
  for (const tc of testCases) {
    if (tc.type === 'fixture') continue
    const depIds = tc.dependencies ?? []
    if (depIds.length === 0) continue
    const missingDeps: MissingFixtureSpec['missingDeps'] = []
    for (const fixtureId of depIds) {
      const file = fixtureFileById.get(fixtureId)
      if (!file) {
        // Dependency points at a fixture id that isn't in the scripted
        // menu. Before giving up: a fixture at status='planned'
        // can still have a passing spec that was materialized to disk
        // this run. Resolve its file via the all-status map and check
        // the disk — if the spec is under tests/ and present,
        // the dependency is satisfied despite the stale status.
        const fallbackFile = allFixtureFilesById?.get(fixtureId)
        if (fallbackFile) {
          const fallbackPath = path.resolve(runDirResolved, fallbackFile)
          const fallbackFits = fallbackPath.startsWith(fixturesRootResolved + path.sep)
          if (fallbackFits && fs.existsSync(fallbackPath)) continue
        }
        // Never scripted, filtered out (missing role/file), or its spec
        // genuinely isn't on disk. Either way the spec isn't usable.
        missingDeps.push({ fixtureId, file: '<unknown>', expectedPath: '<unknown>' })
        continue
      }
      const expectedPath = path.resolve(runDirResolved, file)
      const fitsUnderFixtures = expectedPath.startsWith(fixturesRootResolved + path.sep)
      if (!fitsUnderFixtures || !fs.existsSync(expectedPath)) {
        missingDeps.push({ fixtureId, file, expectedPath })
      }
    }
    if (missingDeps.length > 0) {
      missing.push({ testCaseId: tc._id, testCaseName: tc.name, missingDeps })
    }
  }
  return missing
}

/**
 * Where a setup step's spec goes in a run folder: its declared file, else
 * `tests/_fixtures/<role>.spec.ts`. The one rule, used to write the spec
 * and to name it in the run's config, which runs a setup step by its exact
 * file.
 *
 * A declared file must be STRICTLY UNDER `tests/_fixtures/` (the folder
 * itself is not a spec path). Anything else, such as an absolute path or
 * one that climbs out with `..`, gets the role's file instead:
 * `fixtureFilename` strips path characters from it.
 */
export function setupStepFile(step: { file?: string; role?: string }): string {
  const fallback = fixtureFilename(step.role || 'default')
  if (!step.file) return fallback
  const declared = path.posix.normalize(step.file.replace(/\\/g, '/'))
  const root = 'tests/_fixtures/'
  return declared.startsWith(root) && declared.length > root.length ? declared : fallback
}

/**
 * Materialize fixture spec files from Mongo to disk so Playwright
 * can find them at `tests/_fixtures/<role>.spec.ts`
 * and execute them as a setup dependency. Also emits the TOTP helper
 * companion file (`tests/totp.ts`) that fixture specs commonly
 * import via `../totp`.
 *
 * Used by both the AI-mode (orchestrator post-plan) and replay-mode
 * (writeScriptsToDisk) paths — earlier, the AI-mode path emitted the
 * playwright.config based on fixtures-in-Mongo but
 * relied on the generator to write the actual spec, which never
 * happened on re-runs of an app that already had fixtures. Result:
 * a sign-in project matched no files, the fixture never executed,
 * and dependent tests failed with ENOENT on `.auth/<role>.json`.
 *
 * Every setup step of the variant is written, needed or not: the run's
 * config decides which of them run.
 *
 * Idempotent: skips files that already exist on disk (the generator
 * may have written them in this run for new fixtures). When
 * `fixtures` is empty, no-op including the TOTP helper.
 *
 * Returns the count of spec files actually written (excludes the
 * TOTP helper and any pre-existing files), and the ids of the setup steps
 * whose file is now in the folder, written here or already there.
 */
export async function materializeFixtureSpecs(
  runDir: string,
  fixtures: TestCaseRow[],
): Promise<{ written: number; inFolder: string[] }> {
  if (fixtures.length === 0) return { written: 0, inFolder: [] }

  // TOTP helper companion file — fixture specs that need MFA import
  // it via `import { generateTotp, assertCredentialEnv } from '../totp'`.
  // Without this file, fixture imports fail at module-load before
  // the spec can write `.auth/<role>.json`.
  const totpPath = path.join(runDir, 'tests', 'totp.ts')
  fs.mkdirSync(path.dirname(totpPath), { recursive: true })
  fs.writeFileSync(totpPath, TOTP_HELPER_SOURCE)

  // A setup step a deleted prerequisite test cut off is left out, as a
  // test is in the run's script writer (ADR 0041): it would run without
  // what it needs. Its chain is read from the rows in hand first, so a
  // variant whose setup steps link only to each other reads nothing more.
  const known = new Map(fixtures.map(f => [f._id, f]))
  const chains = await readChainRows<TestCaseRow>(fixtures.map(f => f._id), async ids => {
    const missing = ids.filter(id => !known.has(id))
    return [...ids.flatMap(id => known.get(id) ?? []), ...(missing.length > 0 ? await testCaseRepo.findByIds(missing) : [])]
  })
  const runnable = fixtures.filter(f => deletedPrerequisitesIn(f._id, chains).length === 0)

  const fixtureScripts = await testScriptRepo.findByTestCaseIds(
    runnable.map(f => f._id),
  )

  const fixtureById = new Map(fixtures.map(f => [f._id, f]))

  let written = 0
  const inFolder: string[] = []
  for (const ts of fixtureScripts) {
    // `setupStepFile` keeps the path under tests/_fixtures/, so a malicious
    // or buggy `testCase.file` can't escape the run dir.
    const filepath = path.resolve(runDir, setupStepFile(fixtureById.get(ts.testCaseId) ?? {}))

    // Idempotent: don't overwrite a fresh write from this run's
    // generator. Only a plain file reached without a link counts: a link
    // there is replaced, never kept for Playwright to run through.
    inFolder.push(ts.testCaseId)
    if (readSpecAt(runDir, filepath) !== null) continue
    writeSpecAt(runDir, filepath, ensureProvenanceHeader(ts.scriptCode, ts.testCaseId))
    written++
  }
  return { written, inFolder }
}
