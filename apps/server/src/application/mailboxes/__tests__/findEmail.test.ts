/**
 * `findEmail`: the one way a test or an agent reads the test mailbox.
 *
 * The repository, the IMAP search and the virus scanner are replaced at
 * the module boundary; the email parser is real, fed whole emails written
 * here. The IMAP side's own rule for which email counts is
 * `pickMessage`'s, tested beside the IMAP client.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const repo = vi.hoisted(() => ({
  findByWorkspace: vi.fn(),
  decryptMailboxSecret: vi.fn((envelope: string) => `plain(${envelope})`),
}))
const imap = vi.hoisted(() => ({ findMessage: vi.fn(), markRead: vi.fn() }))
const scanning = vi.hoisted(() => ({ scan: vi.fn(), orgId: 'org-1' as string | null }))

vi.mock('@server/domain/mailboxes/index.js', () => ({
  ...repo,
  MailboxExistsError: class extends Error {},
  MailboxChangedError: class extends Error {},
  toRedactedView: (d: unknown) => d,
}))
vi.mock('@server/infrastructure/email/imapClient.js', async () => {
  const actual = await vi.importActual<typeof import('@server/infrastructure/email/imapClient.js')>('@server/infrastructure/email/imapClient.js')
  return { ...actual, findMessage: (...a: unknown[]) => imap.findMessage(...a), markRead: (...a: unknown[]) => imap.markRead(...a) }
})
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  getOrgIdForWorkspace: async () => scanning.orgId,
}))
vi.mock('@server/infrastructure/virusScanning/index.js', () => ({
  getVirusScanner: () => ({ scan: (b: Buffer) => scanning.scan(b) }),
}))

const { findEmail, largestEmailBytes } = await import('../index.js')

const WS = 'ws-1'
const SAVED = {
  address: 'casey@acme.test',
  host: 'imap.acme.test',
  port: 993,
  secure: true,
  username: 'casey@acme.test',
  secret: 'envelope',
}
const SINCE = new Date('2026-01-31T09:00:00Z')
const RECEIVED = new Date('2026-01-31T09:00:12Z')

/** A whole email as a mail server sends it. */
function email(opts: { subject: string; text?: string; html?: string; attachment?: { name: string; body: string }; otpToken?: string }): Buffer {
  const head = [
    'From: Acme <no-reply@acme.test>',
    'To: casey+a1f3@acme.test',
    `Subject: ${opts.subject}`,
    'Date: Sat, 31 Jan 2026 09:00:11 +0000',
    'Message-ID: <1@acme.test>',
    'MIME-Version: 1.0',
    ...(opts.otpToken ? [`OTP-Token: ${opts.otpToken}`] : []),
  ]
  const parts: string[] = []
  if (opts.text !== undefined) parts.push(['Content-Type: text/plain; charset=utf-8', '', opts.text].join('\r\n'))
  if (opts.html !== undefined) parts.push(['Content-Type: text/html; charset=utf-8', '', opts.html].join('\r\n'))
  if (opts.attachment) {
    parts.push([
      `Content-Type: application/octet-stream; name="${opts.attachment.name}"`,
      `Content-Disposition: attachment; filename="${opts.attachment.name}"`,
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(opts.attachment.body).toString('base64'),
    ].join('\r\n'))
  }
  const body = [...parts.map((p) => `--b1\r\n${p}`), '--b1--'].join('\r\n')
  return Buffer.from([...head, 'Content-Type: multipart/mixed; boundary="b1"', '', body, ''].join('\r\n'))
}

const query = { to: 'casey+a1f3@acme.test', since: SINCE }

beforeEach(() => {
  vi.clearAllMocks()
  repo.findByWorkspace.mockResolvedValue({ ...SAVED })
  scanning.scan.mockResolvedValue({ kind: 'clean' })
  scanning.orgId = 'org-1'
  imap.markRead.mockResolvedValue({ ok: true, marked: true })
})

describe('findEmail', () => {
  it('returns the sender, subject, text, links and code, and asks the mailbox with the saved details', async () => {
    imap.findMessage.mockResolvedValue({
      ok: true,
      found: {
        kind: 'message',
        id: '7:42',
        receivedAt: RECEIVED,
        source: email({
          subject: 'Your code is 482913',
          text: 'Hi Casey, your verification code is 482913. Or reset: https://app.acme.test/reset?t=abc',
          html: '<p>Your code is 482913. <a href="https://app.acme.test/reset?t=abc&amp;x=1">Reset</a></p>',
        }),
      },
    })
    const outcome = await findEmail(WS, { ...query, subject: 'code', skip: ['7:1'] })
    expect(outcome).toMatchObject({
      status: 'found',
      email: {
        id: '7:42',
        from: 'no-reply@acme.test',
        subject: 'Your code is 482913',
        shownSubject: 'Your code is [code hidden]',
        receivedAt: RECEIVED,
        code: '482913',
        links: ['https://app.acme.test/reset?t=abc&x=1', 'https://app.acme.test/reset?t=abc'],
        attachments: [],
      },
    })
    if (outcome.status === 'found') expect(outcome.email.text).toContain('Hi Casey')
    expect(imap.findMessage).toHaveBeenCalledWith(
      { host: 'imap.acme.test', port: 993, secure: true, username: 'casey@acme.test', password: 'plain(envelope)' },
      { to: 'casey+a1f3@acme.test', since: SINCE, subject: 'code', skip: ['7:1'], maxBytes: largestEmailBytes() },
      expect.objectContaining({ timeoutMs: 30_000 }),
    )
  })

  it('marks the email read only once it is returned, never before or instead', async () => {
    imap.findMessage.mockResolvedValue({ ok: true, found: { kind: 'message', id: '7:9', receivedAt: RECEIVED, source: email({ subject: 'Welcome', text: 'Hi' }) } })
    expect((await findEmail(WS, query)).status).toBe('found')
    expect(imap.markRead).toHaveBeenCalledWith(
      { host: 'imap.acme.test', port: 993, secure: true, username: 'casey@acme.test', password: 'plain(envelope)' },
      '7:9',
      expect.objectContaining({ timeoutMs: 30_000 }),
    )

    imap.markRead.mockClear()
    scanning.scan.mockResolvedValue({ kind: 'infected', signatures: ['Eicar-Test-Signature'] })
    imap.findMessage.mockResolvedValue({ ok: true, found: { kind: 'message', id: '7:10', receivedAt: RECEIVED, source: email({ subject: 'Receipt', text: 'x', attachment: { name: 'a.txt', body: 'x' } }) } })
    expect((await findEmail(WS, query)).status).toBe('attachment-refused')
    imap.findMessage.mockResolvedValue({ ok: true, found: { kind: 'too-large', id: '7:11', receivedAt: RECEIVED, size: largestEmailBytes() + 1 } })
    expect((await findEmail(WS, query)).status).toBe('too-large')
    expect(imap.markRead).not.toHaveBeenCalled()
  })

  it('leaves the email unread when the caller has gone', async () => {
    const gone = new AbortController()
    gone.abort()
    imap.findMessage.mockResolvedValue({ ok: true, found: { kind: 'message', id: '7:12', receivedAt: RECEIVED, source: email({ subject: 'Welcome', text: 'Hi' }) } })
    await findEmail(WS, { ...query, signal: gone.signal })
    expect(imap.markRead).not.toHaveBeenCalled()
  })

  it('still returns the email when it could not be marked read, and logs only the code', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    imap.markRead.mockResolvedValue({ ok: false, reason: 'unreachable' })
    imap.findMessage.mockResolvedValue({ ok: true, found: { kind: 'message', id: '7:13', receivedAt: RECEIVED, source: email({ subject: 'Welcome', text: 'Hi' }) } })
    expect((await findEmail(WS, query)).status).toBe('found')
    expect(warn.mock.calls.flat().join(' ')).toContain('mark read')
    warn.mockRestore()
  })

  it('prefers the code the sender marked in the OTP-Token header', async () => {
    imap.findMessage.mockResolvedValue({
      ok: true,
      found: { kind: 'message', id: '7:2', receivedAt: RECEIVED, source: email({ subject: 'Sign in', text: 'Your code is 111111', otpToken: '"654321"; origin="https://app.acme.test"' }) },
    })
    const outcome = await findEmail(WS, query)
    expect(outcome.status === 'found' && outcome.email.code).toBe('654321')
  })

  it('answers none when no email counts yet', async () => {
    imap.findMessage.mockResolvedValue({ ok: true, found: { kind: 'none' } })
    expect(await findEmail(WS, query)).toEqual({ status: 'none' })
  })

  it('says to connect a mailbox when none is connected, without looking', async () => {
    repo.findByWorkspace.mockResolvedValue(null)
    const outcome = await findEmail(WS, query)
    expect(outcome).toEqual({ status: 'no-mailbox', message: expect.stringContaining('Workspace Settings → Integrations') })
    expect(imap.findMessage).not.toHaveBeenCalled()
  })

  it("refuses an address that isn't the mailbox's, ignoring the tag, without looking", async () => {
    for (const to of ['someone+a1f3@acme.test', 'casey+a1f3@other.test', 'not-an-address']) {
      const outcome = await findEmail(WS, { ...query, to })
      expect(outcome).toEqual({ status: 'wrong-address', message: expect.stringContaining("isn't the test mailbox's address") })
    }
    expect((await findEmail(WS, { ...query, to: 'CASEY@acme.test' })).status).not.toBe('wrong-address')
    expect(imap.findMessage).toHaveBeenCalledTimes(1)
  })

  it('says a refused password fails for good and an unreachable server may be tried again', async () => {
    imap.findMessage.mockResolvedValue({ ok: false, reason: 'wrong-password' })
    expect(await findEmail(WS, query)).toEqual({
      status: 'unreadable',
      reason: 'wrong-password',
      retry: false,
      message: 'The mail server refused the username or password. Update credentials with a new app password.',
    })
    imap.findMessage.mockResolvedValue({ ok: false, reason: 'unreachable' })
    expect(await findEmail(WS, query)).toMatchObject({ status: 'unreadable', reason: 'unreachable', retry: true })
  })

  it('refuses an email over the size limit', async () => {
    imap.findMessage.mockResolvedValue({ ok: true, found: { kind: 'too-large', id: '7:3', receivedAt: RECEIVED, size: largestEmailBytes() + 1 } })
    expect(await findEmail(WS, query)).toEqual({ status: 'too-large', message: expect.stringContaining('the most OttoTester reads') })
  })

  it('returns a clean attachment after the virus check', async () => {
    imap.findMessage.mockResolvedValue({
      ok: true,
      found: { kind: 'message', id: '7:4', receivedAt: RECEIVED, source: email({ subject: 'Your receipt', text: 'Attached.', attachment: { name: 'receipt.txt', body: 'Total: $41.20' } }) },
    })
    const outcome = await findEmail(WS, query)
    expect(scanning.scan).toHaveBeenCalledTimes(1)
    expect(outcome.status).toBe('found')
    if (outcome.status === 'found') {
      expect(outcome.email.attachments.map((a) => [a.name, a.content.toString()])).toEqual([['receipt.txt', 'Total: $41.20']])
    }
  })

  it.each([
    ['an infected file', { kind: 'infected', signatures: ['Eicar-Test-Signature'] }, 'receipt.txt, attached to the email, has a virus (Eicar-Test-Signature), so the email was not opened.'],
    ['an outage', { kind: 'scannerUnavailable', reason: 'down' }, "receipt.txt, attached to the email, couldn't be checked for viruses, so the email was not opened. The virus scanner is not available."],
  ])('refuses the email for %s', async (_label, result, message) => {
    scanning.scan.mockResolvedValue(result)
    imap.findMessage.mockResolvedValue({
      ok: true,
      found: { kind: 'message', id: '7:5', receivedAt: RECEIVED, source: email({ subject: 'Your receipt', text: 'Attached.', attachment: { name: 'receipt.txt', body: 'x' } }) },
    })
    expect(await findEmail(WS, query)).toEqual({ status: 'attachment-refused', message })
  })

  it("refuses an attachment it can't check because the workspace has no organization", async () => {
    scanning.orgId = null
    imap.findMessage.mockResolvedValue({
      ok: true,
      found: { kind: 'message', id: '7:6', receivedAt: RECEIVED, source: email({ subject: 'Your receipt', text: 'Attached.', attachment: { name: 'receipt.txt', body: 'x' } }) },
    })
    expect(await findEmail(WS, query)).toMatchObject({ status: 'attachment-refused' })
    expect(scanning.scan).not.toHaveBeenCalled()
  })

  it('logs only failure codes, never the email', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    imap.findMessage.mockResolvedValue({ ok: false, reason: 'timeout' })
    await findEmail(WS, query)
    imap.findMessage.mockResolvedValue({ ok: true, found: { kind: 'message', id: '7:7', receivedAt: RECEIVED, source: email({ subject: 'Your code is 482913', text: 'code 482913' }) } })
    await findEmail(WS, query)
    const logged = warn.mock.calls.flat().join(' ')
    expect(logged).toContain('timeout')
    expect(logged).not.toMatch(/482913|casey\+a1f3|plain\(/)
    warn.mockRestore()
  })
})
