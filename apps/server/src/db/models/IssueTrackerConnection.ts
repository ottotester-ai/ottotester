/**
 * IssueTrackerConnection — a workspace's connection to an external
 * issue tracker for **inbound** requirement/defect import.
 *
 * One record per `(workspaceId, provider)` — the operator connects a
 * tracker once per provider per workspace; each app then *binds* to it
 * (the `issueSource` binding, Slice 1b) and selects its projects. This
 * record is the single place the credentials live.
 *
 * **Why a new entity and not `CiIntegration`.** This deliberately
 * mirrors the `CiIntegration` workspace-connection shape (workspace
 * scope, encrypted secret, `Mixed` providerConfig, unique
 * `(workspaceId, provider)`, explicit decrypt seam) but is a distinct
 * model because `CiIntegration` is CI-named and CI-shaped (callbackUrl
 * / HMAC / fire-started-event) — an issue tracker is not CI. Folding it
 * in would be a category smell.
 *
 * **Not the outbound field.** `Application.issueTracking`
 * (`{ provider, token, repo }`) is the existing GitHub *outbound*
 * "file an issue on failure" config (`issueReporter.ts`) and is
 * unrelated to this — it is untouched by the inbound epic.
 *
 * **Credentials.** The provider-specific credential is split: the
 * secret (Jira: the API token) lives in the encrypted `secret` field
 * via the shared `secretField.ts` setter; the non-secret parts (Jira:
 * base URL + email) live in the `Mixed` `providerConfig`. Like
 * `CiIntegration`, the schema getter does NOT auto-decrypt — the
 * plaintext token is reachable only via
 * `decryptIssueTrackerConnectionSecret()` below, so a stray
 * serialization (JSON response, audit row) can't leak it.
 */
import mongoose, { Schema, Document } from 'mongoose'
import { randomUUID } from 'crypto'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'
import { encryptSecret, decryptSecret } from '@server/infrastructure/crypto/secretField.js'
import { inboundProviderNames } from '@server/infrastructure/issueTracking/index.js'
import type { SignInMethod } from '@server/infrastructure/issueTracking/inbound.js'

/** Which inbound tracker a connection is for, e.g. `'jira'`. The allowed
 * values are the inbound registry's names, checked at save time, so the
 * model keeps no list of its own and a new tracker needs no edit here. */
export type IssueTrackerProvider = string

/** Shape of `providerConfig` for a `provider: 'jira'` connection — the
 * **non-secret** parts of the credential. The API token is NOT here;
 * it lives in the encrypted `secret` field. Stored in the `Mixed`
 * `providerConfig` so a future provider with a different credential
 * shape (an OAuth install id, a cloud tenant) extends without a
 * migration. */
export interface JiraProviderConfig {
  /** Instance base URL, e.g. `https://acme.atlassian.net`. */
  baseUrl: string
  /** The account email the API token authenticates as (Jira Cloud
   * basic-auth pairs email + token). */
  email: string
}

export interface IIssueTrackerConnection extends Document<string> {
  _id: string
  workspaceId: string
  provider: IssueTrackerProvider
  /** The provider's secret credential (Jira: API token). Stored
   * encrypted via `secretField.ts`; the schema setter wraps writes in
   * `encryptSecret()`. Reads come back as the `enc:v1:...` envelope —
   * `decryptIssueTrackerConnectionSecret()` is the only sanctioned
   * decryption seam. Absent for a tracker whose descriptor lists no secret
   * field (one that signs in through an app install). Whether a given
   * tracker needs one is checked by the application service against the
   * descriptor, not here, because the schema can't see the descriptor. */
  secret?: string
  /** Non-secret provider-specific config (Jira: `{ baseUrl, email }`).
   * `Mixed` so a new provider extends without a migration. */
  providerConfig?: Record<string, unknown>
  /** How a tracker that offers a choice signs in: through the app install
   * (`'app'`) or with the typed-in token in `secret` (`'token'`). Absent on
   * a connection made before the choice existed, and on a tracker with only
   * one way to sign in; the application service reads absent as the
   * tracker's default. */
  signIn?: SignInMethod
  /** When stage-1 connection validation last succeeded (base URL
   * reachable + credentials authenticate). Set by the connect route;
   * surfaced in the Integrations UI as "last checked". */
  lastValidatedAt?: Date
  createdAt: Date
  updatedAt: Date
}

const IssueTrackerConnectionSchema = new Schema<IIssueTrackerConnection>(
  {
    _id: { type: String, default: () => randomUUID() },
    workspaceId: WORKSPACE_ID_FIELD,
    provider: {
      type: String,
      required: true,
      validate: {
        validator: (v: string) => inboundProviderNames().includes(v),
        message: (props: { value: unknown }) => `unknown issue-tracker provider: ${String(props.value)}`,
      },
    },
    secret: {
      type: String,
      // Not required: a tracker that signs in through an app install stores
      // no secret. When one IS given it must not be empty — this floor
      // guards against a setter change silently persisting an empty secret
      // that would only surface later at decrypt.
      minlength: 1,
      // Setter encrypts on write; idempotent (re-saving an already-
      // encrypted envelope is a no-op) — same pattern as CiIntegration.
      set: (v: string) => encryptSecret(v) ?? '',
    },
    providerConfig: { type: Schema.Types.Mixed },
    signIn: { type: String, enum: ['app', 'token'] },
    lastValidatedAt: { type: Date },
  },
  { timestamps: true },
)

// One connection per (workspace, provider) — the operator connects a
// given tracker once per workspace; apps bind to it. A future "two Jira
// instances per workspace" ask becomes a clean schema extension (add a
// `name`, change uniqueness to `(workspaceId, provider, name)`), exactly
// like the CiIntegration note.
IssueTrackerConnectionSchema.index({ workspaceId: 1, provider: 1 }, { unique: true })

export const IssueTrackerConnection = mongoose.model<IIssueTrackerConnection>(
  'IssueTrackerConnection',
  IssueTrackerConnectionSchema,
)

/** Explicit decryption seam for the connection's secret credential. The
 * schema getter is intentionally NOT configured to auto-decrypt — a
 * stray `JSON.stringify` of the doc, an audit-log row, or a `.lean()`
 * projection would otherwise leak the plaintext token. Call this only
 * from the provider adapter at the moment it authenticates a request. */
export function decryptIssueTrackerConnectionSecret(envelope: string): string {
  const plain = decryptSecret(envelope)
  if (typeof plain !== 'string' || plain.length === 0) {
    throw new Error(
      '[issueTrackerConnection] secret decrypt returned empty plaintext — refusing to authenticate with an empty credential',
    )
  }
  return plain
}
