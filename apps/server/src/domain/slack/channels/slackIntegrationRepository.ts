/**
 * slackIntegrationRepository — single import site for the
 * `SlackIntegration` Mongoose model.
 *
 * Per ADR 0008's "Domain object isolation" rule, the SlackIntegration
 * model is imported here and nowhere else. Routes and application
 * code (test-message dispatch, future event-driven delivery) go
 * through this module's public API.
 *
 * Reads return live Mongoose documents because callers stamp
 * `lastDeliveryAt` / `lastDeliveryStatus` after dispatching. The
 * collection sees a few rows per workspace — lean projections aren't
 * worth the complexity.
 *
 * The cascade on parent-install delete is owned by
 * `domain/slack/installs/slackInstallRepository.deleteWithCascade` —
 * NOT here, so the cascade rule lives next to the resource whose
 * deletion triggers it.
 */
import {
  SlackIntegration,
  type ISlackIntegration,
  type SlackDeliveryStatus,
} from '@server/db/models/SlackIntegration.js'

export type { ISlackIntegration, SlackDeliveryStatus }

// ── Reads ──────────────────────────────────────────────────────────────

/** Find by id, scoped to a workspace. Used by the per-row routes
 * (test-message, delete, future edit-subscriptions). */
export async function findOneByIdInWorkspace(
  id: string,
  workspaceId: string,
): Promise<ISlackIntegration | null> {
  return SlackIntegration.findOne({ _id: id, workspaceId })
}

/** Find by `(slackInstallId, channelId)` — the unique compound. Used
 * by the create path to detect "already added" before issuing a write
 * that would otherwise 11000 on the unique index. */
export async function findOneByInstallAndChannel(
  slackInstallId: string,
  channelId: string,
): Promise<ISlackIntegration | null> {
  return SlackIntegration.findOne({ slackInstallId, channelId })
}

/** List integrations in a workspace, sorted by createdAt. Used by the
 * steady-state UI. */
export async function listByWorkspace(
  workspaceId: string,
): Promise<ISlackIntegration[]> {
  return SlackIntegration.find({ workspaceId }).sort({ createdAt: 1 })
}

/** List integrations for one install. Used by the picker UI to surface
 * the "Added" badge on already-added channels and to render the count
 * in the install's team header. */
export async function listByInstall(
  slackInstallId: string,
): Promise<ISlackIntegration[]> {
  return SlackIntegration.find({ slackInstallId }).sort({ createdAt: 1 })
}

// ── Writes ─────────────────────────────────────────────────────────────

export interface CreateSlackIntegrationInput {
  workspaceId: string
  slackInstallId: string
  channelId: string
  channelName: string
  channelIsPrivate: boolean
  addedBy: string
}

export async function create(
  input: CreateSlackIntegrationInput,
): Promise<ISlackIntegration> {
  return SlackIntegration.create(input)
}

/** Find-or-create a SlackIntegration row for `(install, channelId)`.
 * Used by the App-binding fan-out path so a customer who
 * picked their app's default channel via the per-app Slack binding
 * doesn't ALSO have to add the channel to the workspace-tier
 * Notifications matrix — the integration row materializes
 * automatically the first time the dispatcher tries to post.
 *
 * The unique compound `(slackInstallId, channelId)` index makes the
 * lookup deterministic; on the race between two concurrent
 * dispatches we catch the 11000 and re-read. `channelName` /
 * `channelIsPrivate` are best-effort captured from the caller (which
 * already fetched them when listing the install's channels for the
 * picker); on the auto-register path with no live channel metadata
 * the caller passes empty / false and the steady-state UI label
 * refreshes opportunistically on the next channel-list fetch. */
export async function ensureForChannel(input: {
  workspaceId: string
  slackInstallId: string
  channelId: string
  channelName: string
  channelIsPrivate: boolean
  addedBy: string
}): Promise<ISlackIntegration> {
  const existing = await SlackIntegration.findOne({
    slackInstallId: input.slackInstallId,
    channelId: input.channelId,
  })
  if (existing) return existing
  try {
    return await SlackIntegration.create(input)
  } catch (err) {
    // Race window: another caller created the row between our find
    // and our create. Re-read and return — the unique index made
    // this the only safe failure mode.
    if ((err as { code?: number })?.code === 11000) {
      const raceWinner = await SlackIntegration.findOne({
        slackInstallId: input.slackInstallId,
        channelId: input.channelId,
      })
      if (raceWinner) return raceWinner
    }
    throw err
  }
}

/** Delete by id, scoped to a workspace. Returns true when a row was
 * removed (so route handlers can 404 a stale id rather than reporting
 * a false-positive 200). */
export async function deleteOneByIdInWorkspace(
  id: string,
  workspaceId: string,
): Promise<boolean> {
  const r = await SlackIntegration.deleteOne({ _id: id, workspaceId })
  return (r.deletedCount ?? 0) > 0
}

/** Stamp the post-delivery diagnostic fields. Called by the
 * test-message route on success or failure; the event-driven
 * delivery uses the same path. `status='broken'` + a Slack
 * `error_description` surface the failure verbatim to the operator.
 *
 * On success, the prior `lastError` is `$unset` so the steady-state
 * badge returns to "Healthy" after the operator fixes the channel-
 * side problem (e.g. ran `/invite @ottotester`). On failure, the
 * error string is recorded so the UI can surface Slack's own
 * remediation reason verbatim. */
export async function recordDelivery(
  id: string,
  status: SlackDeliveryStatus,
  error?: string,
): Promise<void> {
  if (status === 'success') {
    await SlackIntegration.updateOne(
      { _id: id },
      {
        $set: { lastDeliveryAt: new Date(), lastDeliveryStatus: 'success' },
        $unset: { lastError: '' },
      },
    )
  } else {
    await SlackIntegration.updateOne(
      { _id: id },
      {
        $set: {
          lastDeliveryAt: new Date(),
          lastDeliveryStatus: 'broken',
          lastError: error ?? 'unknown error',
        },
      },
    )
  }
}
