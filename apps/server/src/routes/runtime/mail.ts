/**
 * `POST /api/runtime/runs/:runId/mail/find`: one look in the workspace's
 * test mailbox for the email a test is waiting for.
 *
 * Subprocess-facing, called by `waitForEmail` in the `tests/mail.ts`
 * helper emitted beside the specs (see `MAIL_HELPER_SOURCE` in
 * `application/fixtures/runtime.ts`), every few seconds until the email
 * arrives or the wait ends. The test process never holds the mailbox
 * password: it asks here, and the server reads the mailbox. Same
 * `requireRunToken` trust boundary as the data and scan routes beside it
 * (subprocess bearer token, runId double-keyed); the run's workspace
 * picks the mailbox.
 *
 * Its own file rather than a handler in `data.ts` or `scan.ts`: each of
 * those serves a different job with its own body and error codes.
 *
 * When the test gives up (it cuts each request off at the end of its
 * wait), the look is stopped too, and an email found too late stays
 * unread.
 *
 * Body: `{ to, subject?, since, skip? }`. `since` is an ISO time; `skip`
 * lists the ids of emails this test attempt was already given.
 *
 * Status codes:
 *   - 200: `{ email }`, or `{ email: null }` when none has arrived yet
 *   - 400: the body is malformed
 *   - 401: token missing, invalid or for another run (the middleware)
 *   - 404: no test mailbox is connected (`no-mailbox`)
 *   - 413: the email is too large to read (`too-large`)
 *   - 422: the address isn't the mailbox's (`wrong-address`), or an
 *     attachment failed the virus check (`attachment-refused`)
 *   - 502: the mailbox couldn't be read (`mailbox-unavailable`), with
 *     `reason` and whether trying again can help (`retry`)
 *   - 500: unexpected error
 *
 * Every non-2xx carries `{ error, message }`. No message carries the
 * email's text, links or code.
 */
import { Router } from 'express'
import { requireRunToken } from '@server/infrastructure/auth/requireRunToken.js'
import { findEmail, type FoundEmail } from '@server/application/mailboxes/index.js'

const router = Router({ mergeParams: true })

/** The most `skip` ids one request may carry. */
const MAX_SKIP = 200

/** Read and check a request body. Returns the query, or what to fix. */
export function parseFindBody(
  body: unknown,
): { ok: true; to: string; subject?: string; since: Date; skip: string[] } | { ok: false; message: string } {
  const b = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>
  const to = typeof b.to === 'string' ? b.to.trim() : ''
  if (!to || to.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(to)) {
    return { ok: false, message: 'waitForEmail needs the address the email was sent to, such as casey+a1f3@yourco.com.' }
  }
  let subject: string | undefined
  if (b.subject !== undefined && b.subject !== null) {
    if (typeof b.subject !== 'string' || b.subject.length > 500) {
      return { ok: false, message: 'The subject to look for must be text of at most 500 characters.' }
    }
    if (b.subject.trim() !== '') subject = b.subject
  }
  const since = typeof b.since === 'string' ? new Date(b.since) : new Date(Number.NaN)
  if (Number.isNaN(since.getTime())) return { ok: false, message: 'since must be a time, such as 2026-01-31T09:00:00Z.' }
  const skip = b.skip === undefined ? [] : b.skip
  if (!Array.isArray(skip) || skip.length > MAX_SKIP || !skip.every((id) => typeof id === 'string' && /^\d+:\d+$/.test(id))) {
    return { ok: false, message: `skip must be a list of at most ${MAX_SKIP} email ids.` }
  }
  return { ok: true, to, ...(subject !== undefined ? { subject } : {}), since, skip: skip as string[] }
}

/** The email as the test receives it. Attachments travel as base64. */
function emailBody(email: FoundEmail) {
  return {
    id: email.id,
    from: email.from,
    subject: email.subject,
    shownSubject: email.shownSubject,
    receivedAt: email.receivedAt.toISOString(),
    text: email.text,
    links: email.links,
    code: email.code,
    attachments: email.attachments.map((a) => ({
      name: a.name,
      contentType: a.contentType,
      content: a.content.toString('base64'),
    })),
  }
}

router.post('/:runId/mail/find', requireRunToken, async (req, res) => {
  try {
    const parsed = parseFindBody(req.body)
    if (!parsed.ok) {
      res.status(400).json({ error: 'bad-request', message: parsed.message })
      return
    }
    if (!req.workspaceId) {
      res.status(404).json({ error: 'no-mailbox', message: "This run has no workspace, so it has no test mailbox." })
      return
    }
    // Stop looking once the test has gone, so an email nobody will read
    // isn't marked read.
    const gone = new AbortController()
    res.on('close', () => {
      if (!res.writableFinished) gone.abort()
    })
    const { to, subject, since, skip } = parsed
    const outcome = await findEmail(req.workspaceId, { to, ...(subject !== undefined ? { subject } : {}), since, skip, signal: gone.signal })
    if (gone.signal.aborted) return
    switch (outcome.status) {
      case 'found':
        res.status(200).json({ email: emailBody(outcome.email) })
        return
      case 'none':
        res.status(200).json({ email: null })
        return
      case 'no-mailbox':
        res.status(404).json({ error: 'no-mailbox', message: outcome.message })
        return
      case 'wrong-address':
        res.status(422).json({ error: 'wrong-address', message: outcome.message })
        return
      case 'attachment-refused':
        res.status(422).json({ error: 'attachment-refused', message: outcome.message })
        return
      case 'too-large':
        res.status(413).json({ error: 'too-large', message: outcome.message })
        return
      case 'unreadable':
        res.status(502).json({ error: 'mailbox-unavailable', reason: outcome.reason, retry: outcome.retry, message: outcome.message })
        return
    }
  } catch (err) {
    console.error('[runtime/mail] find failed:', err instanceof Error ? err.name : 'error')
    res.status(500).json({ error: 'internal', message: 'The OttoTester server could not look in the test mailbox.' })
  }
})

export const mailRuntimeRouter = router
