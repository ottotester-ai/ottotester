/**
 * /api/test-data — credentials surface for the TestData document
 * (one per variant).
 *
 * The legacy embedded shared-set TEXT and per-test-case data surfaces
 * this router used to own (the shared-set upsert/rows/delete,
 * field-source/review-flag, and test-case-data routes) are retired. A
 * test's data now lives in the unified TestDataSet collection, edited
 * via `/api/workspaces/:workspaceId/test-data-sets`, which also holds
 * the file-cell upload/delete routes. What remains here:
 *   - Credentials read/write (`GET /:vid`, `PUT /:vid/credentials`).
 *   - Importing Test Data from another variant
 *     (`POST /:vid/copy-from/:sourceVid`): sets and credentials together.
 *
 * Role gates:
 *   - Read response (`GET /:vid`) redacts decrypted bearer fields
 *     (password / token / totpSecret / clientSecret) for `reviewer`
 *     only. `owner`, `admin`, and `tester` see plaintext — testers
 *     are the canonical contributor on test artifacts and need to
 *     author + verify credentials end-to-end.
 *   - Credential writes (`PUT /:vid/credentials`) are open to
 *     owner / admin / tester. Reviewer cannot write (read-only on
 *     test artifacts, locked decision §1).
 */
import { Router } from 'express'
import { randomUUID } from 'crypto'
import { hasWorkspacePermission } from '@ottotester/permissions'
import { describeSavedLogin, duplicateRoleMessage, loginUseWording } from '@ottotester/shared-types'
import { TestData, normalizeCredential, toStoredCredential, type ICredential, type ICredentialStep } from '@server/db/models/TestData.js'
import { loginKeyFor, normalizeRole } from '@server/db/normalizeRole.js'
import { assignLoginKeys, getCredentials } from '@server/domain/credentials/credentialsRepository.js'
import { testCaseRepo } from '@server/domain/testCases/index.js'
import { encryptSecret, ENCRYPTED_BEARER_FIELDS } from '@server/infrastructure/crypto/secretField.js'
import { requireWorkspacePermission } from '@server/infrastructure/auth/middleware.js'
import {
  auditedAction,
  auditRepo,
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
} from '@server/infrastructure/audit/index.js'
import * as variantRepo from '@server/domain/variants/variantRepository.js'
import * as fixtureRepo from '@server/domain/systemFixtures/fixtureRepository.js'
import { findReferenceProblem } from '@server/application/access/workspaceReferences.js'
import {
  findFixtureRequirementViolations,
  resolveEffectiveFixtureId,
  type FixtureRequirementViolation,
} from '@server/application/fixtures/runtime.js'
import { getFixturePlans } from '@server/application/fixtures/service.js'
import { importTestData } from '@server/application/testCopy/importTestData.js'
import { isUsableRecording } from '@server/application/fixtures/signInRoutePlan.js'
import {
  detectSignInMethod,
  loadSignInDetectionCatalog,
  type DetectedSignInMethod,
} from '@server/application/fixtures/librarySelector.js'

/** Plain-language name for each credential field a sign-in helper can
 * require. Mirrors the credential editor's `FIELD_LABEL` so a save
 * rejected here reads the same as the form's own message — no env-var
 * shapes, no field-enum tokens the operator has never seen. */
const CREDENTIAL_FIELD_LABEL: Record<string, string> = {
  USERNAME: 'username',
  PASSWORD: 'password',
  TOKEN: 'API token',
  TOTP_SECRET: 'authenticator code',
  LOGIN_URL: 'sign-in address',
}

/** Join labels into customer-facing prose: ['a','b','c'] → 'a, b, and c'. */
function joinForProse(items: string[]): string {
  if (items.length <= 1) return items[0] ?? ''
  if (items.length === 2) return `${items[0]} and ${items[1]}`
  return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`
}

/** Turn a fixture requirement violation into the operator-facing message
 * the save returns. Names the missing login details and the sign-in helper
 * in plain language — never a field enum or an `AUTH_*` key. */
function describeFixtureRequirementViolation(v: FixtureRequirementViolation): string {
  const labels = joinForProse(v.missing.map((f) => CREDENTIAL_FIELD_LABEL[f] ?? f))
  const forRole = v.role?.trim() ? ` for "${v.role.trim()}"` : ''
  const it = v.missing.length === 1 ? 'it' : 'them'
  return `Add the ${labels}${forRole} before saving — ${v.fixtureName} can't sign in without ${it}.`
}

/** Wire-shape for credential reads. Bearer fields widen to
 * `string | null | undefined` because the route layer can redact
 * them to `null` for tester/reviewer roles — `null` means
 * "credential exists, you don't have permission to see it",
 * `undefined` means "field was never set." Internal callers
 * (the substituter in `domain/testScripts/`) read via the
 * `domain/credentials/` repository and use the strict `ICredential`
 * type unchanged. */
type CredentialReadStep = Omit<
  ICredentialStep,
  'password' | 'token' | 'totpSecret' | 'clientSecret'
> & {
  password?: string | null
  token?: string | null
  totpSecret?: string | null
  clientSecret?: string | null
}
type CredentialReadDTO = Omit<ICredential, 'steps'> & { steps: CredentialReadStep[] }

const router = Router({ mergeParams: true })

/** Replace bearer field values with `null` (when present) so the
 * response shape stays the same but the secret content is gone.
 * Returns the wire-DTO type — bearer fields widen to nullable.
 * Idempotent: an already-redacted DTO walked through this returns
 * the same shape. */
function redactBearers(creds: ICredential[]): CredentialReadDTO[] {
  return creds.map(c => ({
    ...c,
    steps: c.steps.map(step => {
      const redacted: CredentialReadStep = { ...step }
      // Preserve "field exists vs field absent" — `null` means the
      // credential has a value the caller can't see; leaving the
      // field as undefined means it was never set on this step.
      if (step.password) redacted.password = null
      if (step.token) redacted.token = null
      if (step.totpSecret) redacted.totpSecret = null
      if (step.clientSecret) redacted.clientSecret = null
      return redacted
    }),
  }))
}

/** Server-side guarantees on credential payloads: every credential has a
 * stable id, every credential has at least one step, and roles (when set)
 * are unique within the variant. Strips legacy top-level fields — writes
 * are always in the canonical steps[] shape. Bearer fields
 * (`password`, `token`, `totpSecret`, `clientSecret`) are encrypted
 * before persistence; idempotent passthrough for already-encrypted
 * values. See infrastructure/crypto/secretField.ts. */
function normalizeCredentialsPayload(input: unknown): ICredential[] | { error: string } {
  if (!Array.isArray(input)) return { error: 'credentials must be an array' }

  const out: ICredential[] = []
  for (const raw of input) {
    const normalized = normalizeCredential({
      ...raw,
      id: raw?.id || randomUUID(),
    })
    if (!normalized.steps || normalized.steps.length === 0) {
      return { error: `credential "${normalized.roles[0] || normalized.id}" must have at least one step` }
    }
    // Encrypt bearer fields before persisting. normalizeCredential
    // returned plaintext (it decrypted on the way in); we re-encrypt
    // before write so Mongo never sees plaintext.
    normalized.steps = normalized.steps.map(step => {
      const encrypted: Record<string, unknown> = {}
      for (const f of ENCRYPTED_BEARER_FIELDS) {
        if (step[f]) encrypted[f] = encryptSecret(step[f])
      }
      return { ...step, ...encrypted }
    })
    out.push(normalized)
  }

  // Dedup on the shared `normalizeRole` key so `Applicant` and
  // `applicant` can't both be saved for one variant (matching how the
  // fixture-plan and runtime lookups fold the join key). The operator's
  // display casing is preserved in the stored value; only the check folds.
  // Every role a login lists is checked: a role name on two logins would
  // let one test match either. The screen refuses the same save first.
  const ownerOfRole = new Map<string, ICredential>()
  for (const c of out) {
    for (const role of c.roles) {
      const key = normalizeRole(role)
      if (!key) continue
      const owner = ownerOfRole.get(key)
      if (owner && owner !== c) {
        const message = duplicateRoleMessage(role, describeSavedLogin(owner))
        return { error: `${message.title}. ${message.detail}` }
      }
      ownerOfRole.set(key, c)
    }
  }

  return out
}

// Get full test data doc for a variant (UI loads everything at once)
/** Both facts the requirement checks need about the sign-in helpers already
 * installed on a variant, from one fixture-plan read:
 *   - which curated helper is installed per role, and
 *   - which roles have a usable recorded sign-in path. A role with a
 *     usable recording no longer needs the operator to supply a sign-in
 *     address, since the recording reaches the form on its own.
 * Both maps key on `normalizeRole`. */
interface InstalledSignInFacts {
  libraryIdByRole: Map<string, string>
  rolesWithUsableRecording: Set<string>
}

/**
 * The curated sign-in fixture already INSTALLED for each role on a variant,
 * keyed by `normalizeRole`.
 *
 * The login-wall observer materializes a curated helper per role and stamps
 * `sourceLibraryId` on it. Once that exists, the recipe that will run is
 * known even when the credential is left on `auto` — so its `requiredFields`
 * are what the operator must actually supply. Sign-in fixtures only: state
 * fixtures carry a role but aren't sign-in recipes.
 *
 * Best-effort — a failure yields an empty map, leaving the previous
 * explicit-binding-only behavior rather than blocking a read or a save.
 */
async function loadInstalledSignInFacts(variantId: string): Promise<InstalledSignInFacts> {
  const libraryIdByRole = new Map<string, string>()
  const rolesWithUsableRecording = new Set<string>()
  try {
    for (const plan of await getFixturePlans(variantId)) {
      if (plan.stateId || !plan.role || !plan.sourceLibraryId) continue
      const key = normalizeRole(plan.role)
      // A whitespace-only role passes the `!plan.role` guard but normalizes to
      // '' — skip it so it can't create an empty-key entry that a credential
      // with an equally-empty role would then match by accident.
      if (!key) continue
      libraryIdByRole.set(key, plan.sourceLibraryId)
      // `isUsableRecording` is the single definition of "usable recording"
      // across the system (and correctly treats a missing recording as not
      // usable, which a bare skip-reason check would not).
      if (isUsableRecording(plan.signInNavigation, plan.sourceLibraryId)) {
        rolesWithUsableRecording.add(key)
      }
    }
  } catch (err) {
    console.warn(
      `[testData] installed sign-in fixture lookup failed for variant ${variantId}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    )
  }
  return { libraryIdByRole, rolesWithUsableRecording }
}

/** The refusal for a save that would delete a login tests still use. */
function describeLoginStillUsed(n: { tests: number; signInSteps: number }, name: string): string {
  const use = loginUseWording(n)!
  return `${use.who} still ${use.verb} in with "${name}", so nothing was saved. Reload the page and delete it again to confirm.`
}

router.get('/:variantId', async (req, res) => {
  try {
    // The variant must be this workspace's: the reads below take its scan,
    // its sign-in helpers and its tests by id alone.
    const problem = await findReferenceProblem(req.workspaceId!, { variantId: req.params.variantId })
    if (problem) return res.status(problem.status).json({ error: problem.error })
    const doc = await TestData.findOne({ _id: req.params.variantId, workspaceId: req.workspaceId }).lean()
    if (!doc) {
      res.json({ _id: req.params.variantId, credentials: [], sharedSets: [], testCases: {} })
      return
    }
    // Normalize credentials on read so legacy docs (top-level method/
    // username/password) get wrapped into steps[] before reaching the UI
    // or any tool that reads credentials.
    const normalized = Array.isArray(doc.credentials) ? doc.credentials.map(normalizeCredential) : []
    // Redact decrypted bearer fields for roles without
    // credentials.readPlaintext. Reviewer gets `null` placeholders;
    // the structure is preserved so the UI can still show
    // "credential exists, you can't see the value" without a
    // different shape.
    const readsPlaintext = hasWorkspacePermission(req.workspaceRole, 'credentials.readPlaintext')
    const credentialsBase: ICredential[] | CredentialReadDTO[] = readsPlaintext
      ? normalized
      : redactBearers(normalized)

    // Compute the read-only "how they sign in" preview for each
    // credential, reusing the SAME signal ordering + matcher the
    // deterministic run-start resolver uses (so the card never disagrees
    // with what a run actually does at run-start). Best-effort: any
    // failure leaves the field null and the card falls back to its other
    // signals. The catalog + name map is fetched once for the whole list,
    // never per credential. Carries no secret — only the matched helper's
    // public name + confidence — so it's computed for every role, even on
    // a redacted (reviewer) read.
    let detectedByIndex: Array<DetectedSignInMethod | null> = normalized.map(() => null)
    try {
      const variant = await variantRepo.findById(req.params.variantId)
      if (variant) {
        const { catalog, nameById } = await loadSignInDetectionCatalog()
        const authCandidates = variant.scan?.authCandidates
        const baseUrl = variant.baseUrl ?? ''
        detectedByIndex = normalized.map((c) =>
          detectSignInMethod(c, authCandidates, baseUrl, catalog, nameById),
        )
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.warn(`[testData] sign-in detection failed for variant ${req.params.variantId}: ${msg}`)
    }
    // The fixture that will ACTUALLY run for each
    // credential, so the editor can mark its required login details
    // required. Covers the `auto` credential whose curated helper is
    // already installed, which previously read as "optional" and then
    // failed the run on a missing sign-in address.
    const installedFacts = await loadInstalledSignInFacts(req.params.variantId as string)
    // How many tests and sign-in steps use each login, so the screen can
    // warn before one is deleted.
    const use = await testCaseRepo.countLoginUse(req.params.variantId as string, normalized)
    const credentials = credentialsBase.map((c, i) => ({
      ...c,
      usedBy: use.get(normalized[i]!.id) ?? { tests: 0, signInSteps: 0 },
      detectedSignInMethod: detectedByIndex[i] ?? null,
      effectiveFixtureId:
        resolveEffectiveFixtureId(c.loginFixtureBinding, loginKeyFor(c), installedFacts.libraryIdByRole) ?? null,
      // True when this role has a recorded sign-in path OttoTester can
      // replay. The editor treats it as a way to sign in, so it no longer
      // nags for a sign-in address the recording already covers.
      hasUsableSignInRecording: installedFacts.rolesWithUsableRecording.has(normalizeRole(loginKeyFor(c))),
    }))
    // Audit ONLY when plaintext bearer values
    // were actually returned. Redacted reads are routine viewing
    // and would balloon the audit log; the credential.read event
    // tracks "who had eyes on the secrets". Also filter out
    // credentials that have NO bearer fields populated (username/
    // metadata-only credentials) so the audit row matches its
    // semantic name — recording credential.read for a username-only
    // credential would be a false-positive secret-read event.
    // Fire-and-forget so the GET latency isn't gated on the audit
    // write. NEVER includes the plaintext
    // value itself; just id + role per credential.
    const credentialsWithSecrets = readsPlaintext
      ? normalized.filter((c) =>
          c.steps?.some((s) =>
            ENCRYPTED_BEARER_FIELDS.some((f) => Boolean(s[f])),
          ),
        )
      : []
    if (credentialsWithSecrets.length > 0 && req.user?.id) {
      void auditRepo
        .record({
          action: AUDIT_ACTIONS.credential.read,
          actorUserId: req.user.id,
          actorOrgId: req.org?._id,
          targetType: AUDIT_TARGET_TYPES.variant_test_data,
          targetId: req.params.variantId as string,
          meta: {
            via: req.originalUrl,
            credentials: credentialsWithSecrets.map((c) => ({
              id: c.id,
              roles: c.roles,
            })),
          },
          result: 'success',
        })
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err)
          console.warn(`[audit] failed to record credential.read: ${msg}`)
        })
    }
    // A record saved while variants had settings may still hold them
    // until the startup cleanup clears them. They are never sent: the
    // stored record is read whole, so leaving them off the schema isn't
    // enough.
    const { settings: _leftoverSettings, ...kept } = doc as typeof doc & { settings?: unknown }
    res.json({ ...kept, credentials })
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch test data' })
  }
})

// Update credentials — owner / admin / tester. Reviewer is blocked
// (only role redacted on read; only role blocked from writes).
router.put('/:variantId/credentials', requireWorkspacePermission('credentials.write'), async (req, res) => {
  try {
    // The record is keyed by the variant's id, so a variant from another
    // workspace would read that workspace's logins and could claim its
    // record. Answered as a missing variant.
    const problem = await findReferenceProblem(req.workspaceId!, { variantId: req.params.variantId })
    if (problem) return res.status(problem.status).json({ error: problem.error })
    // The list of logins alone, or `{ credentials, confirmedDeletes }` once
    // the person has confirmed deleting a login that tests still use.
    const body = Array.isArray(req.body) ? { credentials: req.body } : (req.body ?? {})
    const normalized = normalizeCredentialsPayload(body.credentials)
    if ('error' in normalized) return res.status(400).json({ error: normalized.error })
    // Each login keeps its fixed key across saves, so a renamed role cuts
    // nothing loose; a new login gets its key from its first role.
    const previous = await getCredentials(req.params.variantId as string)
    const keyed = assignLoginKeys(previous, normalized)
    if ('error' in keyed) return res.status(400).json({ error: keyed.error })
    const result = keyed.credentials

    // A login that tests still sign in with is removed only when the save
    // says the person was warned and confirmed it, so a save from a page
    // loaded earlier, or from another tool, can't cut tests loose unseen.
    const confirmed = new Set(Array.isArray(body.confirmedDeletes) ? body.confirmedDeletes : [])
    const kept = new Set(result.map(c => c.id))
    const removed = previous.filter(c => !kept.has(c.id) && !confirmed.has(c.id))
    if (removed.length > 0) {
      const use = await testCaseRepo.countLoginUse(req.params.variantId as string, previous)
      for (const login of removed) {
        const n = use.get(login.id)
        if (n && n.tests + n.signInSteps > 0) {
          return res.status(409).json({ error: describeLoginStillUsed(n, (login.roles[0] || loginKeyFor(login)).trim()), code: 'login-in-use' })
        }
      }
    }

    // Enforce each library-bound credential's fixture requirements before
    // persisting, so an API caller can't save a credential missing a field
    // its curated sign-in helper needs (the form blocks the same thing
    // client-side; this is the server backstop). Same source as the form —
    // the fixture's own `requiredFields` from the catalog — and the same
    // field → step mapping, so the two never disagree. Only fetch the
    // catalog when a library binding is actually present. Reads the fixture's
    // CURRENT `requiredFields` on purpose (see `findFixtureRequirementViolations`
    // on the `libraryVersion` nuance).
    //
    // This also covers a credential left on `auto` whose
    // curated helper is ALREADY installed for its role. That helper is what
    // runs, so its requirements are real — checking only explicit `library`
    // bindings let a role save with no sign-in address and then fail the run
    // on `assertCredentialEnv`.
    const installedFacts = await loadInstalledSignInFacts(req.params.variantId as string)
    const needsCheck = result.some(
      (c) => !!resolveEffectiveFixtureId(c.loginFixtureBinding, loginKeyFor(c), installedFacts.libraryIdByRole),
    )
    if (needsCheck) {
      const catalog = await fixtureRepo.listCatalog()
      const fixturesById = new Map(
        // The hints decide whether the sign-in address is
        // something the operator must supply or something we can discover.
        catalog.map((f) => [f._id, {
          name: f.name,
          requiredFields: f.requiredFields,
          authEntryPathHints: f.authEntryPathHints,
        }]),
      )
      // A role with a usable recorded sign-in path does not need the
      // operator to supply a sign-in address, so drop it from the required set
      // for those roles just as a discovery-capable fixture already does.
      const violations = findFixtureRequirementViolations(
        result,
        fixturesById,
        installedFacts.libraryIdByRole,
        installedFacts.rolesWithUsableRecording,
      )
      if (violations.length > 0) {
        return res.status(400).json({ error: describeFixtureRequirementViolation(violations[0]) })
      }
    }

    await auditedAction(
      {
        action: AUDIT_ACTIONS.credential.written,
        actorUserId: req.user!.id,
        actorOrgId: req.org?._id,
        targetType: AUDIT_TARGET_TYPES.variant_test_data,
        targetId: req.params.variantId as string,
        meta: {
          via: req.originalUrl,
          // Identify which credentials were written — never the
          // plaintext value (the post-normalize payload is
          // encrypted, but even the encrypted bytes shouldn't be
          // in the audit log).
          credentials: result.map((c) => ({ id: c.id, roles: c.roles })),
        },
      },
      () =>
        TestData.updateOne(
          { _id: req.params.variantId, workspaceId: req.workspaceId },
          { $set: { credentials: result.map(toStoredCredential) }, $setOnInsert: { workspaceId: req.workspaceId } },
          { upsert: true },
        ),
    )
    // Tests whose role matched no login are linked as soon as a login with
    // that name is saved, and a deleted login's tests move to a login added
    // again with its role. This save is the only way a login is added.
    await testCaseRepo.linkUnlinkedToLogins(req.params.variantId as string, result)
    res.json({ success: true, credentials: result })
  } catch (error) {
    res.status(500).json({ error: 'Failed to update credentials' })
  }
})

// Import Test Data from another variant of the same app: its own sets, with
// their files, and its credentials for the roles this variant lacks.
//
// Behind `testData.write`. Credentials are copied only for a member who may
// also save them (`credentials.write`); anyone else gets the sets alone,
// and the answer says credentials were skipped. Importing from a production
// variant spreads its passwords to a variant more people use, so the
// request must carry that variant's name, typed by the person.
//
// An import that stops partway keeps what finished and answers 500 with
// `code: 'stopped'` and what was copied, so the screen can say so; the
// person imports again for the rest.
router.post(
  '/:variantId/copy-from/:sourceVariantId',
  requireWorkspacePermission('testData.write'),
  async (req, res) => {
    try {
      const workspaceId = String(req.workspaceId)
      const targetId = String(req.params.variantId)
      const sourceId = String(req.params.sourceVariantId)
      if (targetId === sourceId) {
        return res.status(400).json({ error: 'Pick a different variant to import from. This is the one you are importing into.' })
      }
      const orgId = req.org?._id
      if (!orgId) return res.status(401).json({ error: 'Authentication required' })
      const [source, target] = await Promise.all([
        variantRepo.findOneByIdInWorkspace(sourceId, workspaceId),
        variantRepo.findOneByIdInWorkspace(targetId, workspaceId),
      ])
      // Both variants must be in this workspace and in one app. A variant of
      // another app is answered as missing, like one of another workspace.
      if (!source || !target || !source.applicationId || source.applicationId !== target.applicationId) {
        return res.status(404).json({ error: 'Variant not found' })
      }
      const confirmName = (req.body as { confirmName?: unknown } | undefined)?.confirmName
      if (source.status === 'production' && confirmName !== source.name) {
        return res.status(400).json({
          code: 'confirmName',
          error: `Type ${source.name} to import its Test Data. Its passwords will be copied to ${target.name}.`,
        })
      }

      const result = await importTestData({
        workspaceId,
        orgId: String(orgId),
        source: { _id: String(source._id), name: source.name, applicationId: source.applicationId, baseUrl: source.baseUrl },
        target: { _id: String(target._id), name: target.name, applicationId: target.applicationId, baseUrl: target.baseUrl },
        actorUserId: req.user!.id,
        copyCredentials: hasWorkspacePermission(req.workspaceRole, 'credentials.write'),
      })
      if (result.stoppedAt) {
        return res.status(500).json({ code: 'stopped', error: 'The import stopped partway. Import again to copy the rest.', result })
      }
      res.json(result)
    } catch (error) {
      console.error('Failed to import Test Data:', error)
      res.status(500).json({ error: 'Could not import the Test Data' })
    }
  },
)

export default router
