/**
 * In-app renderer for `run.completed` (the post-run PDF email).
 *
 * Fires on every completed run regardless of pass/fail. The pairing
 * email transport attaches the run-summary PDF; the in-app feed
 * entry just deep-links to the run-detail page. Most users opt
 * out of the in-app side via Preferences (defaults to off) — the
 * value of this event is the email-with-attachment, not the bell
 * notification.
 *
 * Payload shape expected (set by the orchestrator emit site):
 *   - `passedCount: number`
 *   - `failedCount: number`
 *   - `skippedCount: number`
 *   - `totalCount: number`
 *   - `setupFailedCount?: number` — sign-in or setup steps that failed.
 *     The counts leave them out, so the body adds the same sentence
 *     run.failed uses.
 *   - `generationFailedCount?: number` — tests that were not written.
 *     They did not run, so the counts leave them out too.
 *   - `applicationName?: string`
 */
import { generationFailedSentence, setupFailedSentence } from '@ottotester/shared-types'
import type { EventRenderer } from './types.js'

interface RunCompletedPayload {
  passedCount?: number
  failedCount?: number
  skippedCount?: number
  totalCount?: number
  setupFailedCount?: number
  /** Tests the generator could not write. They did not run, so the counts leave them out. */
  generationFailedCount?: number
  applicationName?: string
}

export const renderRunCompleted: EventRenderer = (row) => {
  const p = (row.payload ?? {}) as RunCompletedPayload
  const passed = typeof p.passedCount === 'number' ? p.passedCount : 0
  const failed = typeof p.failedCount === 'number' ? p.failedCount : 0
  const total = typeof p.totalCount === 'number' ? p.totalCount : 0
  const appBit = p.applicationName ? ` in ${p.applicationName}` : ''

  const title = `Run completed${appBit}`
  const counts = total > 0
    ? `${passed} passed, ${failed} failed of ${total} tests`
    : 'Run finished with no test executions'
  const setup = setupFailedSentence(p.setupFailedCount)
  const extra = [setup, generationFailedSentence(p.generationFailedCount)].filter(Boolean).join(' ')
  const body = extra ? `${counts}. ${extra}` : counts

  // Same deep-link shape the other run.* events use.
  const deepLinkPath = row.workspaceId
    ? row.variantId && row.runId
      ? `/workspaces/${row.workspaceId}/variants/${row.variantId}/runs/${row.runId}`
      : `/workspaces/${row.workspaceId}/results`
    : undefined

  return { title, body, deepLinkPath }
}
