/**
 * Email renderer for `agent.budget_tripped`.
 *
 * Default email-on per the ADR: an agent that ran out of iteration
 * budget mid-run produced a degraded or incomplete result, and the
 * operator needs to know.
 */
import * as React from 'react'
import { Button, Link, Text } from '@react-email/components'

import type { EmailRenderer } from './types.js'
import { resolveAppUrl } from './types.js'
import { renderEmail } from '@server/infrastructure/email/render.js'
import {
  NotificationLayout,
  buttonStyle,
  textStyle,
  mutedTextStyle,
  DEFAULT_OPT_OUT_FOOTER,
} from './_layout.js'

interface BudgetTrippedPayload {
  agentName?: string
  budgetType?: 'tokens' | 'dollars' | 'time' | 'iterations' | string
  limit?: number | string
  observed?: number | string
}

export const renderAgentBudgetTrippedEmail: EmailRenderer = async (row, opts) => {
  const p = (row.payload ?? {}) as BudgetTrippedPayload
  const agent = p.agentName ?? 'An agent'
  const budget = p.budgetType ?? 'budget'
  const appUrl = resolveAppUrl(opts?.appUrl)
  // Run-detail route requires variantId (see run.failed.tsx). Fall
  // back to the workspace results page when either ID is unavailable.
  const deepLink = row.workspaceId
    ? row.variantId && row.runId
      ? `${appUrl}/workspaces/${row.workspaceId}/variants/${row.variantId}/runs/${row.runId}`
      : `${appUrl}/workspaces/${row.workspaceId}/results`
    : appUrl

  const subject = `${agent} hit its ${budget} budget`
  const summary = p.observed != null && p.limit != null
    ? `${agent} was halted at ${p.observed} ${budget} (limit ${p.limit}). The run continues with whatever the agent produced before stopping; results may be incomplete.`
    : `${agent} was halted to prevent overspend. The run continues with whatever the agent produced before stopping; results may be incomplete.`

  const component = (
    <NotificationLayout
      preview={subject}
      heading={subject}
      footer={DEFAULT_OPT_OUT_FOOTER}
    >
      <Text style={textStyle}>{summary}</Text>
      <Text style={textStyle}>
        If this is happening regularly, consider raising the budget in Settings →
        Run budgets, or check whether the agent is looping unproductively on a
        change in the test surface.
      </Text>
      <Button href={deepLink} style={buttonStyle}>View run</Button>
      <Text style={mutedTextStyle}>
        Or open this link directly:{' '}
        <Link href={deepLink}>{deepLink}</Link>
      </Text>
    </NotificationLayout>
  )

  const { html, text } = await renderEmail(component)
  return { subject, html, text }
}
