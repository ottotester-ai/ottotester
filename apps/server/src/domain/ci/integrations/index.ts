/**
 * ciIntegrationRepository — single import site for the `CiIntegration`
 * Mongoose model.
 *
 * Encapsulates CRUD + the workspace-scope-aware lookup helpers
 * consumed by:
 *   - the trigger hook (`application/ci/triggerHook.ts`) that fans
 *     out a terminal-state event to every integration in the run's
 *     workspace
 *   - the webhook-delivery layer (`application/ci/webhookDelivery.ts`)
 *     for decrypting the HMAC secret at signing time
 *   - the CRUD routes (`routes/ciIntegrations.ts`) that surface a
 *     redacted view in HTTP responses
 *
 * Reads return live Mongoose documents (not `.lean()`) because callers
 * frequently mutate them (e.g. stamping `lastUsedAt` after delivery).
 * `.lean()` projections aren't worth the complexity at the volumes
 * this collection sees (single-digit rows per workspace).
 */
import { randomBytes } from 'crypto'
import {
  CiIntegration,
  type ICiIntegration,
  type CiIntegrationProvider,
  type GitHubProviderConfig,
  decryptCiIntegrationSecret,
} from '@server/db/models/CiIntegration.js'

export type { ICiIntegration, CiIntegrationProvider, GitHubProviderConfig }
export { decryptCiIntegrationSecret }

// ── Reads ──────────────────────────────────────────────────────────────

/** Find a single integration by id, scoped to a workspace. Used by
 * the route's PUT/DELETE handlers + by tests. */
export async function findOneByIdInWorkspace(
  id: string,
  workspaceId: string,
): Promise<ICiIntegration | null> {
  return CiIntegration.findOne({ _id: id, workspaceId })
}

/** Find by `(workspaceId, provider)` — the unique compound. Used at
 * trigger time to look up the integration to fan out to, and at write
 * time to detect "already exists" before creating a duplicate. */
export async function findOneByWorkspaceAndProvider(
  workspaceId: string,
  provider: CiIntegrationProvider,
): Promise<ICiIntegration | null> {
  return CiIntegration.findOne({ workspaceId, provider })
}

/** List integrations in a workspace, sorted by createdAt for stable
 * UI order. Returns live docs because callers (routes) need to
 * project channel fields + redact secrets. */
export async function listByWorkspace(workspaceId: string): Promise<ICiIntegration[]> {
  return CiIntegration.find({ workspaceId }).sort({ createdAt: 1 })
}

// ── Writes ─────────────────────────────────────────────────────────────

/** Input for `create`. The `secret` is plaintext on the way in; the
 * schema setter encrypts before persisting.
 *
 * No `providerConfig`: it holds a GitHub App install id, which mints
 * tokens for that install's repositories, so only
 * `upsertGitHubInstallation` writes it, from the install callback. */
export interface CreateCiIntegrationInput {
  workspaceId: string
  provider: CiIntegrationProvider
  callbackUrl?: string
  secret: string
  preferences?: { fireStartedEvent?: boolean }
}

/** Create a connection from the named fields only. Built field by field
 * rather than passing `input` on, so a caller that slips in anything
 * else (`providerConfig` above all) writes nothing extra. */
export async function create(input: CreateCiIntegrationInput): Promise<ICiIntegration> {
  return CiIntegration.create({
    workspaceId: input.workspaceId,
    provider: input.provider,
    callbackUrl: input.callbackUrl,
    secret: input.secret,
    preferences: input.preferences,
  })
}

/** Update a single integration scoped to a workspace. Returns the
 * updated doc (or null if not found). The schema's setter ensures
 * a fresh `secret` value is encrypted before persisting. Only the
 * fields named below are written; `providerConfig` never is (see
 * `CreateCiIntegrationInput`). */
export async function updateOneByIdInWorkspace(
  id: string,
  workspaceId: string,
  patch: Partial<CreateCiIntegrationInput>,
): Promise<ICiIntegration | null> {
  // Use `.findOne` + `.save()` so the setter for `secret` fires (which
  // `findOneAndUpdate` with `$set` would bypass — Mongoose's setter
  // semantics only apply to `.save()`-style writes).
  const doc = await CiIntegration.findOne({ _id: id, workspaceId })
  if (!doc) return null
  if (patch.callbackUrl !== undefined) doc.callbackUrl = patch.callbackUrl
  if (patch.secret !== undefined) doc.secret = patch.secret // setter encrypts
  if (patch.preferences !== undefined) doc.preferences = patch.preferences
  // `provider` is intentionally NOT patchable — changing it would
  // collide with the unique compound and conceptually invalidate the
  // secret too. Re-create the integration if the provider changes.
  await doc.save()
  return doc
}

/** Hard-delete an integration scoped to a workspace. No soft-delete
 * lifecycle for these — they're trust-boundary credentials and
 * "delete means delete." Any in-flight webhook outbox rows that
 * reference the deleted integration still resolve via the snapshot
 * `callbackUrl` they captured at enqueue time, so deletion doesn't
 * strand them mid-retry.
 *
 * Also hard-deletes TriggerRules bound to this integration:
 * a rule without a live integration cannot resolve a
 * workspace at webhook receipt time and can never fire. */
export async function deleteOneByIdInWorkspace(
  id: string,
  workspaceId: string,
): Promise<boolean> {
  const r = await CiIntegration.deleteOne({ _id: id, workspaceId })
  const deleted = (r.deletedCount ?? 0) > 0
  if (deleted) {
    // Cascade trigger rules — lazy import to avoid circular dependency.
    const { cascadeIntegrationDelete } = await import('@server/domain/triggerRules/triggerRuleRepository.js')
    await cascadeIntegrationDelete(id).catch((err) => {
      console.warn('[ciIntegrationsRepo] cascadeIntegrationDelete(%s) failed:', id, err)
    })
  }
  return deleted
}

/** Stamp `lastUsedAt = now`. Called by the webhook dispatcher on
 * successful delivery (best-effort; failure is non-fatal). */
export async function touchLastUsedAt(id: string): Promise<void> {
  await CiIntegration.updateOne({ _id: id }, { $set: { lastUsedAt: new Date() } })
}

// ── GitHub App integration ─────────────────────────────────────────────

/** Create or update the workspace's GitHub integration with a fresh
 * App installation. Called by the install-setup callback once GitHub
 * redirects back with an `installation_id`.
 *
 * `(workspaceId, 'github')` is unique, so a re-connect (uninstall →
 * reinstall, or connecting to a different GitHub account) overwrites
 * the stored installation in place rather than colliding on the
 * unique index. The row carries no HMAC `secret` — a GitHub
 * integration authenticates via the App installation token, not our
 * webhook HMAC (`secret` is schema-required only for `provider:
 * 'webhook'`).
 *
 * The only writer of an install id, and the install id mints tokens for
 * the install's repositories, so it refuses an install already connected
 * to another workspace (`GitHubInstallationTakenError`). A re-connect of
 * the install this workspace already has passes. The check sits here
 * rather than in the callback so no caller can skip it.
 *
 * Not airtight on its own: an install connected nowhere yet is accepted
 * from whoever presents its id first, and two connects racing on one id
 * can both pass. Confirming with GitHub that the person can reach the
 * install closes both. */
export async function upsertGitHubInstallation(
  workspaceId: string,
  config: GitHubProviderConfig,
): Promise<ICiIntegration> {
  // Matched as the number the callback parses and as its string: before
  // the API stopped taking `providerConfig`, a row could hold the same id
  // either way, and token minting accepts both.
  const boundElsewhere = await CiIntegration.exists({
    provider: 'github',
    'providerConfig.installationId': { $in: [config.installationId, String(config.installationId)] },
    workspaceId: { $ne: workspaceId },
  })
  if (boundElsewhere) throw new GitHubInstallationTakenError()
  const providerConfig: GitHubProviderConfig = {
    installationId: config.installationId,
    ...(config.accountLogin ? { accountLogin: config.accountLogin } : {}),
  }
  const existing = await CiIntegration.findOne({ workspaceId, provider: 'github' })
  if (existing) {
    existing.providerConfig = { ...providerConfig }
    // `providerConfig` is a Mixed field — Mongoose can't auto-detect
    // mutations to it, so flag it dirty explicitly before saving.
    existing.markModified('providerConfig')
    await existing.save()
    return existing
  }
  return CiIntegration.create({
    workspaceId,
    provider: 'github',
    providerConfig: { ...providerConfig },
  })
}

/** A connect refused because the GitHub install is already connected to
 * another workspace. Matched by `name` in the callback, as other typed
 * refusals are, so a test that replaces this module keeps the rest of
 * its errors on the generic path. */
export class GitHubInstallationTakenError extends Error {
  constructor() {
    super('This GitHub install is already connected to another workspace.')
    this.name = 'GitHubInstallationTakenError'
  }
}

/** Find the integration record that owns a given GitHub App installation.
 * Used by the installation-details read endpoint to verify that the
 * caller's workspace actually owns the installation they are querying
 * (defense-in-depth workspace scoping). Returns null if no
 * workspace has registered that installation. */
export async function findByGitHubInstallationId(
  installationId: number,
): Promise<ICiIntegration | null> {
  return CiIntegration.findOne({
    provider: 'github',
    'providerConfig.installationId': installationId,
  })
}

/** Remove every GitHub integration bound to a given App installation.
 * Called by the webhook receiver on an `installation` `deleted` event
 * (the customer uninstalled the App). Cross-workspace by design — if
 * two workspaces connected the same installation, uninstalling clears
 * both. Returns the number of rows removed. */
export async function deleteByGitHubInstallationId(
  installationId: number,
): Promise<number> {
  const r = await CiIntegration.deleteMany({
    provider: 'github',
    'providerConfig.installationId': installationId,
  })
  return r.deletedCount ?? 0
}

// ── Secret generation + rotation ───────────────────────────────────────

/** Generate a fresh URL-safe random secret suitable as an HMAC key.
 * 32 bytes of entropy → 256 bits, matching the AES-256 key length
 * used elsewhere in this project. base64url so the customer can paste
 * it into config / env without escaping. */
export function generateSecret(): string {
  return randomBytes(32).toString('base64url')
}

/** Rotate the integration's HMAC secret. Generates a fresh value
 * (32 bytes base64url), replaces the stored encrypted envelope via
 * the schema setter, returns the new PLAINTEXT secret so the caller
 * can surface it in the response body — the customer's only chance
 * to see it.
 *
 * Single-endpoint rotation: WE replace the secret immediately. The
 * customer is responsible for receiver-side cutover (add the new
 * secret to their verifier alongside the old, then remove the old
 * once we start signing with the new). Matches the GitHub / AWS /
 * Twilio rotation pattern. Server-side dual-signing overlap is a
 * future enhancement — file a follow-up if customer demand
 * surfaces. */
export async function rotateSecret(
  id: string,
  workspaceId: string,
): Promise<{ doc: ICiIntegration; plaintextSecret: string } | null> {
  const doc = await CiIntegration.findOne({ _id: id, workspaceId })
  if (!doc) return null
  const plaintextSecret = generateSecret()
  doc.secret = plaintextSecret  // schema setter encrypts
  await doc.save()
  return { doc, plaintextSecret }
}
