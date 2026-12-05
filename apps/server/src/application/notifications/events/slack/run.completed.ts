/**
 * Slack composer for `run.completed`.
 *
 * This is the "every passing run" signal — opt-in by default off in
 * the eligibility catalog so customers consciously turn it on per
 * (app, variant) when they want it. The framing matches the in-app
 * renderer: pass/fail/total counts, ✅ headline.
 */
import { generationFailedSentence, setupFailedSentence } from '@ottotester/shared-types'
import type { SlackComposer } from './types.js'

interface RunCompletedPayload {
  passedCount?: number
  failedCount?: number
  skippedCount?: number
  totalCount?: number
  /** Sign-in or setup steps that failed. The counts leave them out. */
  setupFailedCount?: number
  /** Tests the generator could not write. They did not run, so the counts leave them out. */
  generationFailedCount?: number
  applicationName?: string
  variantName?: string
  workspaceName?: string
}

export const composeRunCompletedSlack: SlackComposer = (row, opts) => {
  const p = (row.payload ?? {}) as RunCompletedPayload
  const appName = p.applicationName ?? 'application'
  const variantName = p.variantName ?? 'variant'
  const workspaceName = p.workspaceName ?? 'workspace'
  const passed = typeof p.passedCount === 'number' ? p.passedCount : 0
  const failed = typeof p.failedCount === 'number' ? p.failedCount : 0
  const total = typeof p.totalCount === 'number' ? p.totalCount : 0

  const headline = `✅ Run completed in ${appName}`
  const counts = total > 0
    ? `${passed} passed, ${failed} failed of ${total} tests.`
    : `Run finished with no test executions.`
  const setup = setupFailedSentence(p.setupFailedCount)
  const summary = [counts, setup, generationFailedSentence(p.generationFailedCount)].filter(Boolean).join(' ')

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
