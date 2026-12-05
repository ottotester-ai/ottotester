/**
 * `read_test_mailbox` against a real mail server: the tool, `findEmail`,
 * the IMAP client and the mail parser are all real. Only the saved mailbox
 * connection is a stand-in, pointing at GreenMail (`_greenMail.ts`), and
 * the virus scanner is the mock one.
 *
 * Runs when GreenMail is listening, and always in CI, which starts it.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { greenMailUp, inCi, sendMail } from '@server/infrastructure/email/__tests__/_greenMail.js'

vi.mock('@server/domain/mailboxes/index.js', () => ({
  findByWorkspace: async () => ({
    address: 'casey@acme.test',
    host: '127.0.0.1',
    port: 3143,
    secure: false,
    username: 'casey@acme.test',
    secret: 'saved-envelope',
  }),
  decryptMailboxSecret: () => 'right-password',
  MailboxExistsError: class extends Error {},
  MailboxChangedError: class extends Error {},
}))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({ getOrgIdForWorkspace: async () => 'org-1' }))

const running = await greenMailUp()
const { mailboxToolForRun, mailboxSince } = await import('../readTestMailbox.js')
const { resetVirusScannerForTests } = await import('@server/infrastructure/virusScanning/index.js')

const TAG = Date.now().toString(36)

describe.skipIf(!running && !inCi)('read_test_mailbox against a real mailbox', () => {
  beforeAll(() => {
    process.env.VIRUS_SCANNER = 'mock'
    resetVirusScannerForTests()
  })
  afterAll(() => {
    delete process.env.VIRUS_SCANNER
    resetVirusScannerForTests()
  })

  it('waits for an email sent after the agent started, then gives the next one on the next call', async () => {
    const to = `casey+agent${TAG}@acme.test`
    const tool = mailboxToolForRun({ workspaceId: 'ws-1', since: mailboxSince(Date.now()), waitMs: 15_000, askEveryMs: 500 })
    // The app sends the email a moment after the agent asks.
    setTimeout(() => {
      void sendMail(to, 'Reset your password', 'Reset it: https://app.test/reset?t=first', '<p><a href="https://app.test/reset?t=first">Reset</a></p>')
    }, 1500)
    const first = await tool.handle({ to, subject: 'Reset' })
    expect(first).toContain('Subject: Reset your password')
    expect(first).toContain('https://app.test/reset?t=first')

    await sendMail(to, 'Your code is 482913', 'Your verification code is 482913.')
    const second = await tool.handle({ to })
    expect(second).toContain('One-time code: 482913')
    expect(second).not.toContain('reset?t=first')
  })

  it('ignores mail that arrived before the agent started', async () => {
    const to = `casey+early${TAG}@acme.test`
    await sendMail(to, 'Sent too early', 'old news')
    await new Promise((r) => setTimeout(r, 3_000))
    const tool = mailboxToolForRun({ workspaceId: 'ws-1', since: mailboxSince(Date.now()), waitMs: 1_500, askEveryMs: 500 })
    expect(await tool.handle({ to })).toContain(`No email to ${to} arrived`)
  })
})
