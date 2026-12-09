/**
 * `match_library_fixture` tool — planner-callable fixture-plan
 * resolver for login walls.
 *
 * When the planner agent encounters a login URL during exploration, it
 * calls this tool with the URL and a credential role. The server
 * resolves the request through a three-step waterfall:
 *
 *   1. Local fixture-plan check. If a TestCase with `type='fixture'`,
 *      role=<role> already exists on this variant, return it
 *      regardless of provenance (library-sourced or planner-composed).
 *      Prevents the planner from duplicating a fixture plan that prior
 *      runs already established.
 *   2. SystemFixture library URL match. If a library entry's
 *      `urlPatterns` covers the URL, copy the templated spec into the
 *      variant (substituting the role) and return the resulting
 *      fixture-plan's testCaseId.
 *   3. No match. Return `{ matched: false }` so the planner composes
 *      the fixture from scratch via `fill_login_step`.
 *
 * The per-credential auth binding (`TestData.credentials[i].loginFixtureBinding`,
 * configured on Test Data) gates only the entry path:
 *   - 'none':    returns matched=false unconditionally before the
 *     waterfall (user opted out).
 *   - 'library': run-start copy already populated the local fixture
 *     plan in most cases — step 1 picks it up. If the run-start copy
 *     missed (stale libraryId, etc.), step 2 acts as a recovery path.
 *   - 'auto':    full waterfall (step 1 → 2 → 3).
 *
 * The binding is read directly from the credential —
 * the prior variant-level resolver was deleted along with the
 * `AuthFixtureSection` UI. Per-credential is the canonical and only
 * surface.
 *
 * The local check was once gated on mode='library' AND
 * sourceLibraryId being set, which made planner-composed fixture
 * plans invisible on mode='auto' variants. Phoenix trace evidence
 * showed the planner duplicating an existing subscriber fixture as a
 * result. Step 1 is now provenance-agnostic.
 *
 * See the "Vocabulary: fixture vs fixture plan" section in CLAUDE.md.
 *
 * AI-SDK-shaped exports (`matchLibraryFixtureTool`, etc.) sit
 * alongside the legacy `getMatchLibraryFixtureTool()` factory. The
 * factory still returns the OpenAI `ChatCompletionTool` shape because
 * the auth-tools surface is consumed by `AgentRunner` (planner),
 * which still takes tools in that shape. The AI-SDK shape is ready for
 * the planner migration follow-up; the side-effect dispatcher
 * (`handleMatchLibraryFixture`) stays separate so it can be reused by
 * both `additionalToolHandler` and any future AI-SDK `execute`
 * binding.
 */
import { tool } from 'ai'
import { z } from 'zod'

import { findCredentialByRole } from '@server/domain/credentials/credentialsRepository.js'
import { loginKeyFor } from '@server/db/normalizeRole.js'
import { testCaseRepo } from '@server/domain/testCases/index.js'
import { copyLibraryFixtureByUrl } from '@server/application/fixtures/librarySelector.js'

const MATCH_LIBRARY_FIXTURE_DESCRIPTION =
  'Resolve a login URL to a fixture plan via a three-step waterfall. Use this when you ' +
  'encounter a login wall during exploration — call BEFORE composing the fixture yourself.\n' +
  '\n**How it resolves:**\n' +
  '1. Local fixture-plan check — if this variant already has a fixture for `role` (from any ' +
  'prior run, regardless of whether it came from the library or was composed by hand), return ' +
  'it. Prevents duplicating fixtures across runs.\n' +
  '2. SystemFixture library URL match — if a curated library entry (Login.gov, Okta, etc.) ' +
  'covers this URL hostname, copy its template into this variant and return the new fixture-' +
  'plan id. The library has curated selectors and lockout-aware behavior you cannot match by ' +
  'exploring.\n' +
  '3. No match — return matched=false. Compose the fixture yourself using `fill_login_step` ' +
  'to walk the flow, then emit a fixture TestCase per the usual flow.\n' +
  '\n**Outcomes:**\n' +
  '- `matched: true` — `testCaseId` references the fixture plan to use for this role. Use it ' +
  'in your plan; do NOT emit a duplicate fixture TestCase yourself.\n' +
  '- `matched: false` — no fixture available; the planner must compose one. The `reason` field ' +
  'explains which step bailed (no credential for role, user opted out, no library URL match).\n' +
  '\nThe per-credential auth binding (configured on Test Data) gates only the entry path: ' +
  '`none` returns matched=false unconditionally (user opted out); `library` and `auto` both ' +
  'flow through the waterfall above.'

export const matchLibraryFixtureInputSchema = z.object({
  url: z
    .string()
    .describe(
      'The full URL the agent has navigated to and identified as a login wall (e.g. "https://idp.int.identitysandbox.gov/").',
    ),
  role: z
    .string()
    .describe(
      'The credential role this login authenticates as (e.g. "applicant", "reviewer"). Must match a credential `role` in Test Data for the current variant. If no credential exists for the role the tool returns matched=false with a reason.',
    ),
})

export type MatchLibraryFixtureInput = z.infer<typeof matchLibraryFixtureInputSchema>

/** AI SDK tool object for the auth surface's `match_library_fixture`
 * call. */
export const matchLibraryFixtureTool = tool({
  description: MATCH_LIBRARY_FIXTURE_DESCRIPTION,
  inputSchema: matchLibraryFixtureInputSchema,
})

/** Back-compat factory: returns the legacy OpenAI `ChatCompletionTool`
 * shape, which `AgentRunner` still takes its tools in, so the planner
 * agent keeps working. Once `AgentRunner` takes AI-SDK tools, delete
 * this function and its callers' imports. */
export function getMatchLibraryFixtureTool() {
  return {
    type: 'function' as const,
    function: {
      name: 'match_library_fixture',
      description: MATCH_LIBRARY_FIXTURE_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: 'The full URL the agent has navigated to and identified as a login wall (e.g. "https://idp.int.identitysandbox.gov/").',
          },
          role: {
            type: 'string',
            description: 'The credential role this login authenticates as (e.g. "applicant", "reviewer"). Must match a credential `role` in Test Data for the current variant. If no credential exists for the role the tool returns matched=false with a reason.',
          },
        },
        required: ['url', 'role'],
      },
    },
  }
}

export interface HandleMatchLibraryFixtureParams {
  args: Record<string, unknown>
  workspaceId: string
  applicationId: string
  variantId: string
  runId: string
  runDir?: string
  log: (level: 'info' | 'warn' | 'error' | 'debug', msg: string) => void
}

export interface MatchLibraryFixtureResult {
  matched: boolean
  /** Reason for matched=false. Surfaced to agent so it can choose the
   * right fallback (compose vs skip). */
  reason?: string
  /** When matched=true: testCaseId of the variant copy. Planner uses
   * this id as the fixture reference for any test case with this role. */
  fixtureId?: string
  /** SystemFixture id (e.g. 'loginGov'). */
  libraryId?: string
  /** Library entry version at copy time. */
  libraryVersion?: number
  /** Pattern that matched (for log/audit). */
  matchedPattern?: string
}

export async function handleMatchLibraryFixture(p: HandleMatchLibraryFixtureParams): Promise<string> {
  const url = typeof p.args.url === 'string' ? p.args.url : ''
  const role = typeof p.args.role === 'string' ? p.args.role.trim() : ''

  if (!url || !role) {
    return jsonResult({ matched: false, reason: 'url and role are required' })
  }

  // Confirm a credential exists for the role and read its binding in
  // one shot — both come from the same TestData document.
  const cred = await findCredentialByRole(p.variantId, role)
  if (!cred) {
    return jsonResult({
      matched: false,
      reason: `No credential exists for role '${role}' in this variant's Test Data; cannot bind a fixture.`,
    })
  }

  // Read the mode straight off the credential. Absent binding => 'auto'
  // (the historical default — credentials predate the per-credential
  // picker get the auto-detect behavior unless the user explicitly
  // changes it).
  const mode = cred.loginFixtureBinding?.mode ?? 'auto'

  if (mode === 'none') {
    return jsonResult({
      matched: false,
      reason: `Credential auth binding for role '${role}' is 'none' — user opted out of library matching.`,
    })
  }

  // STEP 1 — Local check. Does a fixture plan for this role already
  // exist on this variant? If yes, return it regardless of provenance.
  // Covers (a) library run-start copies (sourceLibraryId set), (b)
  // prior match_library_fixture URL hits (sourceLibraryId set), AND
  // (c) planner-composed fixture plans from prior runs (no
  // sourceLibraryId). The planner must NEVER duplicate an existing
  // fixture for the role, regardless of where it came from. This
  // single check replaces the prior mode='library'-gated check that
  // additionally required sourceLibraryId — that filter made planner-
  // composed fixtures invisible to mode='auto' variants and was the
  // root cause of a "Compose the fixture yourself" misdirect when
  // a fixture plan already existed.
  const existing = await testCaseRepo.findFixturePlanByRole(p.variantId, role)
  if (existing) {
    return jsonResult({
      matched: true,
      fixtureId: existing._id,
      libraryId: existing.sourceLibraryId,
      libraryVersion: existing.sourceLibraryVersion,
      reason: existing.sourceLibraryId
        ? `Existing library-sourced fixture plan for role '${role}'.`
        : `Existing variant fixture plan for role '${role}' (composed by a prior planner run).`,
    })
  }

  // STEP 2 — No local fixture plan. Try the SystemFixture library by
  // URL pattern via the shared catalog-match + copy core (the same code
  // the run-start L2 resolver and the generator pre-check use). Applies
  // to both mode='auto' and mode='library' (in the latter case the
  // run-start copy missed; this is the recovery path). Provenance
  // 'planner.landedUrl' records that this hit came from a URL the
  // planner navigated to during exploration.
  const hit = await copyLibraryFixtureByUrl({
    workspaceId: p.workspaceId,
    applicationId: p.applicationId,
    variantId: p.variantId,
    runId: p.runId,
    runDir: p.runDir,
    // The login's fixed key, not the name the agent typed: the helper's file
    // name, placeholders and sign-in step come from it and must outlive a
    // rename of the role.
    role: loginKeyFor(cred),
    url,
    via: 'planner.landedUrl',
    log: p.log,
  })

  if (!hit) {
    // null is "no curated helper was applied" — covers both no
    // urlPattern match AND a match whose copy failed (e.g. the catalog
    // entry was deleted between the pattern list and the fetch; that
    // path is logged as a warning inside copyLibraryFixtureToVariant).
    // Keep the reason neutral so a transient copy failure doesn't
    // masquerade to the planner as a definitive "no match".
    return jsonResult({
      matched: false,
      reason: `No curated sign-in helper was applied for this URL. Compose the fixture yourself with fill_login_step.`,
    })
  }

  p.log('debug', `match_library_fixture: '${hit.libraryId}' matched URL hostname via pattern '${hit.matchedPattern}' — copied for role '${role}'`)

  return jsonResult({
    matched: true,
    fixtureId: hit.testCaseId,
    libraryId: hit.libraryId,
    libraryVersion: hit.libraryVersion,
    matchedPattern: hit.matchedPattern,
  })
}

function jsonResult(r: MatchLibraryFixtureResult): string {
  return JSON.stringify(r)
}
