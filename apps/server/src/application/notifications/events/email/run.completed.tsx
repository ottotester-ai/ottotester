/**
 * Email renderer for `run.completed` (the post-run PDF email).
 *
 * Body is a short summary of the run + a "View in app" deep link.
 * The PDF attachment carries the actual report — the email body
 * just gives recipients enough context to know what they got
 * before opening the attachment.
 *
 * The PDF itself is NOT built here. Attachment generation lives
 * in `events/email/attachments/run.completed.ts` (consulted by
 * the email transport at dispatch time) so this renderer stays
 * pure (no Chromium, no Mongo) and the seam is reusable for
 * future attachment-bearing events.
 */
import * as React from 'react'
import { Button, Link, Text } from '@react-email/components'

import { generationFailedSentence, setupFailedSentence } from '@ottotester/shared-types'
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
  /** Captured console/network issue counts. Present
   * (set by the pipeline orchestrator) when the run recorded events;
   * absent → the email shows no issues line. */
  issues?: { console: number; network: number; tests: number }
}

/** Build the one-line issues summary, e.g.
 * "Issues found: 3 console, 1 network across 2 tests." Returns null
 * when nothing was captured, so the email stays silent on absence. */
function issuesLine(issues: RunCompletedPayload['issues']): string | null {
  if (!issues) return null
  const { console: c, network: n, tests } = issues
  if (c + n <= 0 || tests <= 0) return null
  const parts: string[] = []
  if (c > 0) parts.push(`${c} console`)
  if (n > 0) parts.push(`${n} network`)
  return `Issues found: ${parts.join(', ')} across ${tests} ${
    tests === 1 ? 'test' : 'tests'
  }.`
}

export const renderRunCompletedEmail: EmailRenderer = async (row, opts) => {
  const p = (row.payload ?? {}) as RunCompletedPayload
  const appUrl = resolveAppUrl(opts?.appUrl)
  const deepLink = row.workspaceId
    ? row.variantId && row.runId
      ? `${appUrl}/workspaces/${row.workspaceId}/variants/${row.variantId}/runs/${row.runId}`
      : `${appUrl}/workspaces/${row.workspaceId}/results`
    : appUrl

  const passed = typeof p.passedCount === 'number' ? p.passedCount : 0
  const failed = typeof p.failedCount === 'number' ? p.failedCount : 0
  const skipped = typeof p.skippedCount === 'number' ? p.skippedCount : 0
  const total = typeof p.totalCount === 'number' ? p.totalCount : 0
  const appBit = p.applicationName ? ` in ${p.applicationName}` : ''

  const setup = setupFailedSentence(p.setupFailedCount)
  const notWritten = generationFailedSentence(p.generationFailedCount)

  // Subject phrasing branches on whether anything failed — keeps
  // "Run completed: 5 failures" distinct from "Run completed: all
  // passing" in the inbox preview, so recipients can triage by
  // subject alone without opening the email. A failed setup step is
  // never "all passing", though no test failed.
  const subject = failed > 0
    ? `Run completed${appBit} — ${failed} failing`
    : setup
      ? `Run completed${appBit} — sign-in or setup failed`
      // Not "all passing": the tests that weren't written never ran.
      : notWritten
        ? `Run completed${appBit} — ${p.generationFailedCount} not written`
        : `Run completed${appBit} — all passing`
  const heading = subject

  const summary = total > 0
    ? `${passed} passed, ${failed} failed, ${skipped} skipped (of ${total} total).`
    : 'The run finished with no test executions recorded.'

  const component = (
    <NotificationLayout
      preview={subject}
      heading={heading}
      footer={DEFAULT_OPT_OUT_FOOTER}
    >
      <Text style={textStyle}>{summary}</Text>
      {setup && <Text style={textStyle}>{setup}</Text>}
      {notWritten && <Text style={textStyle}>{notWritten}</Text>}
      {issuesLine(p.issues) && (
        <Text style={textStyle}>{issuesLine(p.issues)}</Text>
      )}
      <Text style={textStyle}>
        A run-summary PDF is attached. For the full per-test
        breakdown, open the run in the app.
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
