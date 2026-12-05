/**
 * slackInstallRepository — single import site for the `SlackInstall`
 * Mongoose model.
 *
 * Per ADR 0008's "Domain object isolation" rule, the SlackInstall
 * model is imported here and nowhere else; routes and application
 * code go through this module's public API. The repository also
 * owns the bot-token decryption seam (re-exported from the model) so
 * the only sanctioned plaintext path is a single function call.
 *
 * Reads return live Mongoose documents (not `.lean()`) because callers
 * occasionally mutate them (stamping `lastErrorAt`, updating
 * `lastError`). The collection sees single-digit rows per workspace —
 * lean projections aren't worth the complexity.
 *
 * Cascade ownership: deleting an install fans out to the
 * SlackIntegration rows that reference it. The fanout is owned by
 * `deleteWithCascade` below so the cascade rule lives next to the
 * resource whose deletion triggers it (mirroring how
 * `domain/workspaces/memberships/cascade.ts` owns its own cascades).
 */
import {
  SlackInstall,
  type ISlackInstall,
  decryptSlackBotToken,
} from '@server/db/models/SlackInstall.js'
import { SlackIntegration } from '@server/db/models/SlackIntegration.js'
import { SlackChannelRoutingRule } from '@server/db/models/SlackChannelRoutingRule.js'

export type { ISlackInstall }
export { decryptSlackBotToken }

// ── Reads ──────────────────────────────────────────────────────────────

/** Find a single install by id, scoped to a workspace. */
export async function findOneByIdInWorkspace(
  id: string,
  workspaceId: string,
): Promise<ISlackInstall | null> {
  return SlackInstall.findOne({ _id: id, workspaceId })
}

/** Find by `(workspaceId, slackTeamId)` — the unique compound. Used at
 * OAuth-callback time to detect "this Slack team is already connected
 * to this workspace — refresh the token in place" vs "create a fresh
 * install row". */
export async function findOneByWorkspaceAndTeam(
  workspaceId: string,
  slackTeamId: string,
): Promise<ISlackInstall | null> {
  return SlackInstall.findOne({ workspaceId, slackTeamId })
}

/** List installs in a workspace, sorted by createdAt for stable UI
 * order. Bot tokens are still present on the returned docs — caller
 * MUST strip them before returning to the frontend (see
 * `redactSlackInstall` below). */
export async function listByWorkspace(
  workspaceId: string,
): Promise<ISlackInstall[]> {
  return SlackInstall.find({ workspaceId }).sort({ createdAt: 1 })
}

// ── Writes ─────────────────────────────────────────────────────────────

export interface UpsertSlackInstallInput {
  workspaceId: string
  slackTeamId: string
  slackTeamName: string
  slackTeamDomain?: string
  /** Plaintext bot token — encrypted by the schema setter before
   * persisting. */
  botToken: string
  botUserId: string
  scopes: string[]
  installedBy: string
}

/** Upsert by `(workspaceId, slackTeamId)`. Used by the OAuth callback
 * — a reconnect to the same team rotates the token in place (same row
 * keeps its id, child SlackIntegration rows stay linked) while a
 * connect to a new team creates a fresh row. Returns the persisted
 * document. */
export async function upsertByWorkspaceAndTeam(
  input: UpsertSlackInstallInput,
): Promise<ISlackInstall> {
  const existing = await SlackInstall.findOne({
    workspaceId: input.workspaceId,
    slackTeamId: input.slackTeamId,
  })
  if (existing) {
    existing.slackTeamName = input.slackTeamName
    if (input.slackTeamDomain !== undefined) {
      existing.slackTeamDomain = input.slackTeamDomain
    }
    existing.botToken = input.botToken // setter encrypts
    existing.botUserId = input.botUserId
    existing.scopes = input.scopes
    existing.installedBy = input.installedBy
    // A successful reinstall implicitly clears the "broken" state.
    existing.lastError = undefined
    existing.lastErrorAt = undefined
    await existing.save()
    return existing
  }
  return SlackInstall.create(input)
}

/** Delete an install and cascade over its child integration rows AND
 * the routing rule rows under each of those integrations. Runs the
 * downstream deletes BEFORE the install delete so a mid-cascade crash
 * leaves orphan rows whose foreign key no longer matches a live row
 * (cleanable; the alternative — installs without their destination
 * rows — produces a confusing "0 channels" steady state the user
 * can't act on). Returns the number of rows cascaded at each tier so
 * the route response can surface the count.
 *
 * The routing rule cascade tier was added alongside the
 * `SlackChannelRoutingRule` collection. Importing the model
 * directly (rather than going through `domain/slack/routingRules/`)
 * here mirrors how this repo already reaches into `SlackIntegration`
 * directly for the channel cascade — both are downstream resources
 * the install's lifecycle owns. */
export async function deleteWithCascade(
  id: string,
  workspaceId: string,
): Promise<{
  deleted: boolean
  cascadedIntegrationRows: number
  cascadedRoutingRuleRows: number
}> {
  // Read the integration ids before cascade so the routing-rule
  // cascade can target them via $in. One round-trip per tier; the
  // collection sees single-digit rows per install in v1 deployments.
  const integrations = await SlackIntegration.find(
    { workspaceId, slackInstallId: id },
    { _id: 1 },
  ).lean<Array<{ _id: string }>>()
  const integrationIds = integrations.map((i) => String(i._id))
  const routingResult = integrationIds.length
    ? await SlackChannelRoutingRule.deleteMany({
        workspaceId,
        integrationId: { $in: integrationIds },
      })
    : { deletedCount: 0 }
  const integrationsResult = await SlackIntegration.deleteMany({
    workspaceId,
    slackInstallId: id,
  })
  const installResult = await SlackInstall.deleteOne({ _id: id, workspaceId })
  return {
    deleted: (installResult.deletedCount ?? 0) > 0,
    cascadedIntegrationRows: integrationsResult.deletedCount ?? 0,
    cascadedRoutingRuleRows: routingResult.deletedCount ?? 0,
  }
}

/** Stamp `lastError` + `lastErrorAt` on an install when the bot token
 * gets rejected by Slack (deauthorization, account_inactive, etc.).
 * Best-effort — the calling delivery path should not fail if this
 * stamp doesn't land. */
export async function markBroken(
  id: string,
  errorMessage: string,
): Promise<void> {
  await SlackInstall.updateOne(
    { _id: id },
    { $set: { lastError: errorMessage, lastErrorAt: new Date() } },
  )
}

// ── Sanitization helpers ───────────────────────────────────────────────

/** Shape returned to the frontend — the bot token is stripped. Every
 * route returning install data MUST go through this helper so a future
 * accidentally-broad projection can't leak the plaintext token (or its
 * encrypted envelope; the envelope is opaque ciphertext but there's no
 * benefit to exposing it). */
export interface RedactedSlackInstall {
  _id: string
  workspaceId: string
  slackTeamId: string
  slackTeamName: string
  slackTeamDomain?: string
  botUserId: string
  scopes: string[]
  installedBy: string
  lastError?: string
  lastErrorAt?: Date
  createdAt: Date
  updatedAt: Date
}

export function redactSlackInstall(doc: ISlackInstall): RedactedSlackInstall {
  return {
    _id: doc._id,
    workspaceId: doc.workspaceId,
    slackTeamId: doc.slackTeamId,
    slackTeamName: doc.slackTeamName,
    slackTeamDomain: doc.slackTeamDomain,
    botUserId: doc.botUserId,
    scopes: doc.scopes,
    installedBy: doc.installedBy,
    lastError: doc.lastError,
    lastErrorAt: doc.lastErrorAt,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  }
}
