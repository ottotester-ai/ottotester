/**
 * applyExplicitLibraryBindings — copy-on-select for variant credentials
 * whose per-credential `loginFixtureBinding.mode === 'library'`.
 *
 * Binding lives on `TestData.credentials[i].loginFixtureBinding`
 * (configured from the Test Data page's per-credential picker). We
 * iterate every credential with a role + a library binding
 * and copy the templated spec into this variant.
 *
 * For each such credential, this:
 *   1. Loads the SystemFixture template by libraryId.
 *   2. Substitutes {{ROLE}} and {{ROLE_UPPER}} placeholders with the
 *      credential's role.
 *   3. Hashes the resolved spec; reuses an existing TestScript with the
 *      same hash, or creates a new one.
 *   4. Upserts a fixture-typed TestCase keyed by (variantId, role) and
 *      stamps sourceLibraryId + sourceLibraryVersion at the moment of copy.
 *   5. Writes the resolved spec to disk under tests/_fixtures/<role>.spec.ts
 *      so the planner sees an existing fixture file and Playwright
 *      picks it up at execution time.
 *
 * Idempotent: re-running with no changes does no DB writes beyond the
 * mongoose updatedAt touch. When the library bumps version (specTemplate
 * change), the resolved hash changes, a new TestScript record is created,
 * and the variant's TestCase points at the new id.
 */
import { openFileUnder, PARSED_FILE_LIMIT_BYTES } from '@server/infrastructure/pathSafety.js'
import { runOutputDir } from '@server/infrastructure/playwright/runFolderNames.js'
import * as fs from 'fs'
import * as path from 'path'
import * as fixtureRepo from '@server/domain/systemFixtures/fixtureRepository.js'
import * as testScriptRepo from '@server/domain/testScripts/scriptRepository.js'
import { hashTestScript } from '@server/domain/testScripts/scriptRepository.js'
import { ensureProvenanceHeader } from '@server/domain/testScripts/provenanceHeader.js'
import { writeSpecIn } from '@server/domain/testScripts/scriptWriter.js'
import { testCaseRepo } from '@server/domain/testCases/caseRepository.js'
import { TestPlanRepository } from '@server/domain/testPlans/planRepository.js'
import { FIXTURE_TESTS_DIR } from './runtime.js'
import { pickMatchingFixture, type FixtureMatchInput, type MatchConfidence } from './urlMatcher.js'
import { decideHelperUpgrade } from './signInHelperFingerprint.js'
import { fingerprintScriptSource } from '@server/domain/testScripts/scriptFingerprint.js'
import { getCredentials } from '@server/domain/credentials/credentialsRepository.js'
import { loginFileStem, loginKeyFor, loginSettingStem } from '@server/db/normalizeRole.js'
import { recordDiscoveredAuthUrl } from '@server/domain/variants/variantRepository.js'
import { logRunLine, pathOnly, type RunLog } from '@server/application/pipeline/runLogLines.js'

const planRepo = new TestPlanRepository()

export interface LibraryCopyArgs {
  workspaceId: string
  applicationId: string
  variantId: string
  runId: string
  /** Run directory where the spec file should be written. Optional —
   * when omitted, only DB state is updated and the caller must write the
   * spec to disk separately. */
  runDir?: string
  log: RunLog
}

export interface LibraryCopyResult {
  testCaseId: string
  testScriptId: string
  role: string
  libraryId: string
  libraryVersion: number
  filename: string
  /** The resolved spec source after placeholder substitution. */
  scriptCode: string
  /** Provenance — set only when this copy was driven by a URL match
   * (run-start auto-match, planner reactive, generator pre-check), absent
   * for explicit per-credential bindings. Threaded into logs so a reader
   * can see WHY a helper was chosen and from which signal. */
  matchedUrl?: string
  matchedVia?: 'credential' | 'redirect' | 'href' | 'planner' | 'baseUrl' | 'planner.landedUrl' | 'generator.precheck'
  matchedPattern?: string
}

/** A login-URL signal with where it came from. The run-start resolver
 * tries these against the catalog in confidence order. `source:'planner'`
 * entries are write-back memos from a prior run (a URL confirmed to map
 * to a curated helper). */
export type AuthCandidate = { url: string; source: 'redirect' | 'href' | 'planner' }

/** Provenance values that represent a FRESH discovery (the planner
 * browsing to a URL, or the generator finding one in a fixture's steps)
 * — as opposed to a signal already on the variant (scan candidates,
 * credential, baseUrl). Only fresh discoveries trigger the write-back
 * memo, so re-reading a memoized candidate doesn't loop. */
const DISCOVERY_VIAS: ReadonlySet<NonNullable<LibraryCopyResult['matchedVia']>> =
  new Set(['planner.landedUrl', 'generator.precheck'])

/** Fetch the catalog's match inputs once. Callers that resolve many URLs
 * in a loop (the run-start resolver, the generator pre-check) call this
 * once and pass the result via `copyLibraryFixtureByUrl`'s `catalog` arg
 * so the SystemFixture query isn't repeated per attempt. */
export async function listCatalogForMatch(): Promise<FixtureMatchInput[]> {
  const fixtures = await fixtureRepo.listUrlPatterns()
  return fixtures.map(f => ({ id: f._id, urlPatterns: f.urlPatterns, negativePatterns: f.negativePatterns }))
}

/** Authoring-time, read-only summary of which curated sign-in helper a
 * credential's known sign-in addresses would match — surfaced on the
 * Credentials card so the operator sees how OttoTester will sign in
 * BEFORE a run, and on the Apps card as a read-only echo. `name` is the
 * catalog display name; `confidence` carries the matcher's strength so
 * the card can commit on a strong match and merely suggest on a weak
 * one. */
export interface DetectedSignInMethod {
  libraryId: string
  name: string
  confidence: MatchConfidence
}

/** Load the inputs `detectSignInMethod` needs once: the catalog rows the
 * matcher reasons over (with their negative patterns) and a libraryId →
 * display-name map. Callers that detect across a whole credential list
 * (the credentials read handler) call this once and pass the result into
 * `detectSignInMethod` per credential so the SystemFixture queries aren't
 * repeated per credential. */
type DetectionCatalog = { catalog: FixtureMatchInput[]; nameById: Map<string, string> }

// Process-level TTL cache. The SystemFixture catalog is
// cross-workspace and only changes when the boot seeder runs, so caching it
// for a short window collapses the two reads a burst of GET /test-data
// requests would otherwise each do. A fresh process re-seeds + re-reads;
// the TTL bounds staleness to seconds (a newly-seeded helper just isn't
// detected at authoring time for up to TTL — harmless, the run-time
// resolver is unaffected).
let _detectionCatalogCache: { value: DetectionCatalog; expiresAt: number } | null = null
const DETECTION_CATALOG_TTL_MS = 60_000

export async function loadSignInDetectionCatalog(): Promise<DetectionCatalog> {
  const now = Date.now()
  if (_detectionCatalogCache && _detectionCatalogCache.expiresAt > now) {
    return _detectionCatalogCache.value
  }
  const [catalog, named] = await Promise.all([
    listCatalogForMatch(),
    fixtureRepo.listCatalog(),
  ])
  const nameById = new Map<string, string>(named.map(f => [f._id, f.name]))
  const value: DetectionCatalog = { catalog, nameById }
  _detectionCatalogCache = { value, expiresAt: now + DETECTION_CATALOG_TTL_MS }
  return value
}

/** Pure: the curated sign-in helper a credential's known sign-in
 * addresses match, or null when none match. Reuses the SAME signal
 * ordering (`planCredentialUrlAttempts`) and matcher (`pickMatchingFixture`)
 * the deterministic run-start resolver uses, so this authoring-time
 * preview can never disagree with what the run actually does. First
 * address that matches wins. Returns null when the credential opted out
 * (`mode:'none'`) or is explicitly pinned (`mode:'library'`) — those
 * states are surfaced directly from the binding, not from detection.
 * Exported so the detection contract is locked in a unit test that
 * exercises the real primitives without standing up a DB. */
export function detectSignInMethod(
  cred: { loginFixtureBinding?: { mode?: string }; steps?: Array<{ loginUrl?: string }> },
  authCandidates: AuthCandidate[] | undefined,
  baseUrl: string,
  catalog: readonly FixtureMatchInput[],
  nameById: ReadonlyMap<string, string>,
): DetectedSignInMethod | null {
  const attempts = planCredentialUrlAttempts(cred, authCandidates, baseUrl)
  for (const attempt of attempts) {
    const match = pickMatchingFixture(catalog, attempt.url)
    if (match) {
      return {
        libraryId: match.fixtureKey,
        name: nameById.get(match.fixtureKey) ?? match.fixtureKey,
        confidence: match.confidence,
      }
    }
  }
  return null
}

/** Substitute {{ROLE}} and {{ROLE_UPPER}} in a templated spec string. */
export function substituteRolePlaceholders(specTemplate: string, role: string): string {
  const upper = loginSettingStem(role)
  return specTemplate
    .replace(/\{\{ROLE_UPPER\}\}/g, upper)
    .replace(/\{\{ROLE\}\}/g, role)
}

/** Filename to use for a fixture spec. Lives under tests/_fixtures, where
 * the run's config looks for it by its exact file (`setupStepFile`).
 * Sanitizes the role for filesystem safety. */
export function fixtureFilename(role: string): string {
  return `tests/${FIXTURE_TESTS_DIR}/${loginFileStem(role)}.spec.ts`
}

/** Copy a single library fixture into a variant. Shared by the run-
 * start "explicit binding" path and the planner's "auto-detect" path
 * (Inc 7's match_library_fixture tool). Idempotent: same role + same
 * library version + same template content reuses the existing
 * TestScript and is a no-op TestCase upsert.
 *
 * When `stampedLibraryVersion` is provided (run-start path) AND a
 * fixture plan already exists for this role with a
 * matching `sourceLibraryVersion`, the existing plan is returned
 * unchanged. This is the version-pin honoring path: a seeder bump
 * doesn't silently rewrite a binding the user explicitly pinned. The
 * planner's auto-detect path doesn't pass this argument — it always
 * picks up the current catalog version (the user hasn't expressed a
 * preference for an older one). */
export async function copyLibraryFixtureToVariant(args: LibraryCopyArgs & {
  role: string
  libraryId: string
  /** Version stamped on the per-credential binding at bind time. When
   * present and an existing fixture plan already matches, skip the
   * re-copy so a catalog bump doesn't change behavior. */
  stampedLibraryVersion?: number
  /** Present only when this copy was driven by a URL match (the
   * run-start auto-match, planner tool, or generator pre-check). Stamped
   * onto the fixture plan for audit + the post-execution write-back gate;
   * absent for explicit per-credential pins. */
  signInResolution?: {
    sourceUrl: string
    via: NonNullable<LibraryCopyResult['matchedVia']>
    confidence: 'high' | 'low'
    reason: string
  }
  /** The app's sign-in ENTRY url (the requested, pre-redirect
   * address the planner navigated to that initiated the sign-in). Stamped
   * onto the fixture plan as `signInEntryUrl` so the orchestrator threads
   * it into `AUTH_<ROLE>_LOGIN_URL`. Distinct from `signInResolution.sourceUrl`,
   * which is the RESOLVED post-redirect IdP url (one-time OIDC state that
   * won't replay). Present only on the URL-match discovery path; absent for
   * explicit pins. */
  signInEntryUrl?: string
}): Promise<LibraryCopyResult | null> {
  const { workspaceId, applicationId, variantId, runId, runDir, log, role, libraryId, stampedLibraryVersion, signInResolution, signInEntryUrl } = args
  // The role the helper is filled in and stored under, resolved the same
  // way as a test's: the login's key, in the exact casing of its existing
  // sign-in step. The helper saves its session to `.auth/{{ROLE}}.json`, so
  // a replacement must keep the casing its dependent tests load.
  const trimmedRole = role.trim() ? ((await testCaseRepo.linkToLogin(variantId, role)).role ?? role.trim()) : ''
  if (!trimmedRole) {
    log('debug', `copyLibraryFixtureToVariant: empty role; skipping`)
    return null
  }

  // Version-pin honoring. Check for an existing fixture
  // plan whose `sourceLibraryVersion` already matches the binding's
  // stamped version BEFORE reading the catalog. If they match, the
  // user's pinned choice is satisfied by what's already on the
  // variant — preserve it verbatim, skip the DB upsert + TestScript
  // re-create, but still write the spec to disk for this run (run dirs
  // are per-run and start empty). The catalog may have advanced to a
  // newer version since the user picked; that version stays invisible
  // until they explicitly re-bind.
  if (stampedLibraryVersion !== undefined) {
    const existing = await testCaseRepo.findFixturePlanByRole(variantId, trimmedRole)
    if (existing
      && existing.sourceLibraryId === libraryId
      && existing.sourceLibraryVersion === stampedLibraryVersion
      && existing.testScriptId) {
      const pinnedScript = await testScriptRepo.findById(existing.testScriptId)
      if (pinnedScript) {
        const filename = existing.file || fixtureFilename(trimmedRole)
        if (runDir) {
          writeSpecIn(runDir, filename, existing.name, ensureProvenanceHeader(pinnedScript.scriptCode, existing._id))
        }
        log('debug', `Library binding: existing fixture plan for role '${trimmedRole}' already matches pinned version v${stampedLibraryVersion} of '${libraryId}' — preserved without re-copy.`)
        return {
          testCaseId: existing._id,
          testScriptId: pinnedScript._id,
          role: trimmedRole,
          libraryId,
          libraryVersion: stampedLibraryVersion,
          filename,
          scriptCode: pinnedScript.scriptCode,
        }
      }
      // Fixture plan present but the pinned TestScript is gone — fall
      // through to the catalog re-read and let the normal upsert path
      // rebuild from the current template. Defensive against orphan
      // TestCase rows.
    }
  }

  const sysFixture = await fixtureRepo.findById(libraryId)
  if (!sysFixture) {
    log('debug', `Credential '${trimmedRole}' references library id '${libraryId}', which is not in the catalog`)
    logRunLine(log, 'warn', { stage: 'setup', result: 'failed', said: [`the ${trimmedRole} sign-in names a built-in sign-in step that isn't available any more`, 'pick its sign-in step again in Test Data'] })
    return null
  }

  const scriptCode = substituteRolePlaceholders(sysFixture.specTemplate, trimmedRole)
  const filename = fixtureFilename(trimmedRole)
  const testName = `Login as ${trimmedRole} via ${sysFixture.name}`
  // Library-fixture hash: the substituted spec source is the entire
  // identity (no English plan). Pass the source as a single step's
  // `perform` so the hash composition matches the planner-driven path
  // where `mcpSteps` carries the test's content.
  const hash = hashTestScript(testName, [{ perform: scriptCode, expect: [] }])

  const plan = await planRepo.ensure(workspaceId, applicationId, variantId, runId)

  // Resolve the TestScript ↔ TestCase reference cycle on the TestCase
  // side. Create the fixture plan FIRST — its `testScriptId` is optional,
  // so it can exist briefly without a script — then create the script
  // with the plan's id as its (required) `testCaseId`, then link the
  // script back and flip the plan to 'scripted' in one write. The prior
  // order created the script first with a placeholder `testCaseId: ''`,
  // which threw at run kickoff because `TestScript.testCaseId` is
  // `required: true` and Mongoose rejects the empty string.
  const tc = await testCaseRepo.upsertFixturePlanByRole({
    workspaceId,
    planId: plan._id,
    applicationId,
    variantId,
    name: testName,
    description: sysFixture.description || `Pre-canned login fixture from ${sysFixture.name} library entry.`,
    role: trimmedRole,
    type: 'fixture',
    sourceLibraryId: libraryId,
    sourceLibraryVersion: sysFixture.version,
    // Save a content-only fingerprint of exactly what we
    // materialized, so a later run can tell this copy is untouched and
    // safely auto-upgrade it when the catalog moves ahead.
    signInHelperFingerprint: fingerprintScriptSource(scriptCode),
    // Stamp the match provenance so the orchestrator can write
    // signInSourceUrl back AFTER a green auth (resolvedAt at copy time).
    // ALWAYS reflect the current resolution: set on a URL match, or clear
    // on a non-URL copy (an explicit pin) so a prior run's stale match
    // can't drive a write-back.
    signInSourceUrl: signInResolution?.sourceUrl,
    signInMatchedVia: signInResolution?.via,
    signInMatchConfidence: signInResolution?.confidence,
    signInMatchReason: signInResolution?.reason,
    signInResolvedAt: signInResolution ? new Date() : undefined,
    // Stamp the entry url on the same URL-match path. Tied to
    // signInResolution: present together on a discovery copy, cleared
    // together on a non-URL pin (clearSignInResolution $unsets it).
    signInEntryUrl: signInResolution ? signInEntryUrl : undefined,
    clearSignInResolution: !signInResolution,
    file: filename,
  })

  // Reuse a TestScript with the same content hash if one exists for
  // this app+variant. Otherwise create a new one. The hash composes
  // role + library version + selectors, so any material change yields
  // a new record.
  const script = await testScriptRepo.findOrCreateByContentHash({
    workspaceId,
    applicationId,
    variantId,
    testCaseId: tc._id,
    hash,
    name: testName,
    scriptCode,
    createdByRunId: runId,
  })

  // Link script → plan and mark the plan 'scripted'. Status only flips to
  // 'scripted' together with `testScriptId`, so the "scripted ⇒ has
  // script" invariant holds even if the run dies between the writes.
  await testCaseRepo.markScripted(tc._id, script._id)

  if (runDir) {
    writeSpecIn(runDir, filename, testName, ensureProvenanceHeader(scriptCode, tc._id))
  }

  log('debug', `Library binding: copied '${sysFixture.name}' v${sysFixture.version} into fixture for role '${trimmedRole}'`)
  return {
    testCaseId: tc._id,
    testScriptId: script._id,
    role: trimmedRole,
    libraryId,
    libraryVersion: sysFixture.version,
    filename,
    scriptCode,
  }
}

/** Match a single URL against the SystemFixture catalog and, on a hit,
 * copy the curated template into the variant for `role`. The shared
 * catalog-match + copy core — lifted out so all three URL-driven seams
 * use ONE implementation (SWEEP-FIRST / refactor-for-reuse):
 *   - run-start auto-match (`autoMatchLibraryFixturesByUrl`, L2)
 *   - the planner's reactive `match_library_fixture` tool (L4)
 *   - the generator's pre-check before hand-generating a fixture spec
 *
 * Returns null when no catalog entry's urlPatterns cover the URL's
 * hostname (caller then falls back / composes). `via` is provenance for
 * the log + result; it does not affect matching. The copy itself is
 * idempotent by `(variantId, role)` inside `copyLibraryFixtureToVariant`. */
export async function copyLibraryFixtureByUrl(args: LibraryCopyArgs & {
  role: string
  url: string
  via?: LibraryCopyResult['matchedVia']
  /** The sign-in ENTRY url (requested, pre-redirect). The login-
   * wall observer passes the requested (pre-redirect) url here — present
   * only when the call named a destination — while
   * `url` carries the resolved post-redirect url that the catalog match
   * runs against. Threaded onto the fixture plan as `signInEntryUrl`. When
   * omitted (callers that only know a single url, e.g. the run-start
   * resolver matching a credential url), no entry url is stamped. */
  entryUrl?: string
  /** Pre-fetched catalog to match against. When omitted the catalog is
   * fetched here (fine for one-shot callers like the planner tool); loop
   * callers (run-start resolver, generator pre-check) pass it once to
   * avoid a SystemFixture query per attempt. */
  catalog?: readonly FixtureMatchInput[]
}): Promise<LibraryCopyResult | null> {
  const candidates = args.catalog ?? await listCatalogForMatch()
  const match = pickMatchingFixture(candidates, args.url)
  if (!match) return null

  const result = await copyLibraryFixtureToVariant({
    ...args,
    libraryId: match.fixtureKey,
    // Stamp match provenance for the post-execution write-back gate.
    // Only when we know the via (always set on the URL-match
    // path); the audit reason/confidence come straight off the matcher.
    signInResolution: args.via
      ? { sourceUrl: args.url, via: args.via, confidence: match.confidence, reason: match.reason }
      : undefined,
    // Entry url (pre-redirect) for AUTH_<ROLE>_LOGIN_URL; only
    // meaningful alongside a match provenance (the discovery path).
    signInEntryUrl: args.entryUrl,
  })
  if (!result) return null

  // Write-back is NO LONGER done here. Materialization proves only
  // that a URL matched the catalog — not that the login actually worked.
  // Memoizing at this point could record a URL the planner merely landed
  // on but never authenticated against, making run 2 deterministically
  // wrong. The provenance needed for write-back is stamped on the fixture
  // plan (signInSourceUrl / signInMatchedVia) above; the orchestrator
  // flushes the memo via `writeBackConfirmedSignIns` AFTER a green auth.

  return { ...result, matchedUrl: args.url, matchedVia: args.via, matchedPattern: match.matchedPattern }
}

/** True when a `matchedVia` value represents a FRESH discovery (the
 * planner browsing to a URL, or the generator pre-check finding one) — the
 * only provenance that triggers a write-back memo. Accepts string|undefined
 * so callers (e.g. the orchestrator reading a stamped fixture plan) don't
 * need the literal union. */
export function isDiscoveryVia(via: string | undefined): boolean {
  return via !== undefined && DISCOVERY_VIAS.has(via as NonNullable<LibraryCopyResult['matchedVia']>)
}

/** Post-execution sign-in write-back. For every fixture plan that
 * was URL-matched from a FRESH discovery and whose role AUTHENTICATED
 * GREEN this run, memoize the discovered URL onto the variant's
 * `scan.authCandidates` so the next run resolves it deterministically at
 * run-start (L2) with zero exploration.
 *
 * "Authenticated green" is proven by `.auth/<role>.json` existing in the
 * run directory: the fixture spec writes storageState ONLY after its final
 * assertion confirms it reached the app origin, and `.auth/` is wiped at
 * scaffold — so the file's presence is a confirmed login, not a proxy. A
 * landed-but-failed login leaves no file and is never memoized.
 *
 * Best-effort and idempotent (the repo dedups by URL; user-entered values
 * are never overwritten). Returns the count written, for logging/tests.
 * Takes the plans as a param rather than fetching them so the gate is
 * unit-testable without a DB. */
export async function writeBackConfirmedSignIns(args: {
  variantId: string
  runDir: string
  fixturePlans: ReadonlyArray<{ role?: string; signInSourceUrl?: string; signInMatchedVia?: string }>
  log: RunLog
}): Promise<number> {
  let written = 0
  // In the output folder, never through the run folder's `.auth` link.
  const authDir = path.resolve(runOutputDir(args.runDir), '.auth')
  for (const fp of args.fixturePlans) {
    if (!fp.signInSourceUrl || !fp.role || !isDiscoveryVia(fp.signInMatchedVia)) continue
    const authFile = path.resolve(authDir, `${fp.role}.json`)
    // Defense: role is operator-controlled. A role with
    // path separators or '..' could resolve outside .auth/ and make an
    // unrelated existing file read as a green auth. Require the resolved
    // file to sit DIRECTLY inside .auth/.
    if (path.dirname(authFile) !== authDir) continue
    // Test code wrote it, so it is checked as everything it wrote is: a
    // plain file really inside the output folder, never reached through a
    // link (`openFileUnder`). A planted link reads as not signed in.
    const opened = openFileUnder(runOutputDir(args.runDir), authFile, PARSED_FILE_LIMIT_BYTES)
    if (opened === null) continue // not authenticated green → never memoize
    fs.closeSync(opened.fd)
    try {
      await recordDiscoveredAuthUrl(args.variantId, fp.signInSourceUrl)
      written++
      args.log('debug', `Sign-in URL write-back: '${pathOnly(fp.signInSourceUrl)}' for role '${fp.role}' (authenticated green)`)
    } catch (err) {
      args.log('debug', `Sign-in URL write-back failed for role '${fp.role}'`, String(err instanceof Error ? err.message : String(err)))
    }
  }
  return written
}

/** Pure: pick `(role, libraryId, libraryVersion?)` triples from a
 * credential list for everything bound to a library entry. A credential
 * contributes when its role is non-empty AND
 * `loginFixtureBinding.mode === 'library'` AND `libraryId` is set.
 * `libraryVersion` is the version stamped at bind time —
 * passes through here verbatim so the downstream copy can honor the pin.
 * Exported so the test surface can lock the filter logic down without
 * standing up the full DB-touching path inside
 * `applyExplicitLibraryBindings`. */
export function pickLibraryBoundCredentials(
  credentials: Array<{
    roles?: readonly string[]
    key?: string
    loginFixtureBinding?: { mode?: string; libraryId?: string; libraryVersion?: number }
  }>,
): Array<{ role: string; libraryId: string; libraryVersion?: number }> {
  // The login's fixed key, not its current role: the helper's file name,
  // placeholders and sign-in step all come from it and must survive a rename.
  return credentials
    .filter(c => {
      const role = loginKeyFor(c)
      const binding = c.loginFixtureBinding
      return Boolean(role && binding?.mode === 'library' && binding.libraryId)
    })
    .map(c => ({
      role: loginKeyFor(c),
      libraryId: c.loginFixtureBinding!.libraryId as string,
      libraryVersion: c.loginFixtureBinding!.libraryVersion,
    }))
}

export async function applyExplicitLibraryBindings(args: LibraryCopyArgs): Promise<LibraryCopyResult[]> {
  const { variantId, log } = args

  // Read per-credential bindings directly. We used to go through
  // the now-deleted variant-level resolver; the new surface
  // (`TestData.credentials[i].loginFixtureBinding`) is the canonical
  // and only source of truth.
  const credentials = await getCredentials(variantId)
  const explicit = pickLibraryBoundCredentials(credentials)
  if (explicit.length === 0) return []

  const results: LibraryCopyResult[] = []
  for (const r of explicit) {
    const result = await copyLibraryFixtureToVariant({
      ...args,
      role: r.role,
      libraryId: r.libraryId,
      stampedLibraryVersion: r.libraryVersion,
      log,
    })
    if (result) results.push(result)
  }
  return results
}

/** L2 — deterministic run-start URL auto-match. The CORRECTNESS source
 * of truth for curated sign-in helpers: for every credential role on the
 * default ('auto'/absent) binding that does NOT already have a
 * materialized helper, try each known login-URL signal against the
 * catalog and copy the first match. Independent of the planner LLM and
 * of landing-page form detection (`scan.authRequired`) — this is what
 * makes a redirect-based IdP like Login.gov resolve when the old
 * planner-only path could not.
 *
 * Signal priority (highest confidence first):
 *   1. the credential's user-entered `loginUrl`
 *   2. scanner-observed `authCandidates` (redirect, then off-origin hrefs)
 *   3. the app `baseUrl` (last resort — only matches if the app's own
 *      host carries an IdP pattern; harmless otherwise)
 *
 * Skips `mode:'none'` (user opted out) and `mode:'library'` (handled by
 * `applyExplicitLibraryBindings`, which honors the version pin). The
 * `(variantId, role)` existence check is the idempotency seam — a role
 * already materialized this run (explicit pass) or by a prior run is
 * never re-copied. */
/** Pure: the ordered `(url, via)` attempts the run-start resolver makes
 * for ONE credential, in confidence order — credential loginUrl, then
 * scanner-observed candidates, then the app baseUrl. Empty when the
 * credential opted out (`mode:'none'`) or is owned by the explicit-
 * binding path (`mode:'library'`). Exported so the priority + skip
 * invariants are locked in a unit test without standing up the DB-
 * touching resolver around them. */
export function planCredentialUrlAttempts(
  cred: { loginFixtureBinding?: { mode?: string }; steps?: Array<{ loginUrl?: string }> },
  authCandidates: AuthCandidate[] | undefined,
  baseUrl: string,
): Array<{ url: string; via: NonNullable<LibraryCopyResult['matchedVia']> }> {
  const mode = cred.loginFixtureBinding?.mode
  if (mode === 'none' || mode === 'library') return []
  const credLoginUrl = cred.steps
    ?.map(s => s.loginUrl)
    .find((u): u is string => typeof u === 'string' && u.trim().length > 0)
  const ordered: Array<{ url: string; via: NonNullable<LibraryCopyResult['matchedVia']> }> = []
  if (credLoginUrl) ordered.push({ url: credLoginUrl.trim(), via: 'credential' })
  for (const c of authCandidates ?? []) ordered.push({ url: c.url, via: c.source })
  ordered.push({ url: baseUrl, via: 'baseUrl' })
  return ordered
}

export async function autoMatchLibraryFixturesByUrl(args: LibraryCopyArgs & {
  baseUrl: string
  authCandidates?: AuthCandidate[]
}): Promise<LibraryCopyResult[]> {
  const { variantId, baseUrl, authCandidates, log } = args
  const credentials = await getCredentials(variantId)
  const results: LibraryCopyResult[] = []
  // Fetch the catalog once for the whole credentials × URLs sweep.
  const catalog = await listCatalogForMatch()

  for (const cred of credentials) {
    // The login's fixed key, so the helper it installs keeps its names after
    // the role is renamed.
    const role = loginKeyFor(cred)
    if (!role) continue
    const ordered = planCredentialUrlAttempts(cred, authCandidates, baseUrl)
    if (ordered.length === 0) continue // opted out / explicit-binding owned

    // A role already materialized this run (explicit pass) or by a
    // prior run. Pinned copies never reach here (their credential yields no
    // URL attempts and is filtered above), so `existing` is always an
    // AUTO-matched copy. Decide whether it is behind the catalog and safe
    // to auto-upgrade.
    const existing = await testCaseRepo.findFixturePlanByRole(variantId, role)
    if (existing) {
      const catalogFixture = existing.sourceLibraryId
        ? await fixtureRepo.findById(existing.sourceLibraryId)
        : null
      const behind = catalogFixture !== null
        && existing.sourceLibraryVersion !== undefined
        && existing.sourceLibraryVersion < catalogFixture.version
      // Read the live script only when we might need to compare it (behind
      // AND there is a fingerprint to compare against) — the common
      // up-to-date path stays a single catalog read.
      const live = behind && existing.signInHelperFingerprint !== undefined && existing.testScriptId
        ? await testScriptRepo.findById(existing.testScriptId)
        : null
      const decision = decideHelperUpgrade({
        installedVersion: existing.sourceLibraryVersion,
        catalogVersion: catalogFixture?.version,
        savedFingerprint: existing.signInHelperFingerprint,
        liveScriptCode: live?.scriptCode,
      })
      if (decision.action === 'skip') continue
      if (decision.action === 'keep-edited') {
        await testCaseRepo.setSignInHelperUpgradeAvailable(existing._id, decision.catalogVersion)
        logRunLine(log, 'info', { stage: 'setup', result: 'skipped', test: existing.name, said: [`a newer version (${decision.catalogVersion}) of this built-in sign-in step is out, but your copy was edited, so it's kept`] })
        continue
      }
      // action === 'upgrade' — re-materialize the SAME library at the
      // current catalog version. Direct, NOT a URL re-match: the issue
      // promises to update the installed helper, and a re-match can return
      // null (match patterns changed) or drift to another provider (Codex
      // review). Preserve the existing sign-in provenance so the discovered
      // entry url (AUTH_<ROLE>_LOGIN_URL) survives the upgrade. `matchedVia`
      // is left unset on the pushed result, so an upgrade never triggers a
      // write-back — nothing freshly matched a URL.
      const upgraded = await copyLibraryFixtureToVariant({
        ...args,
        role,
        libraryId: existing.sourceLibraryId!,
        signInResolution: existing.signInMatchedVia
          ? {
              sourceUrl: existing.signInSourceUrl ?? '',
              via: existing.signInMatchedVia as NonNullable<LibraryCopyResult['matchedVia']>,
              confidence: existing.signInMatchConfidence === 'low' ? 'low' : 'high',
              reason: existing.signInMatchReason ?? '',
            }
          : undefined,
        signInEntryUrl: existing.signInEntryUrl,
      })
      if (upgraded) {
        results.push(upgraded)
        logRunLine(log, 'info', { stage: 'setup', result: 'done', test: existing.name, said: [`updated this built-in sign-in step to version ${decision.catalogVersion}`] })
      }
      continue
    }

    for (const cand of ordered) {
      const hit = await copyLibraryFixtureByUrl({ ...args, role, url: cand.url, via: cand.via, catalog })
      if (hit) {
        log('debug', `Run-start auto-match: '${hit.libraryId}' v${hit.libraryVersion} → role '${role}' via ${cand.via} page '${pathOnly(cand.url)}' (pattern '${hit.matchedPattern}')`)
        results.push(hit)
        break
      }
    }
  }
  return results
}

/** Run-start fixture resolution entry point called by the orchestrator.
 * Explicit per-credential library selections first (they honor the
 * user's version pin), then deterministic URL auto-match for every
 * remaining role. The auto pass's `(variantId, role)` idempotency check
 * naturally skips anything the explicit pass already materialized.
 *
 * This is the seam that replaced the bare `applyExplicitLibraryBindings`
 * call: explicit bindings alone left default-`auto` credentials (the
 * common case for a redirect IdP) with no helper at all. */
export async function resolveRunStartFixtures(args: LibraryCopyArgs & {
  baseUrl: string
  authCandidates?: AuthCandidate[]
}): Promise<LibraryCopyResult[]> {
  const explicit = await applyExplicitLibraryBindings(args)
  const auto = await autoMatchLibraryFixturesByUrl(args)
  return [...explicit, ...auto]
}
