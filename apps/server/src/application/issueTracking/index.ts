/**
 * issueTracking application service — turns a *stored* workspace
 * issue-tracker connection into live provider calls.
 *
 * Layer: `application/`. It bridges two layers a route/domain module
 * cannot bridge on its own:
 *   - the **domain** repo (`domain/issueTrackers`) owns the persisted
 *     connection + its encrypted secret + the decrypt seam;
 *   - the **infrastructure** adapter (`infrastructure/issueTracking`) owns
 *     the provider-neutral `InboundIssueProvider` + `ResolvedConnection`
 *     contract.
 * The "load the record, decrypt, assemble a `ResolvedConnection`, dispatch
 * to the adapter" logic lives here rather than in the route because
 * (a) it is reused by every later slice (1b binding validation, Slice 2
 * ingest, Slice 3/4 coverage all resolve a stored connection the same
 * way), and (b) it cannot live in `domain/` — assembling a
 * `ResolvedConnection` would make the domain import an infrastructure
 * type, inverting the layering. Direct analog of `application/ci` (which
 * resolves + decrypts a CiIntegration before an outbound webhook call).
 *
 * The credential split is symmetric and descriptor-driven, so no Jira
 * shape is hard-coded here: on the way IN, the submitted credential map is
 * split into the secret field (per the descriptor's `secret: true` key)
 * and the non-secret `providerConfig`; on the way OUT, they are
 * re-assembled into the neutral `credentials` map the adapter narrows.
 *
 * A tracker whose descriptor lists no secret field (one that signs in
 * through an app install) stores no secret and is never decrypted. A
 * tracker that lists one must be given a non-empty value, and a stored
 * secret that decrypts to nothing still fails loudly.
 *
 * A tracker that offers both (GitHub: the App install, or a personal token)
 * saves the choice on the connection as `signIn`, and every path here reads
 * that, never the descriptor alone. A connection saved before the choice
 * existed has none and reads as the app install, which was then the only
 * way.
 *
 * Only the fields the chosen sign-in lists are accepted from a caller.
 * Anything else, such as an account name or an install id, is refused
 * rather than stored, because the tracker works those out itself.
 */
import * as issueTrackersRepo from '@server/domain/issueTrackers/index.js'
import * as applicationRepo from '@server/domain/applications/applicationRepository.js'
import { credentialsFromSource } from './credentialSources.js'
import { SignInUnavailableError } from '@server/infrastructure/issueTracking/inbound.js'
import type { RedactedIssueTrackerConnection } from '@server/domain/issueTrackers/index.js'
import {
  getInboundProvider,
  getProviderDescriptor,
  listInboundProviders,
} from '@server/infrastructure/issueTracking/index.js'
import type {
  ProviderDescriptor,
  ResolvedConnection,
  SignInMethod,
  ConnectValidationResult,
  ExternalProject,
  ExternalIssueType,
  ExternalField,
  ExternalVersion,
  ExternalPriority,
  ExternalUser,
  ExternalIssue,
  IssueRef,
  FilterValueField,
  FilterValueStatus,
} from '@server/infrastructure/issueTracking/index.js'

/** Outcome of a connect/update mutation, mapped to HTTP status by the
 * route. Keeps the route free of any adapter/provider branching. */
export type MutationOutcome =
  | { status: 'created' | 'updated'; connection: RedactedIssueTrackerConnection }
  | { status: 'exists' }
  | { status: 'invalid'; validation: Extract<ConnectValidationResult, { ok: false }> }
  | { status: 'unsupported'; message: string }
  /** Someone changed how the connection signs in while this was being
   * checked, so nothing was saved. The route answers 409. */
  | { status: 'conflict'; message: string }

/** Run a credential write that is conditional on the sign-in read earlier,
 * turning a sign-in that changed meanwhile into a `conflict` outcome. */
async function writeUnlessSignInChanged(
  write: () => Promise<issueTrackersRepo.IIssueTrackerConnection | null>,
): Promise<issueTrackersRepo.IIssueTrackerConnection | null | Extract<MutationOutcome, { status: 'conflict' }>> {
  try {
    return await write()
  } catch (err) {
    if (err instanceof issueTrackersRepo.SignInChangedError) {
      return { status: 'conflict', message: 'Someone changed how this connection signs in while it was being saved. Reload and try again.' }
    }
    throw err
  }
}

/** The inbound providers a user can connect (descriptor list). */
export function listProviders(): ProviderDescriptor[] {
  return listInboundProviders()
}

/** How a stored connection signs in. A tracker with an app-install source
 * defaults to it, so a connection saved before the choice existed keeps
 * working with no update. */
export function signInOf(
  descriptor: ProviderDescriptor | undefined,
  stored: { signIn?: SignInMethod } | null | undefined,
): SignInMethod {
  if (!descriptor?.credentialSource) return 'token'
  return stored?.signIn ?? 'app'
}

/** Whether a tracker offers a given way to sign in. */
function offers(descriptor: ProviderDescriptor, signIn: SignInMethod): boolean {
  return signIn === 'app' ? Boolean(descriptor.credentialSource) : descriptor.credentialSchema.length > 0
}

/** The fields a sign-in accepts from a caller: none for the app install,
 * the descriptor's fields for typed-in credentials. */
function acceptedFields(descriptor: ProviderDescriptor, signIn: SignInMethod): string[] {
  return signIn === 'app' ? [] : descriptor.credentialSchema.map((f) => f.key)
}

/** The refusal for submitted fields the chosen sign-in doesn't take. The
 * route turns `unsupported` into a 400. */
function unexpectedFields(
  descriptor: ProviderDescriptor,
  signIn: SignInMethod,
  credentials: Record<string, string>,
): Extract<MutationOutcome, { status: 'unsupported' }> | null {
  const allowed = new Set(acceptedFields(descriptor, signIn))
  const extra = Object.keys(credentials).filter((k) => !allowed.has(k))
  if (extra.length === 0) return null
  return { status: 'unsupported', message: `Unexpected credential fields: ${extra.sort().join(', ')}` }
}

/** What the connection is called, for a refusal message. */
function connectionLabel(descriptor: ProviderDescriptor): string {
  return descriptor.connectionName ?? descriptor.displayName
}

/** The saved config plus the account the tracker said the credentials sign
 * in as, when it said one. */
function withAccount(
  providerConfig: Record<string, unknown>,
  validation: ConnectValidationResult,
): Record<string, unknown> {
  return validation.ok && validation.account ? { ...providerConfig, account: validation.account } : providerConfig
}

/** The credential key the descriptor marks as secret, or undefined when the
 * tracker stores no secret. */
function secretKeyOf(descriptor: ProviderDescriptor | undefined): string | undefined {
  return descriptor?.credentialSchema.find((f) => f.secret)?.key
}

/** Assemble the neutral credentials map from the stored non-secret
 * `providerConfig` + the decrypted secret, using the descriptor to know
 * which credential key is the secret. */
function assembleCredentials(
  secretKey: string | undefined,
  providerConfig: Record<string, unknown> | undefined,
  plaintextSecret: string | undefined,
): Record<string, string> {
  const credentials: Record<string, string> = {}
  for (const [k, v] of Object.entries(providerConfig ?? {})) credentials[k] = String(v)
  if (secretKey && plaintextSecret !== undefined) credentials[secretKey] = plaintextSecret
  return credentials
}

/** Split a submitted credential map into the encrypted `secret` and the
 * non-secret `providerConfig` for persistence — the inverse of
 * `assembleCredentials`, descriptor-driven so no provider shape leaks in. */
function splitCredentials(
  descriptor: ProviderDescriptor,
  credentials: Record<string, string>,
): { secret?: string; providerConfig: Record<string, unknown> } {
  const secretKey = secretKeyOf(descriptor)
  const providerConfig: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(credentials)) {
    if (k !== secretKey) providerConfig[k] = v
  }
  // No secret field ⇒ no secret key at all, so nothing is stored.
  return secretKey ? { secret: credentials[secretKey] ?? '', providerConfig } : { providerConfig }
}

/** The refusal when a tracker that needs a secret wasn't given one. Checked
 * before the tracker is called, so an empty token never reaches it. */
function missingSecret(
  descriptor: ProviderDescriptor,
  credentials: Record<string, string>,
): Extract<MutationOutcome, { status: 'invalid' }> | null {
  const field = descriptor.credentialSchema.find((f) => f.secret)
  if (!field) return null
  const value = credentials[field.key]
  if (typeof value === 'string' && value.trim().length > 0) return null
  return {
    status: 'invalid',
    validation: { ok: false, reason: 'invalid_credentials', message: `${field.label} is required.` },
  }
}

/** The plain refusal when a tracker's sign-in source has nothing to sign
 * in with. */
const NOT_INSTALLED_MESSAGE =
  "The GitHub App isn't installed on this workspace. Install it in the GitHub card first."

/** Ask a source for a sign-in, turning "nothing to sign in with" into the
 * connect form's refusal. */
async function sourceCredentialsOrRefusal(
  source: string,
  workspaceId: string,
): Promise<
  | { ok: true; credentials: Record<string, string> }
  | { ok: false; refusal: Extract<MutationOutcome, { status: 'invalid' }> }
> {
  try {
    return { ok: true, credentials: await credentialsFromSource(source, workspaceId) }
  } catch (err) {
    if (err instanceof SignInUnavailableError) {
      return {
        ok: false,
        refusal: { status: 'invalid', validation: { ok: false, reason: 'not_installed', message: NOT_INSTALLED_MESSAGE } },
      }
    }
    throw err
  }
}

/**
 * Resolve a stored connection into a live `ResolvedConnection` (decrypts
 * the secret at the last moment). Returns `null` when the connection
 * doesn't exist in the workspace — callers surface that as 404. The only
 * sanctioned place the plaintext token is materialized outside the model.
 */
export async function resolveConnection(
  connectionId: string,
  workspaceId: string,
): Promise<ResolvedConnection | null> {
  const doc = await issueTrackersRepo.findOneByIdInWorkspace(connectionId, workspaceId)
  if (!doc) return null
  // Decrypt only for a tracker that stores a secret. For one that does, a
  // missing or empty secret throws here, as it always has: a Jira row whose
  // token is gone must fail loudly, never sign in with nothing.
  const descriptor = getProviderDescriptor(doc.provider)
  const signIn = signInOf(descriptor, doc)
  // Said only for a tracker that offers a choice; the adapter of a tracker
  // with one way to sign in never needs to ask.
  const via = descriptor?.credentialSource ? { signIn } : {}
  // A connection that signs in through a source (an app install) asks it
  // now, on every use, so a removed install is noticed straight away. The
  // source throws `SignInUnavailableError` when there is nothing to sign in
  // with.
  if (signIn === 'app' && descriptor?.credentialSource) {
    return {
      connectionId: doc._id,
      provider: doc.provider,
      credentials: {
        ...assembleCredentials(undefined, doc.providerConfig, undefined),
        ...(await credentialsFromSource(descriptor.credentialSource, workspaceId)),
      },
      ...via,
    }
  }
  const secretKey = secretKeyOf(descriptor)
  const plaintext = secretKey
    ? issueTrackersRepo.decryptIssueTrackerConnectionSecret(doc.secret ?? '')
    : undefined
  return {
    connectionId: doc._id,
    provider: doc.provider,
    credentials: assembleCredentials(secretKey, doc.providerConfig, plaintext),
    ...via,
  }
}

/** The workspace's connection to one tracker, resolved, or null when the
 * workspace has none. A workspace has at most one connection per tracker,
 * so this is how a caller with no binding of its own (opening issues for
 * failed tests) finds what to sign in with. */
export async function resolveWorkspaceConnection(
  workspaceId: string,
  provider: string,
): Promise<ResolvedConnection | null> {
  const doc = await issueTrackersRepo.findOneByWorkspaceAndProvider(workspaceId, provider)
  return doc ? resolveConnection(doc._id, workspaceId) : null
}

/** Stage-1 validation of a *candidate* (not-yet-saved) credential set —
 * proves the base URL is reachable and the credentials authenticate,
 * without touching any project. */
export async function validateCredentials(
  provider: string,
  credentials: Record<string, string>,
  /** For a tracker that offers a choice: which way these credentials sign
   * in, so the tracker checks them the right way. */
  signIn?: SignInMethod,
): Promise<ConnectValidationResult> {
  const adapter = getInboundProvider(provider)
  if (!adapter) {
    // A provider with a descriptor but no registered adapter is a
    // server-side registry inconsistency — NOT a user credential problem.
    // Throw (→ 500) rather than returning a misleading `invalid_credentials`
    // that would tell the user their token is wrong.
    throw new Error(`[issueTracking] no inbound adapter registered for provider: ${provider}`)
  }
  return adapter.validateConnection({ connectionId: 'unsaved', provider, credentials, ...(signIn ? { signIn } : {}) })
}

/**
 * Connect a tracker to the workspace: validate the submitted credentials
 * in isolation (stage 1), then persist on success. One connection per
 * `(workspace, provider)` — an existing one returns `{ status: 'exists' }`
 * (409) rather than overwriting. The single place a connection is created,
 * so every field-inference (secret split, `lastValidatedAt` stamp) lives
 * here and a future connect surface inherits it.
 */
export async function connect(
  workspaceId: string,
  provider: string,
  credentials: Record<string, string>,
  /** How to sign in, for a tracker that offers a choice. Absent means the
   * tracker's default: the app install when it has one. */
  requestedSignIn?: SignInMethod,
): Promise<MutationOutcome> {
  const descriptor = getProviderDescriptor(provider)
  if (!descriptor || !descriptor.capabilities.inboundIssues) {
    return { status: 'unsupported', message: `Unsupported issue-tracker provider: ${provider}` }
  }
  const signIn = requestedSignIn ?? signInOf(descriptor, null)
  if (!offers(descriptor, signIn)) {
    return { status: 'unsupported', message: `${connectionLabel(descriptor)} doesn't offer that way to sign in.` }
  }
  const extra = unexpectedFields(descriptor, signIn, credentials)
  if (extra) return extra
  const existing = await issueTrackersRepo.findOneByWorkspaceAndProvider(workspaceId, provider)
  if (existing) return { status: 'exists' }
  // Saved, and told to the tracker, only when it offers a choice.
  const chosen = descriptor.credentialSource ? signIn : undefined

  // Signing in through a source takes nothing typed in: it is checked with
  // what the source gives now, and only the account name is kept, for
  // display. The source's token is never stored.
  if (signIn === 'app' && descriptor.credentialSource) {
    const source = await sourceCredentialsOrRefusal(descriptor.credentialSource, workspaceId)
    if (!source.ok) return source.refusal
    const fromSource = source.credentials
    const validation = await validateCredentials(provider, fromSource, 'app')
    if (!validation.ok) return { status: 'invalid', validation }
    const doc = await issueTrackersRepo.create({
      workspaceId,
      provider,
      providerConfig: fromSource.account ? { account: fromSource.account } : {},
      signIn: 'app',
      lastValidatedAt: new Date(),
    })
    return { status: 'created', connection: issueTrackersRepo.toRedactedView(doc) }
  }

  const noSecret = missingSecret(descriptor, credentials)
  if (noSecret) return noSecret

  const validation = await validateCredentials(provider, credentials, chosen)
  if (!validation.ok) return { status: 'invalid', validation }

  const { secret, providerConfig } = splitCredentials(descriptor, credentials)
  const doc = await issueTrackersRepo.create({
    workspaceId,
    provider,
    ...(secret !== undefined ? { secret } : {}),
    providerConfig: withAccount(providerConfig, validation),
    ...(chosen ? { signIn: chosen } : {}),
    lastValidatedAt: new Date(),
  })
  return { status: 'created', connection: issueTrackersRepo.toRedactedView(doc) }
}

/** The trackers that sign in through `source` by default. */
function trackersSigningInThrough(source: string): ProviderDescriptor[] {
  return listProviders().filter((d) => d.credentialSource === source && d.capabilities.inboundIssues)
}

/**
 * Connect every tracker that signs in through `source`, for a workspace
 * that has just set that source up (the App install coming back). One
 * install, one step: nobody should have to press Connect again afterwards.
 *
 * Goes through `connect`, so validation and every saved field are the same
 * as a Connect click. A tracker that already has a connection keeps it,
 * including one signed in with a token: `connect` answers `exists`. Returns
 * each tracker's outcome for the caller to log.
 */
export async function connectThroughSource(
  workspaceId: string,
  source: string,
): Promise<Array<{ provider: string; outcome: MutationOutcome }>> {
  const out: Array<{ provider: string; outcome: MutationOutcome }> = []
  for (const d of trackersSigningInThrough(source)) {
    out.push({ provider: d.provider, outcome: await connect(workspaceId, d.provider, {}, 'app') })
  }
  return out
}

// ── Disconnecting while apps use a connection ──────────────────────────
//
// A connection an app's issue source reads through is never deleted: the app
// would be left pointing at nothing. Every path that deletes a connection, or
// the app install a connection signs in through, asks `refusalFor` first and
// deletes nothing while an app is found. Refusing, rather than clearing those
// apps' sources, keeps their saved settings as they are.

/** A disconnect refused because apps still import issues through the
 * connection: their names, and the sentence that says so. */
export interface DisconnectRefusal {
  status: 'inUse'
  message: string
  apps: string[]
}

/** "Demo Shop", "Demo Shop and Docs Site", "Demo Shop, Docs Site and Admin". */
function namesInWords(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? ''
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

/** What a refused disconnect says, for one tracker and the apps that read
 * through it. */
export function inUseMessage(trackerName: string, apps: readonly string[]): string {
  const one = apps.length === 1
  return `Can't disconnect ${trackerName}: ${namesInWords(apps)} ${one ? 'imports' : 'import'} issues from it. ` +
    `Pick another source for ${one ? 'that app' : 'those apps'} first.`
}

/** The refusal for deleting `connections`, or null when no app in the
 * workspace reads through any of them. Checks them all at once, so a
 * disconnect that would remove several deletes none of them while any is in
 * use. */
async function refusalFor(
  workspaceId: string,
  connections: ReadonlyArray<{ id: string; provider: string }>,
): Promise<DisconnectRefusal | null> {
  const users = await applicationRepo.listAppsUsingIssueConnections(workspaceId, connections.map((c) => c.id))
  if (users.length === 0) return null
  const sentences = connections
    .map((c) => {
      const apps = users.filter((u) => u.connectionId === c.id).map((u) => u.name)
      if (apps.length === 0) return null
      // The tracker's name as its card shows it, such as "GitHub Issues".
      const d = getProviderDescriptor(c.provider)
      return inUseMessage(d?.connectionName ?? d?.displayName ?? c.provider, apps)
    })
    .filter((m): m is string => m !== null)
  return { status: 'inUse', message: sentences.join(' '), apps: [...new Set(users.map((u) => u.name))] }
}

/**
 * Delete one connection, refused while an app's issue source reads through
 * it. The tracker delete route calls this; nothing else deletes a single
 * connection.
 */
export async function disconnectConnection(
  connectionId: string,
  workspaceId: string,
): Promise<{ status: 'deleted' } | { status: 'notFound' } | DisconnectRefusal> {
  const stored = await issueTrackersRepo.findOneByIdInWorkspace(connectionId, workspaceId)
  if (!stored) return { status: 'notFound' }
  const refusal = await refusalFor(workspaceId, [{ id: connectionId, provider: stored.provider }])
  if (refusal) return refusal
  return (await issueTrackersRepo.deleteOneByIdInWorkspace(connectionId, workspaceId))
    ? { status: 'deleted' }
    : { status: 'notFound' }
}

/**
 * Remove the connections that sign in through `source`, for a workspace
 * disconnecting it. A token connection on the same tracker is kept: it
 * never depended on the source, so it doesn't stop the disconnect either.
 * Refused, with nothing deleted, while an app reads through any of the
 * connections it would remove.
 *
 * Safe to repeat: a connection already gone is simply not there to remove,
 * so a disconnect that failed partway finishes on the next try. Says how
 * many were removed.
 */
export async function disconnectAppSignIn(
  workspaceId: string,
  source: string,
): Promise<{ status: 'removed'; removed: number } | DisconnectRefusal> {
  const going: Array<{ id: string; provider: string }> = []
  for (const d of trackersSigningInThrough(source)) {
    const found = await issueTrackersRepo.findAppSignInConnection(workspaceId, d.provider)
    if (found) going.push({ id: String(found._id), provider: d.provider })
  }
  const refusal = await refusalFor(workspaceId, going)
  if (refusal) return refusal
  let removed = 0
  for (const c of going) {
    if (await issueTrackersRepo.deleteAppSignInConnection(workspaceId, c.provider)) removed++
  }
  return { status: 'removed', removed }
}

/**
 * Move a connection that signs in with a typed-in token onto the app
 * install: checks the install can read issues, then saves the new sign-in
 * and deletes the stored token in one write. The connection keeps its id,
 * so every app's saved source still points at it. Returns `null` when the
 * connection doesn't exist (404).
 */
export async function switchToApp(
  connectionId: string,
  workspaceId: string,
): Promise<MutationOutcome | null> {
  const stored = await issueTrackersRepo.findOneByIdInWorkspace(connectionId, workspaceId)
  if (!stored) return null
  const descriptor = getProviderDescriptor(stored.provider)
  if (!descriptor?.credentialSource) {
    return { status: 'unsupported', message: 'This tracker has no app install to sign in through.' }
  }
  if (signInOf(descriptor, stored) === 'app') {
    return { status: 'updated', connection: issueTrackersRepo.toRedactedView(stored) }
  }
  const source = await sourceCredentialsOrRefusal(descriptor.credentialSource, workspaceId)
  if (!source.ok) return source.refusal
  const validation = await validateCredentials(stored.provider, source.credentials, 'app')
  if (!validation.ok) return { status: 'invalid', validation }
  // The install check above waits on GitHub; the write holds only if the
  // connection still signs in as it did when read.
  const updated = await writeUnlessSignInChanged(() => issueTrackersRepo.updateOneByIdInWorkspace(connectionId, workspaceId, {
    signIn: 'app',
    clearSecret: true,
    providerConfig: source.credentials.account ? { account: source.credentials.account } : {},
    lastValidatedAt: new Date(),
    onlyIfSignIn: stored.signIn ?? null,
  }))
  if (!updated) return null
  if ('status' in updated) return updated
  return { status: 'updated', connection: issueTrackersRepo.toRedactedView(updated) }
}

/**
 * Update a stored connection's credentials (rotate the token, or change
 * the base URL). Merges the partial over the current credentials,
 * re-validates the merged set (so a base-URL change forces revalidation
 * per the connection-lifecycle contract), and persists only on success.
 * Returns `null` when the connection doesn't exist (404).
 */
export async function updateCredentials(
  connectionId: string,
  workspaceId: string,
  partialCredentials: Record<string, string>,
): Promise<MutationOutcome | null> {
  // A tracker that signs in through its app install has nothing to update.
  const stored = await issueTrackersRepo.findOneByIdInWorkspace(connectionId, workspaceId)
  if (!stored) return null
  const descriptor = getProviderDescriptor(stored.provider)
  if (!descriptor) {
    return { status: 'unsupported', message: `Unsupported issue-tracker provider: ${stored.provider}` }
  }
  const signIn = signInOf(descriptor, stored)
  if (signIn === 'app') {
    return { status: 'unsupported', message: 'This tracker signs in through its app install, so there is nothing to update here.' }
  }
  const extra = unexpectedFields(descriptor, signIn, partialCredentials)
  if (extra) return extra
  const current = await resolveConnection(connectionId, workspaceId)
  if (!current) return null
  // Start from the sign-in's own fields only: the saved config also holds
  // what the tracker worked out (the account), which is never handed back
  // to it as if typed in.
  const effective: Record<string, string> = {}
  for (const key of acceptedFields(descriptor, signIn)) {
    const value = current.credentials[key]
    if (value !== undefined) effective[key] = value
  }
  Object.assign(effective, partialCredentials)
  const noSecret = missingSecret(descriptor, effective)
  if (noSecret) return noSecret
  const validation = await validateCredentials(current.provider, effective, current.signIn)
  if (!validation.ok) return { status: 'invalid', validation }

  const { secret, providerConfig } = splitCredentials(descriptor, effective)
  // Validation waits on the tracker. If a switch to the app install
  // finished meanwhile, this write must not put a token back, so it holds
  // only if the sign-in is still the one read above.
  const updated = await writeUnlessSignInChanged(() => issueTrackersRepo.updateOneByIdInWorkspace(connectionId, workspaceId, {
    ...(secret !== undefined ? { secret } : {}),
    providerConfig: withAccount(providerConfig, validation),
    lastValidatedAt: new Date(),
    onlyIfSignIn: stored.signIn ?? null,
  }))
  // `updated` can't be null here (we resolved it above), but guard anyway.
  if (!updated) return null
  if ('status' in updated) return updated
  return { status: 'updated', connection: issueTrackersRepo.toRedactedView(updated) }
}

/**
 * Re-run stage-1 validation against a stored connection and stamp
 * `lastValidatedAt` on success. Returns `null` when the connection is
 * missing (404); otherwise the typed validation result (the UI shows the
 * specific reason on failure).
 */
export async function revalidate(
  connectionId: string,
  workspaceId: string,
): Promise<ConnectValidationResult | null> {
  let conn: ResolvedConnection | null
  try {
    conn = await resolveConnection(connectionId, workspaceId)
  } catch (err) {
    // The install this tracker signs in through is gone: say so plainly.
    if (err instanceof SignInUnavailableError) return { ok: false, reason: 'not_installed', message: NOT_INSTALLED_MESSAGE }
    throw err
  }
  if (!conn) return null
  const adapter = getInboundProvider(conn.provider)
  if (!adapter) {
    // Registry inconsistency (a stored connection for a provider whose
    // adapter is no longer registered) — a server bug, not bad credentials.
    throw new Error(`[issueTracking] no inbound adapter registered for provider: ${conn.provider}`)
  }
  const result = await adapter.validateConnection(conn)
  if (result.ok) await issueTrackersRepo.stampValidated(connectionId, workspaceId, new Date())
  return result
}

// ── Discovery (resolve → dispatch to the adapter) ─────────────────────────
// Each returns `null` when the connection is missing (404). A provider or
// network error from the adapter propagates to the caller (surfaced as a
// 502 by the route) rather than being swallowed into an empty list.

export async function listProjects(
  connectionId: string,
  workspaceId: string,
): Promise<ExternalProject[] | null> {
  const conn = await resolveConnection(connectionId, workspaceId)
  if (!conn) return null
  const adapter = getInboundProvider(conn.provider)
  if (!adapter) return null
  return adapter.listProjects(conn)
}

export async function listProjectIssueTypes(
  connectionId: string,
  workspaceId: string,
  projectKey: string,
): Promise<ExternalIssueType[] | null> {
  const conn = await resolveConnection(connectionId, workspaceId)
  if (!conn) return null
  const adapter = getInboundProvider(conn.provider)
  if (!adapter) return null
  return adapter.listProjectIssueTypes(conn, projectKey)
}

/** The content fields across the selected projects, de-duplicated by id
 * (the first project's name wins). A tracker whose fields are instance-wide
 * (Jira) gives the same list for every project; one whose fields come from
 * each project's issues (GitHub's body headings) gives their union. With no
 * project selected, the tracker's base fields. */
export async function listProjectFields(
  connectionId: string,
  workspaceId: string,
  projectKeys: string[],
): Promise<ExternalField[] | null> {
  const conn = await resolveConnection(connectionId, workspaceId)
  if (!conn) return null
  const adapter = getInboundProvider(conn.provider)
  if (!adapter) return null
  const keys = projectKeys.length > 0 ? projectKeys : ['']
  const byId = new Map<string, ExternalField>()
  for (const key of keys) {
    for (const f of await adapter.listProjectFields(conn, key)) if (!byId.has(f.id)) byId.set(f.id, f)
  }
  return [...byId.values()]
}

/** Releases/versions in a project — the fix-version filter's values.
 * `null` = connection missing OR the provider has no version surface. */
export async function listVersions(
  connectionId: string,
  workspaceId: string,
  projectKey: string,
): Promise<ExternalVersion[] | null> {
  const conn = await resolveConnection(connectionId, workspaceId)
  if (!conn) return null
  const adapter = getInboundProvider(conn.provider)
  if (!adapter?.listVersions) return null
  return adapter.listVersions(conn, projectKey)
}

/** The instance's issue priorities — the priority filter's values.
 * `null` = connection missing OR the provider has no priority surface. */
export async function listPriorities(
  connectionId: string,
  workspaceId: string,
): Promise<ExternalPriority[] | null> {
  const conn = await resolveConnection(connectionId, workspaceId)
  if (!conn) return null
  const adapter = getInboundProvider(conn.provider)
  if (!adapter?.listPriorities) return null
  return adapter.listPriorities(conn)
}

/** Label suggestions for the labels filter's type-ahead. `null`
 * = connection missing OR the provider has no label-suggest surface.
 * `projectKeys` are the selected projects, passed to a tracker whose labels
 * belong to a project; the caller has checked the connection can see them. */
export async function suggestLabels(
  connectionId: string,
  workspaceId: string,
  query: string,
  projectKeys: string[] = [],
): Promise<string[] | null> {
  const conn = await resolveConnection(connectionId, workspaceId)
  if (!conn) return null
  const adapter = getInboundProvider(conn.provider)
  if (!adapter?.suggestLabels) return null
  return adapter.suggestLabels(conn, query, projectKeys)
}

/** User search for the assignee/reporter filter's people picker.
 * `null` = connection missing OR the provider has no user-search surface. */
export async function searchUsers(
  connectionId: string,
  workspaceId: string,
  query: string,
  projectKeys: string[] = [],
): Promise<ExternalUser[] | null> {
  const conn = await resolveConnection(connectionId, workspaceId)
  if (!conn) return null
  const adapter = getInboundProvider(conn.provider)
  if (!adapter?.searchUsers) return null
  return adapter.searchUsers(conn, query, projectKeys)
}

/** Whether saved filter values (label or version names) still exist in the
 * selected projects. `null` = connection missing; a tracker with no check
 * gives every name `unknown`, so the screen marks nothing it can't back. */
export async function checkFilterValues(
  connectionId: string,
  workspaceId: string,
  field: FilterValueField,
  names: string[],
  projectKeys: string[],
): Promise<Record<string, FilterValueStatus> | null> {
  const conn = await resolveConnection(connectionId, workspaceId)
  if (!conn) return null
  const adapter = getInboundProvider(conn.provider)
  if (!adapter?.checkFilterValues) return Object.fromEntries(names.map((n) => [n, 'unknown' as const]))
  return adapter.checkFilterValues(conn, field, names, projectKeys)
}

/** Fetch a single normalized issue by its display key (the Slice 2 ingest
 * re-fetches the CURRENT issue this way — never replaying stored content).
 * Returns `null` when the connection is missing; a provider/network error
 * propagates so the caller can classify terminal vs retryable. */
export async function getIssue(
  connectionId: string,
  workspaceId: string,
  ref: IssueRef,
): Promise<ExternalIssue | null> {
  const conn = await resolveConnection(connectionId, workspaceId)
  if (!conn) return null
  const adapter = getInboundProvider(conn.provider)
  if (!adapter) {
    throw new Error(`[issueTracking] no inbound adapter registered for provider: ${conn.provider}`)
  }
  return adapter.getIssue(conn, ref)
}
