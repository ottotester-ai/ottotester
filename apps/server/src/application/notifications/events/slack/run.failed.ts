/**
 * Slack composer for `run.failed`.
 *
 * Headline framing matches the in-app renderer + email subject so a
 * recipient seeing all three transports doesn't read three different
 * descriptions of the same event. The summary line is concise; Block
 * Kit messages get truncated aggressively on mobile, so the meaningful
 * detail ("3 of 12 tests failed") lives in the first line.
 */
import type { SlackComposer } from './types.js'
import { generationFailedSentence, setupFailedSentence } from '@ottotester/shared-types'

interface RunFailedPayload {
  failedCount?: number
  totalCount?: number
  setupFailedCount?: number
  /** Tests the generator could not write. They did not run, so the counts leave them out. */
  generationFailedCount?: number
  errorMessage?: string
  applicationName?: string
  variantName?: string
  workspaceName?: string
}

export const composeRunFailedSlack: SlackComposer = (row, opts) => {
  const p = (row.payload ?? {}) as RunFailedPayload
  const appName = p.applicationName ?? 'application'
  const variantName = p.variantName ?? 'variant'
  const workspaceName = p.workspaceName ?? 'workspace'

  let headline: string
  let summary: string
  if (p.errorMessage) {
    headline = `🔴 Test run crashed in ${appName}`
    summary = p.errorMessage.length > 200
      ? p.errorMessage.slice(0, 197) + '…'
      : p.errorMessage
  } else {
    const failed = typeof p.failedCount === 'number' ? p.failedCount : 0
    const total = typeof p.totalCount === 'number' ? p.totalCount : 0
    headline = `🔴 Test run failed in ${appName}`
    const counts = total > 0
      ? `${failed} of ${total} tests failed in this run.`
      : `${failed} test${failed === 1 ? '' : 's'} failed in this run.`
    const setup = setupFailedSentence(p.setupFailedCount)
    summary = !setup ? counts : failed > 0 ? `${counts} ${setup}` : setup
  }
  // Said after the crash reason too: a run that crashed may already have
  // lost tests that were never written.
  const notWritten = generationFailedSentence(p.generationFailedCount)
  if (notWritten) summary = `${summary}${/[.!?…]$/.test(summary) ? '' : '.'} ${notWritten}`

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
            style: 'danger',
          },
        ],
      },
    ],
  }
}
