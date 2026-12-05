/**
 * Credentials repository — owns the per-variant AUT sign-in
 * identities on the `TestData` Mongoose document.
 *
 * Originally the three-tier test-data repository (credentials + shared
 * sets + per-test-case rows). The shared-set + embedded-row tiers and
 * the file-cell helpers have since been retired — a test's data
 * now lives in the unified `TestDataSet` collection, and the file-cell
 * upload stack moved to `domain/testDataSets`. What remains here is the
 * credential surface: read the variant's sign-in steps, find a
 * credential by role, and record an auto-discovered login URL.
 *
 * Callers: the planner + generator (credential manifest for the run),
 * the sign-in MCP tools (`findCredentialByRole`,
 * `persistDiscoveredCredentialLoginUrl`), and the fixtures sign-in
 * detection path. Routes read/write credentials through `routes/testData`.
 */

import {
  TestData,
  normalizeCredential,
  toStoredCredential,
  type ICredential,
  type ICredentialStep,
  type ILoginFixtureBinding,
} from '@server/db/models/TestData.js'
import { findCredentialForRole, loginFileStem, loginKeyFor, loginSettingStem as settingStem, normalizeRole } from '@server/db/normalizeRole.js'
import * as variantRepo from '@server/domain/variants/variantRepository.js'
import { rebaseAppAddress } from '@server/domain/testCases/appAddress.js'
import { encryptSecret, ENCRYPTED_BEARER_FIELDS } from '@server/infrastructure/crypto/secretField.js'
import { isDuplicateKeyError } from '@server/domain/outbox/index.js'
import { randomUUID } from 'crypto'

export type {
  ICredential,
  ILoginFixtureBinding,
}

/**
 * One input row the generator's exploration consumed.
 *
 * Snapshot — a frozen copy of the row's column values as they were AT
 * GENERATION TIME. Captured separately from the live row because the
 * row is editable in the Test Data UI; persisting the literal values
 * the agent observed is what lets the auditor cross-check whether an
 * assertion's hardcoded literal verbatim-matches an input the agent
 * itself entered.
 *
 * `setId` names the per-test-case row's owning surface: today the
 * value `'__row__'` is used when the row is the per-test-case row
 * (the only `inputRows` source). The expected-values capture uses
 * actual shared-set ids on `expectedValuesSets`; the asymmetry is
 * deliberate — the per-test-case row has no set id of its own.
 */
export interface InputRowSnapshot {
  setId: string
  rowId: string
  valuesSnapshot: Record<string, string>
  claimedAt: Date
}

/** The variant's saved logins as stored, secrets still encrypted. */
async function storedCredentials(variantId: string): Promise<unknown[]> {
  const doc = await TestData.findById(variantId).lean()
  if (!doc) return []
  // The record is keyed by the variant's id, and before the logins route
  // checked its variant, a record could be saved in one workspace under
  // another workspace's variant id. A variant's runs would then sign in
  // with someone else's logins. So the record counts only when it is in
  // the variant's own workspace. Every read of a variant's logins comes
  // through here, so this is the one check.
  const variant = await variantRepo.findWorkspaceIdById(variantId)
  if (!variant || variant.workspaceId !== doc.workspaceId) return []
  return doc.credentials || []
}

/** Fetch the variant's credentials in canonical steps[] shape. Used by
 * the planner (which has no testCase-level data to resolve). Throws when a
 * login's secrets can't be decrypted. */
export async function getCredentials(variantId: string): Promise<ICredential[]> {
  return (await storedCredentials(variantId)).map(normalizeCredential)
}

/**
 * The variant's logins, each decrypted on its own, and the names of those
 * that can't be: a login saved under another `MASTER_KEY`, such as one
 * copied from another install, fails to decrypt. For an export, which
 * carries every login's secrets and refuses rather than leave one out, and
 * so must say which login to save again. The name is the login's label,
 * else its first role.
 */
export async function getCredentialsEachRead(
  variantId: string,
): Promise<{ credentials: ICredential[]; unreadable: string[] }> {
  const credentials: ICredential[] = []
  const unreadable: string[] = []
  for (const raw of await storedCredentials(variantId)) {
    try {
      credentials.push(normalizeCredential(raw))
    } catch {
      const r = raw as { id?: unknown; label?: unknown; roles?: unknown; role?: unknown }
      const role = Array.isArray(r.roles) && typeof r.roles[0] === 'string' ? r.roles[0] : r.role
      unreadable.push(String(r.label || role || r.id || 'a login'))
    }
  }
  return { credentials, unreadable }
}

/** The secret values some saved sign-ins hold: every password, token,
 * one-time-code secret and client secret, longest first. These are the
 * fields stored encrypted (`normalizeStep`'s bearer fields). User names stay
 * out: they are not secret, and a common one ("Admin") would also mask the
 * app's own words. The one list of those fields, for every caller: one that
 * must have all of a variant's logins (`getCredentialSecretValues`) and one
 * that takes the logins it can read (`getCredentialsEachRead`). */
export function credentialSecretValues(credentials: readonly ICredential[]): string[] {
  const values = new Set<string>()
  for (const credential of credentials) {
    for (const step of credential.steps ?? []) {
      for (const value of [step.password, step.token, step.totpSecret, step.clientSecret]) {
        if (typeof value === 'string' && value.length > 0) values.add(value)
      }
    }
  }
  return [...values].sort((a, b) => b.length - a.length)
}

/** The secret values a variant's saved sign-ins hold, decrypted, longest
 * first. For masking text that leaves OttoTester, such as a script sent to
 * a coding agent, so it throws when any login can't be decrypted rather
 * than mask with some of them. */
export async function getCredentialSecretValues(variantId: string): Promise<string[]> {
  return credentialSecretValues(await getCredentials(variantId))
}

/** `text` with each of `secrets` replaced by `[redacted]`. `secrets` come
 * longest first (`getCredentialSecretValues`), so a value that contains a
 * shorter one is masked whole. For code shown on a screen that asks for it
 * masked: the script view, and the lines a repair changed. */
export function maskSecretValues(text: string, secrets: readonly string[]): string {
  let out = text
  for (const value of secrets) out = out.split(value).join('[redacted]')
  return out
}

/** Lookup the canonical credential for a role on a variant. Returns
 * `null` when the variant has no test data, no credential with the
 * given role, or when the role is empty. Matches case-insensitively via
 * the shared `normalizeRole` key: the planner regenerates the
 * role string rather than copying it, so a saved `Applicant` must still
 * be found when a reference arrives as `applicant` / `APPLICANT` /
 * ` Applicant `. Callers don't pre-normalize. Used by the
 * `match_library_fixture` MCP tool — binding reads from
 * the per-credential surface rather than the deleted variant-level
 * resolver. */
export async function findCredentialByRole(
  variantId: string,
  role: string,
): Promise<ICredential | null> {
  if (!normalizeRole(role)) return null
  return findCredentialForRole(await getCredentials(variantId), role) ?? null
}

/**
 * The fixed keys a variant's logins already hold, by the names built from
 * them: the `AUTH_<KEY>_*` settings and the saved sign-in file. A new key
 * must differ from every held key in both. `claim` returns `base`, or
 * `base 2`, `base 3` and so on until it is free, and holds the result.
 * Shared by a save (`assignLoginKeys`) and an import of logins
 * (`copyCredentialsToVariant`), so a new login gets its key by one rule.
 */
function heldLoginKeys(held: readonly string[]): { taken: (key: string) => boolean; claim: (base: string) => string } {
  const stem = (key: string) => settingStem(key.trim())
  const stems = new Set(held.map(k => stem(k)))
  const files = new Set(held.map(loginFileStem))
  const taken = (key: string) => stems.has(stem(key)) || files.has(loginFileStem(key))
  return {
    taken,
    claim(base: string): string {
      let candidate = base
      for (let n = 2; taken(candidate); n++) candidate = `${base} ${n}`
      stems.add(stem(candidate))
      files.add(loginFileStem(candidate))
      return candidate
    },
  }
}

/**
 * Give each login in a save its fixed key. Returns the logins to store, or
 * an error to show the person.
 *
 * A login that was saved before keeps its key, whatever role name it now
 * has, and one saved before keys existed takes its previous role name. A
 * new login, or one getting its first role, takes that role as its key,
 * with a number added if another login on the variant already has a key
 * with the same setting names. Keys sent by the caller are ignored: only
 * this function decides them, so a save can never move one.
 *
 * A role name equal to another login's key is refused, because tests that
 * hold that key would then match two logins.
 */
export function assignLoginKeys(
  previous: readonly ICredential[],
  next: readonly ICredential[],
): { credentials: ICredential[] } | { error: string } {
  // Each login's id is what its tests are linked by, so two logins in one
  // save can never share one.
  if (new Set(next.map(c => c.id)).size !== next.length) {
    return { error: 'Two saved logins have the same id. Reload the page and try again.' }
  }
  const before = new Map(previous.map(c => [c.id, c]))
  const keyed: ICredential[] = next.map(c => {
    const prior = before.get(c.id)
    const key = (prior && loginKeyFor(prior)) || c.roles[0]?.trim() || undefined
    return { ...c, key }
  })

  // A key carried over from before wins a clash; a new one gets a number
  // until neither its setting names nor its helper file name is taken.
  const carried = new Set(keyed.filter(c => before.get(c.id) && loginKeyFor(before.get(c.id)!)).map(c => c.id))
  const keys = heldLoginKeys(keyed.filter(c => carried.has(c.id) && c.key).map(c => c.key!))
  for (const c of keyed) {
    if (!c.key || carried.has(c.id)) continue
    c.key = keys.claim(c.key)
  }

  // Every role a login lists is checked, since each one matches it.
  for (const c of keyed) {
    for (const role of c.roles) {
      const name = normalizeRole(role)
      if (!name) continue
      const holder = keyed.find(other => other.id !== c.id && normalizeRole(other.key) === name)
      if (holder) {
        return {
          error:
            `Tests for another saved login still sign in as "${role.trim()}" ` +
            `(that login is now named "${(holder.roles.join(', ') || holder.key || '').trim()}"). Pick a different role name.`,
        }
      }
    }
  }
  return { credentials: keyed }
}

/**
 * What a test or sign-in step created for `role` should store: the matching
 * login's fixed key, as its role, and the login's id. Null when no login
 * matches, so the caller keeps the role it was given and the row stays
 * unlinked, as before. Storing the key rather than the name a planner or a
 * person typed is what keeps every name built from the row's role fixed
 * when the login is later renamed.
 */
export async function resolveLoginForRole(
  variantId: string,
  role: string | null | undefined,
): Promise<{ role: string; loginId: string } | null> {
  if (!role) return null
  const login = await findCredentialByRole(variantId, role)
  if (!login) return null
  const key = loginKeyFor(login)
  return key ? { role: key, loginId: login.id } : null
}

/**
 * Write back a discovered sign-in entry URL onto a credential's first
 * step. Used by the `sign_in_resolver` success path so the next
 * run (and a replay's sign-in step) finds the URL already
 * populated — turning first-run discovery into durable run-start
 * resolution.
 *
 * Precedence:
 *   - When the credential's first step already has `loginUrl` set AND
 *     `loginUrlSource !== 'discovered'`, the operator typed it — we
 *     return `'skipped-operator'` and write nothing. Absence of
 *     `loginUrlSource` is treated as operator-typed for safety (never
 *     overwrite a value we can't prove came from discovery).
 *   - Otherwise the step is updated atomically via Mongo's positional
 *     operator targeting the matching role's first step. Idempotent:
 *     re-discovering the same URL is a no-op write.
 *
 * Returns:
 *   - `'written'` — the value was persisted.
 *   - `'suggested'` — a value we may not overwrite is in place and DIFFERS
 *     from what we found; the discovery is recorded as a suggestion instead
 *     so the operator can be shown a working address rather than
 *     being left with a broken one and no signal.
 *   - `'skipped-operator'` — a value we may not overwrite is in place and
 *     already matches what we found; nothing to say.
 *   - `'skipped-no-credential'` — no credential for this role / variant.
 */
export async function persistDiscoveredCredentialLoginUrl(
  variantId: string,
  role: string,
  loginUrl: string,
): Promise<'written' | 'suggested' | 'skipped-operator' | 'skipped-no-credential'> {
  const cred = await findCredentialByRole(variantId, role)
  if (!cred) return 'skipped-no-credential'
  const step = cred.steps?.[0]
  if (!step) return 'skipped-no-credential'

  // Atomic precedence check + write. The query document refuses the update
  // if `steps[0].loginUrl` is owned by someone else (set AND not marked
  // `'discovered'`), so any concurrent write that claims the slot between
  // our read and our write is honored. Without a guard in the query the
  // read-then-write pair would race; without matching by `cred.id` the
  // arrayFilters could silently no-op when the raw `role` argument differs
  // in case/whitespace from the stored value.
  //
  // The guard is two parts, and both are load-bearing: an `$elemMatch` that
  // the credential still exists, and an `$expr` that the slot is ours to
  // write. It was once a single `$elemMatch` with dotted `steps.0.*` paths,
  // until a real-Mongoose test showed that form matched unconditionally.
  const result = await TestData.updateOne(
    {
      _id: variantId,
      // The credential must still EXIST. `$expr` alone would match a document
      // whose credential had been deleted or re-identified since our read:
      // the `$first` of an empty filter is null, `$ifNull` turns that into '',
      // and the "slot is empty, go ahead" branch would pass. The write would
      // then no-op (arrayFilters matching nothing) while `matchedCount` still
      // reported 1 — i.e. we would claim to have written and have not.
      credentials: { $elemMatch: { id: cred.id } },
      // Expressed with `$expr` rather than `$elemMatch` + dotted paths.
      // The previous form used `{ 'steps.0.loginUrl': { $in: [null, ''] } }`,
      // and inside `$elemMatch` that clause matched even when `loginUrl` held
      // a real string — so the guard passed unconditionally and the "never
      // overwrite a value we did not write" rule was never actually enforced.
      // Only a mocked test covered this, which asserted a stubbed return
      // value and could not see the query was wrong.
      $expr: {
        $let: {
          vars: {
            step: {
              $first: {
                $map: {
                  input: { $filter: { input: '$credentials', as: 'c', cond: { $eq: ['$$c.id', cred.id] } } },
                  as: 'c',
                  in: { $first: '$$c.steps' },
                },
              },
            },
          },
          in: {
            $or: [
              { $in: [{ $ifNull: ['$$step.loginUrl', ''] }, ['', null]] },
              { $eq: ['$$step.loginUrlSource', 'discovered'] },
            ],
          },
        },
      },
    },
    {
      $set: {
        'credentials.$[cred].steps.0.loginUrl': loginUrl,
        'credentials.$[cred].steps.0.loginUrlSource': 'discovered',
      },
    },
    {
      arrayFilters: [{ 'cred.id': cred.id }],
    },
  )
  // `matchedCount > 0` covers both fresh writes and idempotent re-writes
  // of the same URL (`modifiedCount === 0` when the value was already
  // identical). `matchedCount === 0` means the $elemMatch refused the
  // write — the slot became operator-owned since our read.
  if (result.matchedCount > 0) return 'written'

  // Refused. The saved value stays authoritative — but throwing away what we
  // found is how an operator ends up with a broken address and no hint that a
  // working one exists. Record it as a suggestion the credential
  // screen can offer. Only when it actually disagrees: re-discovering the
  // same URL the operator already typed is not news.
  if (step.loginUrl !== loginUrl) {
    await TestData.updateOne(
      { _id: variantId, credentials: { $elemMatch: { id: cred.id } } },
      {
        $set: {
          'credentials.$[cred].steps.0.suggestedLoginUrl': loginUrl,
          'credentials.$[cred].steps.0.suggestedLoginUrlAt': new Date(),
        },
      },
      { arrayFilters: [{ 'cred.id': cred.id }] },
    )
    return 'suggested'
  }
  return 'skipped-operator'
}

/** What an import did with one of the source variant's logins. */
export interface CredentialCopy {
  id: string
  /** `added`: a new login on the target. `rolesAdded`: the target had this
   * login from an earlier import, and it gained roles. `alreadyThere`: the
   * target already matches every role, so nothing changed. */
  kind: 'added' | 'rolesAdded' | 'alreadyThere'
  /** The roles copied to the target. */
  copiedRoles: string[]
  /** The login's roles the target already had, left alone. */
  keptRoles: string[]
}

export interface CopyCredentialsInput {
  workspaceId: string
  sourceVariantId: string
  targetVariantId: string
  /** The two variants' saved addresses, for moving sign-in pages. */
  sourceAddress?: string
  targetAddress?: string
}

/** A variant's logins as stored, secrets still encrypted, for a copy of
 * them to another variant (`planLoginCopy`). */
export async function storedLoginsOf(workspaceId: string, variantId: string): Promise<unknown[]> {
  const doc = await TestData.findOne({ _id: variantId, workspaceId }).lean()
  return Array.isArray(doc?.credentials) ? doc!.credentials : []
}

export interface LoginCopyInput {
  workspaceId: string
  targetVariantId: string
  /** The logins to copy, as stored: a variant's (`storedLoginsOf`), or
   * ones read from an export. A secret still in plain text is encrypted
   * as it is copied. */
  sourceLogins: readonly unknown[]
  /** The source's and the target's saved addresses, for moving sign-in
   * pages. */
  sourceAddress?: string
  targetAddress?: string
  /** Leave every login on the target as it is. A role the target lacks
   * then comes as a login of its own, with a new id when its id is taken
   * on the target. Off, such a role is added to the target login with the
   * same id, as an import of Test Data between variants does. */
  keepTargetLogins?: boolean
  /** The new ids chosen for logins whose id is taken, by their source id.
   * The plan fills it. Pass the same map to plan again, so each login
   * keeps the id already saved for it. */
  newIds?: Map<string, string>
}

/** One copy of logins, worked out from one read of the target's logins.
 * Nothing is written until {@link applyLoginCopy}. */
export interface LoginCopyPlan {
  /** What happens to each source login. */
  copies: CredentialCopy[]
  /** The ids of the logins it adds to the target, each a login of its
   * own. A role added to a target login is not one. */
  addedIds: string[]
  /** False when the target already has every role. */
  changed: boolean
  /** The target's logins as read and as they would be after, for
   * {@link applyLoginCopy} only. */
  readonly target: {
    workspaceId: string
    variantId: string
    exists: boolean
    stored: unknown[] | undefined
    next: unknown[]
  }
}

/**
 * Work out a copy of logins to a variant, for the roles it lacks, from one
 * read of its logins. Changes nothing. A caller that must know the ids of
 * the added logins before anything is written, such as an import that
 * records them for Undo, saves `addedIds` and then calls
 * {@link applyLoginCopy}. See `copyCredentialsToVariant` for what is
 * copied and how keys and sign-in pages are chosen.
 */
export async function planLoginCopy(input: LoginCopyInput): Promise<LoginCopyPlan> {
  const where = { _id: input.targetVariantId as never, workspaceId: input.workspaceId }
  // Read through the driver, so the logins come back exactly as stored:
  // the apply matches on them, and a cast through the schema would add
  // defaults and change them.
  const doc = await TestData.collection.findOne(where)
  const stored: unknown[] | undefined = Array.isArray(doc?.credentials) ? doc!.credentials : undefined
  const moveAddress = (url: string) => rebaseAppAddress(url, input.sourceAddress, input.targetAddress)
  const plan = planCredentialCopy(input.sourceLogins, stored ?? [], moveAddress, {
    keepTargetLogins: input.keepTargetLogins ?? false,
    newIds: input.newIds ?? new Map(),
  })
  return {
    copies: plan.copies,
    addedIds: plan.copies.filter(c => c.kind === 'added').map(c => c.id),
    changed: plan.changed,
    target: { workspaceId: input.workspaceId, variantId: input.targetVariantId, exists: !!doc, stored, next: plan.next },
  }
}

/**
 * Save a plan made by {@link planLoginCopy}, in one write that applies only
 * if the target's logins are exactly as the plan read them. False when
 * they changed meanwhile: nothing is written, and the caller plans again.
 * True, writing nothing, when the plan changes nothing.
 */
export async function applyLoginCopy(plan: LoginCopyPlan): Promise<boolean> {
  if (!plan.changed) return true
  const { workspaceId, variantId, exists, stored, next } = plan.target
  const where = { _id: variantId as never, workspaceId }
  if (!exists) {
    try {
      await TestData.collection.insertOne({ ...where, credentials: next })
      return true
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err
      return false
    }
  }
  const unchanged = stored ? { credentials: stored } : { credentials: { $exists: false } }
  const result = await TestData.collection.updateOne({ ...where, ...unchanged }, { $set: { credentials: next } })
  return result.matchedCount === 1
}

/** A variant's logins with these ids, as their id, key and roles, with
 * nothing decrypted: enough to see whether a test still signs in with one
 * (`countLoginUse`). */
export async function findLoginNamesByIds(
  workspaceId: string,
  variantId: string,
  ids: readonly string[],
): Promise<Array<{ id: string; key?: string; roles: string[] }>> {
  if (ids.length === 0) return []
  const wanted = new Set(ids)
  const found: Array<{ id: string; key?: string; roles: string[] }> = []
  for (const raw of await storedLoginsOf(workspaceId, variantId)) {
    const r = raw as { id?: unknown; key?: unknown; roles?: unknown; role?: unknown }
    if (typeof r.id !== 'string' || !wanted.has(r.id)) continue
    const roles = Array.isArray(r.roles)
      ? r.roles.filter((x): x is string => typeof x === 'string')
      : typeof r.role === 'string' ? [r.role] : []
    found.push({ id: r.id, ...(typeof r.key === 'string' ? { key: r.key } : {}), roles })
  }
  return found
}

/** Remove the logins with these ids from a variant, in one write. Used to
 * take back the logins an import added. */
export async function removeLogins(workspaceId: string, variantId: string, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return
  await TestData.collection.updateOne(
    { _id: variantId as never, workspaceId },
    { $pull: { credentials: { id: { $in: [...ids] } } } } as never,
  )
}

/**
 * Copy a variant's logins to another variant of the same app, for the
 * roles the target lacks.
 *
 * A role counts as the target's when one of its logins matches it, by key
 * or role, the way runs match (`findCredentialForRole`). Those roles are
 * left alone. The roles a login has and the target lacks go together, as
 * one login with the same id:
 *   - The id is kept, so an import run again finds the login and adds any
 *     role it gained since, rather than copying it a second time.
 *   - The fixed key is kept unless a target login already matches it or
 *     holds a key with the same setting names. Then the copy takes its
 *     first copied role as its key, as a new login does on save.
 *   - Secrets are copied as saved. `encryptSecret` leaves an encrypted
 *     value as it is and encrypts one still stored in plain text.
 *   - A sign-in page under the source's address moves to the same page
 *     under the target's (`rebaseAppAddress`). An address on another site,
 *     such as an outside sign-in provider, stays as it is.
 *   - A suggested sign-in page is not copied: it was found on the
 *     source's pages.
 * A login with no role has nothing to copy.
 *
 * Every change is decided from one read of the target's logins and saved
 * in one write that applies only if those logins are exactly as read. Two
 * imports at once, or an import and a save of the Credentials tab, would
 * otherwise each check roles and keys against the same old list and could
 * both add a role, or both take a key. When the logins changed meanwhile,
 * the import reads them again and decides again. One write also means the
 * import's logins are saved together or not at all.
 */
export async function copyCredentialsToVariant(input: CopyCredentialsInput): Promise<CredentialCopy[]> {
  const sourceLogins = await storedLoginsOf(input.workspaceId, input.sourceVariantId)
  if (sourceLogins.length === 0) return []
  for (let attempt = 0; attempt < 5; attempt++) {
    const plan = await planLoginCopy({
      workspaceId: input.workspaceId,
      targetVariantId: input.targetVariantId,
      sourceLogins,
      sourceAddress: input.sourceAddress,
      targetAddress: input.targetAddress,
    })
    if (await applyLoginCopy(plan)) return plan.copies
  }
  throw new Error('The credentials kept changing during the import. Import again.')
}

/** What one import does to a target's logins, worked out from one read:
 * the target's logins as they would be stored after it, and what happened
 * to each source login. Changes nothing itself. With `keepTargetLogins`, a
 * login whose id the target holds comes as a login of its own, with the id
 * in `newIds` for it, or a new one saved there. */
function planCredentialCopy(
  sourceRaw: readonly any[],
  storedTarget: readonly any[],
  moveAddress: (url: string) => string,
  opts: { keepTargetLogins: boolean; newIds: Map<string, string> },
): { next: any[]; copies: CredentialCopy[]; changed: boolean } {
  const target = storedTarget.map(normalizeCredential)
  const next = [...storedTarget]
  const keys = heldLoginKeys(target.map(loginKeyFor).filter(Boolean))
  const copies: CredentialCopy[] = []
  let changed = false

  for (const raw of sourceRaw) {
    const login = normalizeCredential(raw)
    if (!login.id || login.roles.length === 0) continue
    const copiedRoles = login.roles.filter(r => !findCredentialForRole(target, r))
    const keptRoles = login.roles.filter(r => !copiedRoles.includes(r))
    if (copiedRoles.length === 0) {
      copies.push({ id: login.id, kind: 'alreadyThere', copiedRoles, keptRoles })
      continue
    }
    changed = true

    const at = target.findIndex(c => c.id === login.id)
    if (at >= 0 && !opts.keepTargetLogins) {
      const roles = [...target[at]!.roles, ...copiedRoles]
      next[at] = { ...next[at], roles, role: roles[0] }
      target[at] = { ...target[at]!, roles }
      copies.push({ id: login.id, kind: 'rolesAdded', copiedRoles, keptRoles })
      continue
    }

    let id = login.id
    if (at >= 0) {
      id = opts.newIds.get(login.id) ?? randomUUID()
      opts.newIds.set(login.id, id)
    }
    const sourceKey = loginKeyFor(login)
    const keepKey = !!sourceKey && !findCredentialForRole(target, sourceKey) && !keys.taken(sourceKey)
    const key = keys.claim(keepKey ? sourceKey : copiedRoles[0]!.trim())
    const copy: ICredential = {
      id,
      roles: copiedRoles,
      key,
      ...(login.label ? { label: login.label } : {}),
      steps: login.steps.map((step, i) => copyStep(raw, step, i, moveAddress)),
      ...(login.loginFixtureBinding ? { loginFixtureBinding: login.loginFixtureBinding } : {}),
    }
    next.push(withoutUnset(toStoredCredential(copy)))
    target.push(copy)
    copies.push({ id, kind: 'added', copiedRoles, keptRoles })
  }
  return { next, copies, changed }
}

/** A value with every unset field left out, as a save through the schema
 * leaves them. The driver would otherwise store each one as null. */
function withoutUnset(value: any): any {
  if (Array.isArray(value)) return value.map(withoutUnset)
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return Object.fromEntries(
      Object.entries(value).filter(([, v]) => v !== undefined).map(([k, v]) => [k, withoutUnset(v)]),
    )
  }
  return value
}

/** One sign-in step as the copy stores it: secrets as saved, the sign-in
 * page moved, no suggestion. `normalizeCredential` decrypts secrets and
 * folds a login saved in the oldest shape into its first step, so each
 * secret is read back from where it was stored. */
function copyStep(
  raw: any,
  step: ICredentialStep,
  index: number,
  moveAddress: (url: string) => string,
): ICredentialStep {
  const storedSteps: any[] = Array.isArray(raw?.steps) ? raw.steps : []
  const out: ICredentialStep = { ...step }
  for (const field of ENCRYPTED_BEARER_FIELDS) {
    const stored = storedSteps[index]?.[field] || (index === 0 ? raw?.[field] : undefined) || undefined
    if (stored) out[field] = encryptSecret(stored)
    else delete out[field]
  }
  if (out.loginUrl) out.loginUrl = moveAddress(out.loginUrl)
  delete out.suggestedLoginUrl
  delete out.suggestedLoginUrlAt
  return out
}
