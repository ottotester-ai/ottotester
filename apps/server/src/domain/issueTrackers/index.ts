/**
 * issueTrackerConnectionRepository — single import site for the
 * `IssueTrackerConnection` Mongoose model.
 *
 * Owns CRUD + the workspace-scoped lookups for the inbound issue-tracker
 * connection (the workspace-level credential store that apps bind to via
 * their `issueSource` binding). Deliberately mirrors
 * `domain/ci/integrations` (the CiIntegration repo) — same
 * workspace-connection shape, encrypted secret, `.findOne()`+`.save()`
 * write path so the encrypt setter fires — but is its own module because
 * a tracker connection is not a CI integration.
 *
 * Layer: `domain/`. Nothing above the repository imports the model
 * directly; routes and the provider adapter go through this API.
 */
import {
  IssueTrackerConnection,
  type IIssueTrackerConnection,
  type IssueTrackerProvider,
  decryptIssueTrackerConnectionSecret,
} from '@server/db/models/IssueTrackerConnection.js'

export type { IIssueTrackerConnection, IssueTrackerProvider }
export { decryptIssueTrackerConnectionSecret }

// ── Reads ──────────────────────────────────────────────────────────────

/** Find a single connection by id, scoped to a workspace. */
export async function findOneByIdInWorkspace(
  id: string,
  workspaceId: string,
): Promise<IIssueTrackerConnection | null> {
  return IssueTrackerConnection.findOne({ _id: id, workspaceId })
}

/** Find by `(workspaceId, provider)` — the unique compound. Used to
 * detect "already connected" before creating a duplicate, and to
 * resolve the connection an app binding references. */
export async function findOneByWorkspaceAndProvider(
  workspaceId: string,
  provider: IssueTrackerProvider,
): Promise<IIssueTrackerConnection | null> {
  return IssueTrackerConnection.findOne({ workspaceId, provider })
}

/** List a workspace's connections, sorted by createdAt for stable UI
 * order. */
export async function listByWorkspace(
  workspaceId: string,
): Promise<IIssueTrackerConnection[]> {
  return IssueTrackerConnection.find({ workspaceId }).sort({ createdAt: 1 })
}

// ── Writes ─────────────────────────────────────────────────────────────

/** Input for `create`. `secret` is plaintext on the way in; the schema
 * setter encrypts before persisting. */
export interface CreateIssueTrackerConnectionInput {
  workspaceId: string
  provider: IssueTrackerProvider
  /** Plaintext secret credential (Jira: API token). Encrypted by the
   * schema setter on write. Omitted for a tracker whose descriptor lists
   * no secret field; the application service decides which applies. */
  secret?: string
  /** Non-secret provider config (Jira: `{ baseUrl, email }`). */
  providerConfig?: Record<string, unknown>
  /** How the connection signs in, for a tracker that offers a choice. */
  signIn?: IIssueTrackerConnection['signIn']
  lastValidatedAt?: Date
}

export async function create(
  input: CreateIssueTrackerConnectionInput,
): Promise<IIssueTrackerConnection> {
  return IssueTrackerConnection.create(input)
}

/** Update a connection scoped to a workspace. Uses `.findOne()`+`.save()`
 * (not `findOneAndUpdate`) so the `secret` encrypt setter fires — the
 * same setter-semantics constraint the CiIntegration repo documents.
 * `provider` is intentionally NOT patchable (it's part of the unique
 * compound and pins the credential meaning — re-create to change it). */
export async function updateOneByIdInWorkspace(
  id: string,
  workspaceId: string,
  patch: Partial<Omit<CreateIssueTrackerConnectionInput, 'workspaceId' | 'provider'>> & {
    /** Delete the stored secret, for a connection that stops signing in
     * with one. Wins over `secret`. */
    clearSecret?: boolean
    /** Write only if the connection still signs in this way (`null`: has
     * no saved sign-in), checked in the same write. A caller that read the
     * sign-in, then waited on the tracker, passes what it read, so a switch
     * that finished meanwhile is never undone. A mismatch throws
     * `SignInChangedError`. */
    onlyIfSignIn?: IIssueTrackerConnection['signIn'] | null
  },
): Promise<IIssueTrackerConnection | null> {
  const signInFilter = patch.onlyIfSignIn === undefined
    ? {}
    : { signIn: patch.onlyIfSignIn === null ? { $exists: false } : patch.onlyIfSignIn }
  if (patch.clearSecret) {
    // One write that removes the secret and sets the rest. Assigning
    // `undefined` through the document would run the encrypt setter, which
    // turns it into an empty string the schema then refuses.
    const set: Record<string, unknown> = {}
    if (patch.providerConfig !== undefined) set.providerConfig = patch.providerConfig
    if (patch.lastValidatedAt !== undefined) set.lastValidatedAt = patch.lastValidatedAt
    if (patch.signIn !== undefined) set.signIn = patch.signIn
    const updated = await IssueTrackerConnection.findOneAndUpdate(
      { _id: id, workspaceId, ...signInFilter },
      { $set: set, $unset: { secret: 1 } },
      { new: true, runValidators: true },
    )
    if (!updated && patch.onlyIfSignIn !== undefined && (await IssueTrackerConnection.exists({ _id: id, workspaceId }))) {
      throw new SignInChangedError()
    }
    return updated
  }
  const doc = await IssueTrackerConnection.findOne({ _id: id, workspaceId, ...signInFilter })
  if (!doc) {
    if (patch.onlyIfSignIn !== undefined && (await IssueTrackerConnection.exists({ _id: id, workspaceId }))) {
      throw new SignInChangedError()
    }
    return null
  }
  if (patch.secret !== undefined) doc.secret = patch.secret // setter encrypts
  if (patch.signIn !== undefined) doc.signIn = patch.signIn
  if (patch.providerConfig !== undefined) doc.providerConfig = patch.providerConfig
  if (patch.lastValidatedAt !== undefined) doc.lastValidatedAt = patch.lastValidatedAt
  // Saved through the document so the encrypt setter fires; `$where` adds
  // the sign-in check to the save's own filter, so it holds at the moment
  // of the write, not only when the document was read.
  if (patch.onlyIfSignIn !== undefined) doc.$where = signInFilter
  try {
    await doc.save()
  } catch (err) {
    if ((err as { name?: string })?.name === 'DocumentNotFoundError') throw new SignInChangedError()
    throw err
  }
  return doc
}

/** The connection's sign-in changed between being read and being written,
 * so the write was not made. */
export class SignInChangedError extends Error {
  constructor() {
    super('The connection changed how it signs in while this was being saved.')
    this.name = 'SignInChangedError'
  }
}

/** Stamp `lastValidatedAt = now` after a successful stage-1 validation.
 * Best-effort; a failure here doesn't fail the validation itself. */
export async function stampValidated(
  id: string,
  workspaceId: string,
  when: Date,
): Promise<void> {
  await IssueTrackerConnection.updateOne(
    { _id: id, workspaceId },
    { $set: { lastValidatedAt: when } },
  )
}

/** Hard-delete a connection scoped to a workspace. "Delete means
 * delete" for trust-boundary credentials — no soft-delete lifecycle.
 *
 * Callers go through `disconnectConnection` in the issue-tracking
 * application layer, which refuses while an app's issue source reads
 * through the connection. This deletes whatever it is given. */
export async function deleteOneByIdInWorkspace(
  id: string,
  workspaceId: string,
): Promise<boolean> {
  const r = await IssueTrackerConnection.deleteOne({ _id: id, workspaceId })
  return (r.deletedCount ?? 0) > 0
}

/** The workspace's connection to `provider` that signs in through the app
 * install, the one {@link deleteAppSignInConnection} would delete, or null.
 * Same filter, so a disconnect can check it before deleting anything. */
export async function findAppSignInConnection(
  workspaceId: string,
  provider: string,
): Promise<IIssueTrackerConnection | null> {
  return IssueTrackerConnection.findOne({
    workspaceId,
    provider,
    $or: [{ signIn: 'app' }, { signIn: { $exists: false } }],
  })
}

/** Delete the workspace's connection to `provider` only while it signs in
 * through the app install. An unset `signIn` is the tracker's default, and
 * this is only called for trackers whose default is the install. The filter
 * is the check: a connection that switched to a token meanwhile is kept.
 * Returns whether one was deleted. */
export async function deleteAppSignInConnection(
  workspaceId: string,
  provider: string,
): Promise<boolean> {
  const r = await IssueTrackerConnection.deleteOne({
    workspaceId,
    provider,
    $or: [{ signIn: 'app' }, { signIn: { $exists: false } }],
  })
  return (r.deletedCount ?? 0) > 0
}

// ── HTTP projection ────────────────────────────────────────────────────

/** The connection shape safe to return over HTTP — the secret credential
 * is NEVER included, only whether one is set. The provider adapter reads
 * the plaintext via `decryptIssueTrackerConnectionSecret`; nothing on the
 * response path ever sees it. */
export interface RedactedIssueTrackerConnection {
  id: string
  provider: IssueTrackerProvider
  providerConfig?: Record<string, unknown>
  hasSecret: boolean
  /** As saved: absent means the tracker's default sign-in. */
  signIn?: IIssueTrackerConnection['signIn']
  lastValidatedAt?: Date
  createdAt: Date
  updatedAt: Date
}

/** Project a connection doc into its redacted, HTTP-safe view. */
export function toRedactedView(
  doc: IIssueTrackerConnection,
): RedactedIssueTrackerConnection {
  return {
    id: doc._id,
    provider: doc.provider,
    providerConfig: doc.providerConfig,
    hasSecret: typeof doc.secret === 'string' && doc.secret.length > 0,
    ...(doc.signIn ? { signIn: doc.signIn } : {}),
    lastValidatedAt: doc.lastValidatedAt,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  }
}
