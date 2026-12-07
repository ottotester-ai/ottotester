/**
 * Workspace-scoped Slack channel listing — single source of truth
 * for "which Slack channels does this workspace's install expose to
 * us, and what's the bot's visibility into them?"
 *
 * Extracted out of `routes/applications.ts` so both:
 *   - The per-app Integrations tab's PATCH validator (which checks
 *     that a chosen `slack.defaultChannelId` is visible to the bot),
 *   - The per-variant Notifications PATCH validator (same check for
 *     `notificationOverrides[i].channelId`),
 *
 * resolve channel visibility via one code path. Drift between the two
 * surfaces would mean a customer could PATCH an override that the
 * fan-out can never deliver, with no UI warning.
 *
 * Layering: `application/notifications/` — orchestration that reads
 * from `domain/slack/installs` (encrypted bot token) and calls into
 * the Slack SDK at `infrastructure/slack/slackClient`. Pure
 * infrastructure can't import from domain, so this module sits at
 * application.
 */
import * as slackInstallsRepo from '@server/domain/slack/installs/index.js'
import {
  listConversations,
  type SlackChannelSummary,
} from '@server/infrastructure/slack/slackClient.js'

/** Picker option matching the wire shape on `AppIntegrationsResponse`
 * (frontend's `AppIntegrationsSlackChannel`) so both routes can
 * surface the same JSON to the UI without a translation step. */
export interface WorkspaceSlackChannelOption {
  id: string
  name: string
  isPrivate: boolean
}

export type WorkspaceSlackChannelsResult =
  | { connected: false }
  | {
      connected: true
      installId: string
      teamName: string
      channels: WorkspaceSlackChannelOption[]
      /** Set when the install exists but the channel-list fetch
       * failed (Slack-side outage, deauthorization, etc.). Callers
       * decide whether to fail the request or degrade. */
      error?: string
    }

/** List the workspace's Slack install's bot-visible channels.
 * Mirrors the filtering the existing `/slack/installs/:installId/channels`
 * route applies (public channels always; private only when the bot is
 * a member) so the picker option set on every consuming UI is the
 * same. Never throws — Slack-side failures are reported on the
 * returned shape as `error`. */
export async function listWorkspaceSlackChannels(
  workspaceId: string,
): Promise<WorkspaceSlackChannelsResult> {
  const installs = await slackInstallsRepo.listByWorkspace(workspaceId)
  // Exactly one Slack install per workspace is a locked design
  // rule. Picking the
  // first row here is correct even when a future reshape relaxes
  // that to multi-install — the binding still picks ONE.
  const install = installs[0]
  if (!install) return { connected: false }
  try {
    const token = slackInstallsRepo.decryptSlackBotToken(install.botToken)
    const raw = await listConversations(token)
    const channels: WorkspaceSlackChannelOption[] = raw
      .filter((c: SlackChannelSummary) => !c.is_private || c.is_member)
      .map((c: SlackChannelSummary) => ({
        id: c.id,
        name: c.name,
        isPrivate: c.is_private,
      }))
    return {
      connected: true,
      installId: install._id,
      teamName: install.slackTeamName,
      channels,
    }
  } catch (err) {
    const slackError = (err as { data?: { error?: string } } | undefined)?.data?.error
    console.warn(
      '[workspaceSlackChannels] list failed for workspace %s install %s:', workspaceId, install._id,
      err,
    )
    return {
      connected: true,
      installId: install._id,
      teamName: install.slackTeamName,
      channels: [],
      error: slackError
        ? `Unable to fetch Slack channels (${slackError}). Try again in a moment.`
        : 'Unable to fetch Slack channels. Try again in a moment.',
    }
  }
}
