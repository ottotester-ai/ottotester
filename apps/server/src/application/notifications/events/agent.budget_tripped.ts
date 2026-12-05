/**
 * Renderer for the `agent.budget_tripped` event (ADR 0012).
 * Fires when an agent run exceeds the configured budget
 * (token spend, dollar cap, or wall-clock) and is halted.
 */
import type { EventRenderer } from './types.js'

interface BudgetTrippedPayload {
  agentName?: string
  budgetType?: 'tokens' | 'dollars' | 'time' | string
  limit?: number | string
  observed?: number | string
}

export const renderAgentBudgetTripped: EventRenderer = (row) => {
  const p = (row.payload ?? {}) as BudgetTrippedPayload
  const agent = p.agentName ?? 'An agent'
  const budget = p.budgetType ?? 'budget'

  const title = `${agent} hit its ${budget} budget`
  const body = p.observed != null && p.limit != null
    ? `Stopped at ${p.observed} (limit ${p.limit})`
    : 'The agent was halted to prevent overspend.'

  // Run-detail route requires variantId (see run.failed.ts). Fall
  // back to the workspace results page when variantId or runId is
  // unavailable.
  const deepLinkPath = row.workspaceId
    ? row.variantId && row.runId
      ? `/workspaces/${row.workspaceId}/variants/${row.variantId}/runs/${row.runId}`
      : `/workspaces/${row.workspaceId}/results`
    : undefined

  return { title, body, deepLinkPath }
}
