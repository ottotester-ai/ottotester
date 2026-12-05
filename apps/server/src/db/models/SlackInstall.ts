/**
 * SlackInstall — the workspace's binding to an OAuth-installed Slack
 * workspace (a Slack "team" in vendor parlance).
 *
 * One record per `(workspaceId, slackTeamId)` — the customer can connect
 * the same OttoTester workspace to multiple Slack workspaces (rare —
 * agency working with both an internal and a client Slack — but
 * supported by the data model from day one). The unique compound also
 * makes "reconnect after token rotation" a clean upsert path: a fresh
 * OAuth round-trip for the same team writes back into the existing row
 * rather than colliding on the index.
 *
 * **What this record answers:** "Which Slack workspace is this
 * OttoTester workspace authorized to post into, and with what bot
 * token?"
 *
 * **What it doesn't answer:** which Slack channels we actually post
 * to — that's `SlackIntegration` (per-channel rows referencing this
 * install).
 *
 * The `botToken` field is encrypted at rest via the existing
 * `secretField.ts` AES-256-GCM envelope pattern (same primitive
 * `CiIntegration.secret` and credential bearer fields use). Reads come
 * back as the encrypted envelope (`enc:v1:...`); `decryptSlackBotToken`
 * below is the only sanctioned decryption seam. The schema getter is
 * intentionally NOT configured to auto-decrypt so a stray
 * `JSON.stringify(doc)` (route response, audit log, defensive
 * `.lean()`) cannot leak plaintext.
 *
 * Layering: imported only by `domain/slack/installs/slackInstallRepository.ts`
 * per ADR 0008. Routes / application code go through the repository.
 */
import mongoose, { Schema, Document } from 'mongoose'
import { randomUUID } from 'crypto'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'
import { encryptSecret, decryptSecret } from '@server/infrastructure/crypto/secretField.js'

export interface ISlackInstall extends Document<string> {
  _id: string
  workspaceId: string
  /** Slack team (workspace) id — `team_id` returned by `oauth.v2.access`.
   * Stable across reinstalls of the same Slack workspace. */
  slackTeamId: string
  /** Human-readable team name (e.g. "Acme Corp"). Surfaced in the
   * UI's team header row. Refreshed on reinstall. */
  slackTeamName: string
  /** Team subdomain (e.g. "acme-corp") — the value before
   * `.slack.com` in the team URL. Optional because Slack's response
   * shape doesn't guarantee it on every install path; UI falls back to
   * an empty string. */
  slackTeamDomain?: string
  /** Bot user OAuth token (xoxb-...). Encrypted at rest; only
   * `decryptSlackBotToken` returns plaintext. NEVER projected into HTTP
   * responses — every list/detail route must omit this field. */
  botToken: string
  /** Slack user id for the bot itself (e.g. "U0LAN0Z89"). Used to
   * render the `/invite @ottotester` hint in the channel picker for
   * private channels the bot hasn't been added to yet, and to identify
   * "our own" messages in threading logic (Slice 3). */
  botUserId: string
  /** OAuth scopes the bot was granted, as returned by Slack. Comma-
   * separated in Slack's response; stored as an array here for
   * forward-compat with scope diffing (e.g. "the customer needs to
   * reinstall because scope X was added"). */
  scopes: string[]
  /** Userid of the OttoTester user who initiated the install. Surfaced
   * as "connected by <name>" in the steady-state team row. */
  installedBy: string
  /** Last operational error observed on this install (delivery failure,
   * deauthorization, etc.). Drives the "Broken" badge in the UI; the
   * presence of `lastError` + `lastErrorAt` means the next
   * test-message / event delivery should surface the recovery path. */
  lastError?: string
  lastErrorAt?: Date
  createdAt: Date
  updatedAt: Date
}

const SlackInstallSchema = new Schema<ISlackInstall>({
  _id: { type: String, default: () => randomUUID() },
  workspaceId: WORKSPACE_ID_FIELD,
  slackTeamId: { type: String, required: true, index: true },
  slackTeamName: { type: String, required: true },
  slackTeamDomain: { type: String },
  botToken: {
    type: String,
    required: true,
    // Setter encrypts on write; idempotent so a re-save of an
    // already-encrypted envelope (round-trip from findOne + save with
    // no token change) doesn't double-encrypt.
    set: (v: string) => encryptSecret(v) ?? '',
  },
  botUserId: { type: String, required: true },
  scopes: { type: [String], default: () => [] },
  installedBy: { type: String, required: true },
  lastError: { type: String },
  lastErrorAt: { type: Date },
}, { timestamps: true })

// One install per (workspace, Slack team) — the design's "many Slack
// workspaces per OttoTester workspace" supported by the per-team
// uniqueness rather than per-workspace. A reinstall for the same team
// upserts in place; a connect to a different team adds a fresh row.
SlackInstallSchema.index({ workspaceId: 1, slackTeamId: 1 }, { unique: true })

export const SlackInstall = mongoose.model<ISlackInstall>(
  'SlackInstall',
  SlackInstallSchema,
)

/** Explicit decryption seam for the bot token. The schema getter is
 * intentionally NOT configured to auto-decrypt — a stray
 * `JSON.stringify(doc)` (route response, audit log row capturing the
 * doc, defensive `.lean()` projection) would otherwise leak the
 * plaintext. Call this only from the Slack delivery layer at the moment
 * of an outbound API call. */
export function decryptSlackBotToken(envelope: string): string {
  const plain = decryptSecret(envelope)
  if (typeof plain !== 'string' || plain.length === 0) {
    throw new Error('[slackInstall] bot token decrypt returned empty plaintext — refusing to call Slack with empty token')
  }
  return plain
}
