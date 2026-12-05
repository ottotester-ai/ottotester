/**
 * The ONE parser for the per-route sign-in disposition a fixture spec attaches
 * when a recorded sign-in route fails to reach the form.
 *
 * Two consumers read this attachment and they must not drift: the streaming
 * reporter path (`executor.ts` — the load-bearing one, since the checkpoint
 * consumes streaming results, not `postProcess`) and the persisted-report path
 * (`postProcessor.ts`). Both feed Playwright attachment objects to this single
 * function. The reporter can't import it (it runs in the Playwright subprocess
 * as emitted CommonJS), so it forwards the RAW attachment and the executor
 * parses it here — the parse lives in exactly one place.
 *
 * Lives in `infrastructure/` so both an infrastructure caller (`executor.ts`)
 * and an application caller (`postProcessor.ts`) can import it without either
 * reaching up a layer.
 *
 * A Playwright attachment carries its payload either inline (`body`, base64 in
 * the JSON report and base64 when the reporter forwards it) or as a file
 * (`path`). Both are read here; a malformed or missing attachment yields
 * `undefined` and never throws — a report-parsing hiccup must not sink a run's
 * results.
 */
import { PARSED_FILE_LIMIT_BYTES, readFileUnder } from '../pathSafety.js'
import * as fs from 'fs'
import type { SignInRouteDisposition } from '@server/types/index.js'

/** Minimal shape of a Playwright attachment as it appears in the JSON report
 * or as the streaming reporter forwards it. */
export interface RawAttachment {
  name?: string
  contentType?: string
  /** base64-encoded payload when the attachment is inline. */
  body?: string
  /** absolute path when Playwright wrote the payload to a file. */
  path?: string
}

/** `root` is the run's output folder: an attachment written to a file is
 * read only from there, through the checked reader. */
export function readSignInRouteDisposition(
  attachments: ReadonlyArray<RawAttachment> | undefined,
  root: string,
): SignInRouteDisposition | undefined {
  const att = (attachments ?? []).find(
    (a) => a && a.name === 'signInRouteDisposition' && (a.body || a.path),
  )
  if (!att) return undefined
  try {
    const raw = att.body
      ? Buffer.from(att.body, 'base64').toString('utf8')
      : readFileUnder(root, att.path as string, PARSED_FILE_LIMIT_BYTES, 'utf8')
    const parsed = JSON.parse(raw)
    if (
      parsed &&
      typeof parsed.role === 'string' &&
      typeof parsed.recordingId === 'string' &&
      (parsed.disposition === 'recording-invalid' ||
        parsed.disposition === 'operational' ||
        parsed.disposition === 'environment-lost')
    ) {
      return {
        role: parsed.role,
        recordingId: parsed.recordingId,
        disposition: parsed.disposition,
        failedStepIndex:
          typeof parsed.failedStepIndex === 'number' ? parsed.failedStepIndex : undefined,
      }
    }
  } catch {
    // Corrupt attachment / unreadable file — treat as no disposition.
  }
  return undefined
}
