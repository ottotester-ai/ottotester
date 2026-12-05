/**
 * mailboxes — the one module that imports the `MailboxConnection` model:
 * a workspace's test mailbox.
 *
 * Layer: `domain/`. Routes and the application service go through this
 * API and never touch the model. It follows `domain/issueTrackers`: writes
 * that may change the password go through `.findOne()` + `.save()`, so the
 * model's encrypting setter runs, and every read for a response goes
 * through `toRedactedView`, which never carries the password.
 */
import {
  MailboxConnection,
  decryptMailboxSecret,
  type IMailboxConnection,
  type MailboxCheckError,
} from '@server/db/models/MailboxConnection.js'

export type { IMailboxConnection, MailboxCheckError }
export { decryptMailboxSecret }

/** The connection details an admin types in. `password` is plaintext here
 * and is encrypted by the model before it is saved. */
export interface MailboxDetails {
  address: string
  host: string
  port: number
  secure: boolean
  username: string
}

// ── Reads ──────────────────────────────────────────────────────────────

/** The workspace's test mailbox, or `null` when none is connected. */
export async function findByWorkspace(workspaceId: string): Promise<IMailboxConnection | null> {
  return MailboxConnection.findOne({ workspaceId })
}

// ── Writes ─────────────────────────────────────────────────────────────

/** Thrown by `create` when the workspace already has a test mailbox. */
export class MailboxExistsError extends Error {
  constructor() {
    super('This workspace already has a test mailbox.')
    this.name = 'MailboxExistsError'
  }
}

/** Save a newly checked mailbox. `checkedAt` is when sign-in worked. */
export async function create(
  workspaceId: string,
  details: MailboxDetails & { password: string },
  checkedAt: Date,
): Promise<IMailboxConnection> {
  try {
    return await MailboxConnection.create({
      workspaceId,
      address: details.address,
      host: details.host,
      port: details.port,
      secure: details.secure,
      username: details.username,
      secret: details.password,
      lastCheckedAt: checkedAt,
      lastValidatedAt: checkedAt,
    })
  } catch (err) {
    // The unique index on `workspaceId`: someone connected one first.
    if ((err as { code?: number })?.code === 11000) throw new MailboxExistsError()
    throw err
  }
}

/** The saved details a sign-in used, so a write that follows it lands
 * only if they are still the saved ones. */
export interface CheckedDetails extends Omit<MailboxDetails, 'address'> {
  /** The encrypted password as it was read. */
  secret: string
}

/** The filter that matches the mailbox only while it still holds
 * `checked`. */
function stillHolds(workspaceId: string, checked: CheckedDetails) {
  return {
    workspaceId,
    host: checked.host,
    port: checked.port,
    secure: checked.secure,
    username: checked.username,
    secret: checked.secret,
  }
}

/** Everything `replaceDetails` overwrites, as the caller read it: the
 * signed-in details plus the address, so a change to the address alone
 * also counts as "changed meanwhile". */
export interface ReadDetails extends CheckedDetails {
  address: string
}

/** Thrown by `replaceDetails` when the saved details changed after the
 * caller read them, so its sign-in no longer speaks for what is saved. */
export class MailboxChangedError extends Error {
  constructor() {
    super('The test mailbox changed while this was being saved.')
    this.name = 'MailboxChangedError'
  }
}

/**
 * Replace the saved details with ones that have just signed in. A
 * `password` of `undefined` keeps the saved one.
 *
 * `readBefore` is the saved details as the caller read them before
 * signing in. The write lands only while they are still the saved ones:
 * otherwise another admin changed the mailbox meanwhile, and keeping
 * "the saved password" would pair theirs with these details, a pair that
 * never signed in. That throws `MailboxChangedError`. Saved through the
 * document so a new password is encrypted, with the check in the save's
 * own filter so it holds at the moment of the write. Returns `null` when
 * the workspace has no mailbox.
 */
export async function replaceDetails(
  workspaceId: string,
  details: MailboxDetails & { password?: string },
  checkedAt: Date,
  readBefore: ReadDetails,
): Promise<IMailboxConnection | null> {
  const filter = { ...stillHolds(workspaceId, readBefore), address: readBefore.address }
  const doc = await MailboxConnection.findOne(filter)
  if (!doc) {
    if (await MailboxConnection.exists({ workspaceId })) throw new MailboxChangedError()
    return null
  }
  doc.address = details.address
  doc.host = details.host
  doc.port = details.port
  doc.secure = details.secure
  doc.username = details.username
  if (details.password !== undefined) doc.secret = details.password // setter encrypts
  doc.lastCheckedAt = checkedAt
  doc.lastValidatedAt = checkedAt
  doc.lastCheckError = undefined
  doc.$where = filter
  try {
    await doc.save()
  } catch (err) {
    if ((err as { name?: string })?.name === 'DocumentNotFoundError') throw new MailboxChangedError()
    throw err
  }
  return doc
}

/**
 * Record the result of a sign-in check on the saved mailbox: when it ran,
 * and either that it worked or why not. Written only while the saved
 * details still match `checked`, so a check that started before an
 * update can't stamp its result on the new details. Returns the mailbox
 * as saved, or `null` when it is gone or its details changed meanwhile.
 */
export async function recordCheck(
  workspaceId: string,
  checked: CheckedDetails,
  result: { at: Date; error?: MailboxCheckError },
): Promise<IMailboxConnection | null> {
  const update = result.error
    ? { $set: { lastCheckedAt: result.at, lastCheckError: result.error } }
    : { $set: { lastCheckedAt: result.at, lastValidatedAt: result.at }, $unset: { lastCheckError: 1 } }
  return MailboxConnection.findOneAndUpdate(stillHolds(workspaceId, checked), update, { new: true })
}

/** Delete the workspace's test mailbox and its saved password. The
 * mailbox itself, on its own server, is not touched. Returns whether one
 * was deleted. */
export async function deleteByWorkspace(workspaceId: string): Promise<boolean> {
  const r = await MailboxConnection.deleteOne({ workspaceId })
  return (r.deletedCount ?? 0) > 0
}

// ── HTTP projection ────────────────────────────────────────────────────

/** The mailbox as it is safe to send over HTTP: never the password, only
 * whether one is saved. */
export interface RedactedMailboxConnection {
  address: string
  host: string
  port: number
  secure: boolean
  username: string
  hasSecret: boolean
  lastCheckedAt?: Date
  lastValidatedAt?: Date
  lastCheckError?: MailboxCheckError
  createdAt: Date
  updatedAt: Date
}

export function toRedactedView(doc: IMailboxConnection): RedactedMailboxConnection {
  return {
    address: doc.address,
    host: doc.host,
    port: doc.port,
    secure: doc.secure,
    username: doc.username,
    hasSecret: typeof doc.secret === 'string' && doc.secret.length > 0,
    ...(doc.lastCheckedAt ? { lastCheckedAt: doc.lastCheckedAt } : {}),
    ...(doc.lastValidatedAt ? { lastValidatedAt: doc.lastValidatedAt } : {}),
    ...(doc.lastCheckError ? { lastCheckError: doc.lastCheckError } : {}),
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  }
}
