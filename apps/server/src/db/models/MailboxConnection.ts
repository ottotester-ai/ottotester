/**
 * MailboxConnection — a workspace's test mailbox, read over IMAP so tests
 * can read the emails an app sends (password resets, sign-up
 * confirmations, receipts).
 *
 * One record per workspace. An admin connects it on Workspace Settings →
 * Integrations; tests and agents read mail through the server, so the
 * password never leaves it.
 *
 * **Why a new entity.** It follows the workspace-connection shape that
 * `IssueTrackerConnection` and `CiIntegration` share (workspace scope, an
 * encrypted secret, an explicit decrypt seam) but is its own model: a
 * mailbox is neither an issue tracker nor CI, for the reason given in
 * `IssueTrackerConnection`'s header.
 *
 * **No `provider` field.** Every connection is IMAP with a password. A
 * later sign-in through Microsoft or Google is still IMAP, so it adds a
 * `signIn` field, as `IssueTrackerConnection` has, rather than a provider.
 *
 * **The password.** Stored in `secret` through `secretField.ts`'s setter,
 * so it is encrypted before it is saved. Like the issue tracker, the
 * schema does not decrypt on read: a stray `JSON.stringify` or log line of
 * the document shows only the `enc:v1:...` envelope. The plaintext is
 * reachable only through `decryptMailboxSecret()`.
 *
 * **Checks.** `lastCheckedAt` is when OttoTester last tried to sign in,
 * `lastValidatedAt` when that last worked (the issue tracker's name for
 * the same thing), and `lastCheckError` the reason the last try failed, as
 * one of the sign-in check's `SIGN_IN_FAILURES`. The mail server's own reply is never
 * stored: it can carry the username or server details.
 */
import mongoose, { Schema, Document } from 'mongoose'
import { randomUUID } from 'crypto'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'
import { encryptSecret, decryptSecret } from '@server/infrastructure/crypto/secretField.js'
import { SIGN_IN_FAILURES, type SignInFailure } from '@server/infrastructure/email/signInFailures.js'

/** Why the last sign-in failed: one of the sign-in check's fixed codes. */
export type MailboxCheckError = SignInFailure

export interface IMailboxConnection extends Document<string> {
  _id: string
  workspaceId: string
  /** The mailbox's own address, such as `casey@acme.com`. Tests send mail
   * to `+tag` copies of it. Stored lowercase. */
  address: string
  /** The IMAP server's name, such as `imap.gmail.com`. */
  host: string
  port: number
  /** True: connect with TLS from the start. False: ask for STARTTLS, and
   * sign in without encryption only on the install's own network. */
  secure: boolean
  /** The name the server signs in with, usually the address. */
  username: string
  /** The password, encrypted. Read it only through
   * `decryptMailboxSecret()`. */
  secret: string
  lastCheckedAt?: Date
  lastValidatedAt?: Date
  lastCheckError?: MailboxCheckError
  createdAt: Date
  updatedAt: Date
}

const MailboxConnectionSchema = new Schema<IMailboxConnection>(
  {
    _id: { type: String, default: () => randomUUID() },
    // One test mailbox per workspace; more than one is left for later.
    // `unique` turns the field's own index into a unique one; a
    // second index on the same key would clash with it.
    workspaceId: { ...WORKSPACE_ID_FIELD, unique: true },
    address: { type: String, required: true, trim: true, lowercase: true, maxlength: 320 },
    host: { type: String, required: true, trim: true, maxlength: 253 },
    port: { type: Number, required: true, min: 1, max: 65535 },
    secure: { type: Boolean, required: true },
    username: { type: String, required: true, maxlength: 320 },
    secret: {
      type: String,
      required: true,
      // The floor guards against a setter change saving an empty secret
      // that would only show up later, at decrypt.
      minlength: 1,
      // Encrypts on write. Re-saving an already-encrypted envelope leaves
      // it as it is, the same as the issue tracker's.
      set: (v: string) => encryptSecret(v) ?? '',
    },
    lastCheckedAt: { type: Date },
    lastValidatedAt: { type: Date },
    lastCheckError: { type: String, enum: SIGN_IN_FAILURES },
  },
  { timestamps: true },
)

export const MailboxConnection = mongoose.model<IMailboxConnection>('MailboxConnection', MailboxConnectionSchema)

/** The one way to read the stored password. Call it only at the moment of
 * signing in to the mail server, never on a response path. */
export function decryptMailboxSecret(envelope: string): string {
  const plain = decryptSecret(envelope)
  if (typeof plain !== 'string' || plain.length === 0) {
    throw new Error('[mailboxConnection] the saved password decrypted to nothing; refusing to sign in with it')
  }
  return plain
}
