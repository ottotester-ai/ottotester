/**
 * Slack composer for `schedule.dispatch_failed`.
 *
 * Distinct from `run.failed` — this fires when the scheduler tried to
 * KICK OFF a run and the dispatch itself errored (variant missing,
 * template broken, etc.), not when a dispatched run executed and
 * produced failures. The ⚠️ headline reflects an infrastructure-side
 * problem the team can act on (re-enable schedule, fix template,
 * restore variant).
 */
import type { SlackComposer } from './types.js'

interface DispatchFailedPayload {
  scheduleName?: string
  errorMessage?: string
  applicationName?: string
  variantName?: string
  workspaceName?: string
}

export const composeScheduleDispatchFailedSlack: SlackComposer = (row, opts) => {
  const p = (row.payload ?? {}) as DispatchFailedPayload
  const appName = p.applicationName ?? 'application'
  const variantName = p.variantName ?? 'variant'
  const workspaceName = p.workspaceName ?? 'workspace'
  const name = p.scheduleName ? ` "${p.scheduleName}"` : ''

  const headline = `⚠️ Scheduled run${name} failed to dispatch`
  const summary = p.errorMessage
    ? (p.errorMessage.length > 200 ? p.errorMessage.slice(0, 197) + '…' : p.errorMessage)
    : "The scheduler couldn't kick off the scheduled run."

  // No dedicated schedules detail page yet — link to the workspace's
  // results page like the in-app + email renderers do.
  const detailUrl = `${opts.frontendUrl}/workspaces/${row.workspaceId}/results`

  return {
    text: `${headline} — ${summary}`,
    blocks: [
      {
        type: 'header',
        text: { type: 'plain_text', text: headline, emoji: true },
      },
      {
        type: 'context',
        elements: [
          {
            type: 'mrkdwn',
            text: `*Workspace:* ${workspaceName}  •  *Application:* ${appName}  •  *Variant:* ${variantName}`,
          },
        ],
      },
      {
        type: 'section',
        text: { type: 'mrkdwn', text: summary },
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Open results', emoji: true },
            url: detailUrl,
          },
        ],
      },
    ],
  }
}
