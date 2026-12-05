/**
 * Renderer for the `run.failed` event (ADR 0012).
 *
 * Payload shape expected:
 *   - `failedCount: number` — how many tests failed in this run
 *   - `totalCount: number`  — total tests in this run
 *   - `setupFailedCount?: number` — sign-in or setup steps that failed.
 *     They are not tests, so `failedCount` leaves them out; without this
 *     a run whose sign-in failed would read "0 of 4 tests failed".
 *   - `errorMessage?: string` — set when the run CRASHED (vs just
 *     finishing with failures). Presence drives severity (crashed =
 *     critical; tests-just-failed = warning) at the emit site, not
 *     here, but the renderer surfaces the crash phrasing when
 *     present so the user sees "run crashed" vs "5 tests failed".
 *
 * Deep link: the run detail page on the workspace the run belongs to.
 * Requires both `workspaceId` and `runId` on the row; both should
 * always be present for run.failed.
 */
import { generationFailedSentence, setupFailedSentence } from '@ottotester/shared-types'
import type { EventRenderer } from './types.js'

interface RunFailedPayload {
  failedCount?: number
  totalCount?: number
  setupFailedCount?: number
  /** Tests the generator could not write. They did not run, so the counts leave them out. */
  generationFailedCount?: number
  errorMessage?: string
  applicationName?: string
}

export const renderRunFailed: EventRenderer = (row) => {
  const p = (row.payload ?? {}) as RunFailedPayload
  const failedCount = typeof p.failedCount === 'number' ? p.failedCount : 0
  const totalCount = typeof p.totalCount === 'number' ? p.totalCount : 0
  const appName = p.applicationName ? ` in ${p.applicationName}` : ''

  let title: string
  let body: string
  if (p.errorMessage) {
    title = `Test run crashed${appName}`
    body = p.errorMessage.length > 120 ? p.errorMessage.slice(0, 117) + '…' : p.errorMessage
  } else {
    title = `Test run failed${appName}`
    const counts = totalCount > 0
      ? `${failedCount} of ${totalCount} tests failed`
      : `${failedCount} test${failedCount === 1 ? '' : 's'} failed`
    const setup = setupFailedSentence(p.setupFailedCount)
    body = !setup ? counts : failedCount > 0 ? `${counts}. ${setup}` : setup
  }
  // Said after the crash reason too: a run that crashed may already have
  // lost tests that were never written.
  const notWritten = generationFailedSentence(p.generationFailedCount)
  if (notWritten) body = `${body}${/[.!?…]$/.test(body) ? '' : '.'} ${notWritten}`

  // Frontend run-detail route is workspace + variant + run scoped
  // (see App.tsx: `/workspaces/:wid/variants/:vid/runs/:rid`). All
  // three IDs are emitted on the outbox row by the orchestrator;
  // when variantId is missing for any reason, fall back to the
  // workspace results page instead of producing a 404 link.
  const deepLinkPath = row.workspaceId
    ? row.variantId && row.runId
      ? `/workspaces/${row.workspaceId}/variants/${row.variantId}/runs/${row.runId}`
      : `/workspaces/${row.workspaceId}/results`
    : undefined

  return { title, body, deepLinkPath }
}
