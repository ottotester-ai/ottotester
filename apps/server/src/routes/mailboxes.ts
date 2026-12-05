/**
 * `/api/workspaces/:workspaceId/mailbox` — the workspace's test mailbox:
 * read it, connect it, update it, test it, disconnect it.
 *
 * Workspace-scoped, so it lives at `routes/` top level, not under
 * `admin/`. `requireWorkspaceMember` runs once at the mount in `index.ts`;
 * each handler adds `requireWorkspacePermission('mailboxes.read' |
 * 'mailboxes.write')`, both admin-only like `issueTrackers`, because the
 * connection holds a password for a mailbox the whole workspace uses.
 *
 * A thin layer over `application/mailboxes`, which signs in before it
 * saves and owns every message. No response carries the password, only
 * whether one is saved, and every non-2xx answer from these handlers is
 * `{ error, message }`. A 403 comes from the shared permission gate in
 * front of them and has that gate's shape, as on every workspace route.
 * One mailbox per workspace, so the paths carry no id.
 */
import { Router, type Response } from 'express'
import * as mailboxService from '@server/application/mailboxes/index.js'
import { requireWorkspacePermission } from '@server/infrastructure/auth/middleware.js'

const router = Router({ mergeParams: true })

const NO_MAILBOX = { error: 'not-found', message: "This workspace doesn't have a test mailbox." }

function refused(res: Response, outcome: { reason: string; message: string }) {
  // Not saved. `reason` is one of the sign-in check's fixed codes.
  return res.status(422).json({ error: 'sign-in-failed', reason: outcome.reason, message: outcome.message })
}

function failed(res: Response, action: string, err: unknown) {
  // The error's name only: a message from below could name the server.
  console.error(`[mailboxes] ${action} failed: ${(err as Error)?.name ?? 'error'}`)
  return res.status(500).json({ error: 'internal', message: `Couldn't ${action} the test mailbox. Try again.` })
}

// The mailbox, or `null` when none is connected.
router.get('/', requireWorkspacePermission('mailboxes.read'), async (req, res) => {
  try {
    res.json({ mailbox: await mailboxService.getMailbox(req.workspaceId!) })
  } catch (err) {
    failed(res, 'load', err)
  }
})

// Connect: sign in, then save. Body: `{ address, host, port, secure,
// username, password }`.
router.post('/', requireWorkspacePermission('mailboxes.write'), async (req, res) => {
  try {
    const parsed = mailboxService.parseMailboxInput(req.body, { passwordRequired: true })
    if (!parsed.ok) return res.status(400).json({ error: 'invalid', message: parsed.message })
    const outcome = await mailboxService.connect(req.workspaceId!, parsed.input as mailboxService.MailboxInput & { password: string })
    switch (outcome.status) {
      case 'saved':
        return res.status(201).json({ mailbox: outcome.mailbox })
      case 'refused':
        return refused(res, outcome)
      case 'exists':
        return res.status(409).json({
          error: 'exists',
          message: 'This workspace already has a test mailbox. Update its credentials instead.',
        })
      case 'missing':
      case 'changed':
        return res.status(404).json(NO_MAILBOX)
    }
  } catch (err) {
    failed(res, 'connect', err)
  }
})

// Update: sign in with the new details, then save. A missing `password`
// keeps the saved one; an empty one is refused.
router.patch('/', requireWorkspacePermission('mailboxes.write'), async (req, res) => {
  try {
    const parsed = mailboxService.parseMailboxInput(req.body, { passwordRequired: false })
    if (!parsed.ok) return res.status(400).json({ error: 'invalid', message: parsed.message })
    const outcome = await mailboxService.update(req.workspaceId!, parsed.input)
    switch (outcome.status) {
      case 'saved':
        return res.json({ mailbox: outcome.mailbox })
      case 'refused':
        return refused(res, outcome)
      case 'changed':
        return res.status(409).json({
          error: 'changed',
          message: 'Someone else changed the test mailbox while these details were being checked. Look at the saved details and try again.',
        })
      case 'missing':
      case 'exists':
        return res.status(404).json(NO_MAILBOX)
    }
  } catch (err) {
    failed(res, 'update', err)
  }
})

// Test the saved details. Always 200 with the result when there is a
// mailbox: a failed sign-in is an answer, not an error.
router.post('/check', requireWorkspacePermission('mailboxes.write'), async (req, res) => {
  try {
    const outcome = await mailboxService.check(req.workspaceId!)
    if (outcome.status === 'missing') return res.status(404).json(NO_MAILBOX)
    if (outcome.ok) return res.json({ ok: true, mailbox: outcome.mailbox })
    res.json({ ok: false, reason: outcome.reason, message: outcome.message, mailbox: outcome.mailbox })
  } catch (err) {
    failed(res, 'test', err)
  }
})

// Disconnect: delete the connection and its saved password. The mailbox
// itself is not touched.
router.delete('/', requireWorkspacePermission('mailboxes.write'), async (req, res) => {
  try {
    const deleted = await mailboxService.disconnect(req.workspaceId!)
    if (!deleted) return res.status(404).json(NO_MAILBOX)
    res.json({ success: true })
  } catch (err) {
    failed(res, 'disconnect', err)
  }
})

export default router
