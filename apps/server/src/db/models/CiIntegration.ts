/**
 * CiIntegration — the workspace's binding to an external CI/CD
 * receiver (design in ADR 0015 § outbound delivery).
 *
 * One record per `(workspaceId, provider)` — the customer registers
 * once per provider per workspace; the Settings UI surfaces them
 * (Phase A2) for visibility + revocation.
 *
 * **What this record answers:** "When a run in this workspace
 * reaches terminal state, where do we send the result and how do
 * we sign it?"
 *
 * **What it doesn't answer:** how a customer's CI calls our trigger
 * endpoint (`POST /api/v1/runs`) — that uses the existing PAT system
 * directly, no CiIntegration record needed.
 *
 * For the generic 'webhook' provider, the record carries `callbackUrl`
 * (where to POST) + `secret` (HMAC signing key). Managed-provider
 * variants (`github`, `gitlab`, `azureDevops`) will, in Phase B/C,
 * additionally carry provider-specific OAuth tokens / app installation
 * ids. The schema accepts those as `Mixed` `providerConfig` today so
 * Phase B can extend without a migration.
 *
 * Secret rotation is deferred to A2 — single secret in A1; rotate =
 * delete + recreate. The CiIntegration record's `secret` is encrypted
 * at rest via the existing `secretField.ts` getter/setter pattern
 * shared with credential bearer fields. The encrypted envelope reads
 * back as plaintext only via the explicit `decrypt*` helper exported
 * here — the schema getter is configured NOT to auto-decrypt so a
 * stray serialization (JSON response, audit log row) doesn't leak.
 */
import mongoose, { Schema, Document } from 'mongoose'
import { randomUUID } from 'crypto'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'
import { encryptSecret, decryptSecret } from '@server/infrastructure/crypto/secretField.js'

export const CI_INTEGRATION_PROVIDERS = ['webhook', 'github', 'gitlab', 'azureDevops'] as const
export type CiIntegrationProvider = (typeof CI_INTEGRATION_PROVIDERS)[number]

/** Shape of `providerConfig` for a `provider: 'github'` integration.
 * Stored in the Mixed `providerConfig` field — no
 * migration; the field was earmarked for exactly this. */
export interface GitHubProviderConfig {
  /** GitHub App installation id — the credential anchor. Slice 2
   * mints short-lived installation tokens from it to post Check Runs. */
  installationId: number
  /** The GitHub account (org or user) the App is installed on —
   * surfaced in the Integrations UI. Optional: GitHub's post-install
   * redirect carries only the installation id, so this is backfilled
   * later (Slice 2, which calls the GitHub API to mint tokens). */
  accountLogin?: string
}

/** Per-integration delivery preferences. Kept flat + small so adding
 * a new toggle is a schema additive change rather than a sub-document
 * migration. */
export interface ICiIntegrationPreferences {
  /** When true, the dispatcher fires a `run.started` webhook in
   * addition to the terminal-state events. Default false — most
   * customers want the terminal signal only, but enterprise CI
   * surfaces that render "running" badges benefit from the early
   * heads-up. */
  fireStartedEvent?: boolean
}

export interface ICiIntegration extends Document<string> {
  _id: string
  workspaceId: string
  provider: CiIntegrationProvider
  /** Where the generic webhook POSTs land. Required for the
   * `'webhook'` provider; ignored for managed-provider variants
   * (`github` / `gitlab` / `azureDevops`) which use their own SDKs'
   * endpoints. Validated at API write time, not at the schema layer,
   * so the error message can be channel-specific. */
  callbackUrl?: string
  /** HMAC-SHA256 signing key for the generic `'webhook'` provider —
   * absent on managed-provider integrations (`github` etc.), which
   * authenticate via their own SDKs (a GitHub App installation token,
   * not our HMAC). Stored encrypted via `secretField.ts`; the schema
   * setter wraps writes in `encryptSecret()`. Reads come back as the
   * encrypted envelope (`enc:v1:...`); `decryptCiIntegrationSecret()`
   * below is the only sanctioned decryption seam. */
  secret?: string
  preferences?: ICiIntegrationPreferences
  /** Provider-specific config (managed-provider OAuth tokens, app
   * installation ids, etc.). Schema-level `Mixed` so Phase B can
   * extend per-provider without a migration. Encrypted secrets within
   * this blob (e.g. an OAuth refresh token) are channel-handled at
   * the application layer — not auto-encrypted by the schema. */
  providerConfig?: Record<string, unknown>
  /** Audit field — when a dispatched webhook last touched this
   * integration. Set by the dispatcher on successful delivery (or
   * dead-letter). Useful for "is this integration still active?" in
   * the Settings UI. */
  lastUsedAt?: Date
  createdAt: Date
  updatedAt: Date
}

const PreferencesSchema = new Schema<ICiIntegrationPreferences>({
  fireStartedEvent: { type: Boolean, default: false },
}, { _id: false })

const CiIntegrationSchema = new Schema<ICiIntegration>({
  _id: { type: String, default: () => randomUUID() },
  workspaceId: WORKSPACE_ID_FIELD,
  provider: {
    type: String,
    enum: CI_INTEGRATION_PROVIDERS as unknown as string[],
    required: true,
  },
  callbackUrl: { type: String },
  secret: {
    type: String,
    // Required only for the generic 'webhook' provider — that's the
    // HMAC key it signs outbound payloads with. Managed providers
    // (github/gitlab/azureDevops) authenticate via their own SDKs
    // and carry no HMAC secret, so the field is absent for them.
    required: function (this: ICiIntegration) {
      return this.provider === 'webhook'
    },
    // Setter encrypts on write; idempotent so re-saving an
    // already-encrypted envelope (e.g. after a `findOne()` + `.save()`
    // round-trip with no secret change) doesn't re-encrypt.
    set: (v: string) => encryptSecret(v) ?? '',
  },
  preferences: { type: PreferencesSchema, default: () => ({ fireStartedEvent: false }) },
  providerConfig: { type: Schema.Types.Mixed },
  lastUsedAt: { type: Date },
}, { timestamps: true })

// One integration per (workspace, provider) — matches the A1 design
// decision (no `name` field; provider IS the identifier). A future
// "I want two webhooks per workspace" customer ask becomes a clean
// schema extension (add `name`, change uniqueness to
// `(workspaceId, provider, name)`).
CiIntegrationSchema.index({ workspaceId: 1, provider: 1 }, { unique: true })

export const CiIntegration = mongoose.model<ICiIntegration>('CiIntegration', CiIntegrationSchema)

/** Explicit decryption seam for the integration's HMAC secret. The
 * schema getter is intentionally NOT configured to auto-decrypt — a
 * stray JSON.stringify of the document, an audit-log row capturing
 * the doc, or a defensive `.lean()` projection would otherwise leak
 * the plaintext. Call this only from the webhook-delivery layer
 * (`application/ci/webhookDelivery.ts`) at the moment of signing. */
export function decryptCiIntegrationSecret(envelope: string): string {
  const plain = decryptSecret(envelope)
  if (typeof plain !== 'string' || plain.length === 0) {
    throw new Error('[ciIntegration] secret decrypt returned empty plaintext — refusing to sign with empty key')
  }
  return plain
}
