/**
 * Slack composer for `run.regressed`.
 *
 * A regression is "a test that passed last run failed this run" — the
 * customer-facing wording matches the in-app + email renderers. The
 * headline emoji (🟡) distinguishes from the louder red 🔴 a fresh
 * failure uses so a Slack channel viewer can spot the difference at a
 * glance even before reading the line.
 */
import type { SlackComposer } from './types.js'

interface RunRegressedPayload {
  regressedCount?: number
  applicationName?: string
  variantName?: string
  workspaceName?: string
}

export const composeRunRegressedSlack: SlackComposer = (row, opts) => {
  const p = (row.payload ?? {}) as RunRegressedPayload
  const appName = p.applicationName ?? 'application'
  const variantName = p.variantName ?? 'variant'
  const workspaceName = p.workspaceName ?? 'workspace'
  const n = typeof p.regressedCount === 'number' ? p.regressedCount : 0

  const headline = `🟡 Regression detected in ${appName}`
  const summary = `${n} test${n === 1 ? '' : 's'} that passed last run failed this run.`

  const runUrl = row.runId
    ? `${opts.frontendUrl}/workspaces/${row.workspaceId}/variants/${row.variantId}/runs/${row.runId}`
    : `${opts.frontendUrl}/workspaces/${row.workspaceId}/results`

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
            text: { type: 'plain_text', text: 'View run', emoji: true },
            url: runUrl,
          },
        ],
      },
    ],
  }
}
