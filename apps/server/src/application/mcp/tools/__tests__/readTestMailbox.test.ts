/**
 * `read_test_mailbox`: an agent's look in the test mailbox.
 *
 * `findEmail` is replaced at its module, since it is the one reader and
 * has its own tests. These pin what the tool adds: waiting, giving each
 * email once per run, the start time and workspace it passes, how it words
 * each answer, and what it logs.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mail = vi.hoisted(() => ({ findEmail: vi.fn() }))
vi.mock('@server/application/mailboxes/index.js', () => ({ findEmail: (...a: unknown[]) => mail.findEmail(...a) }))

const { handleReadTestMailbox, mailboxToolForRun, mailboxSince, getReadTestMailboxTool, READ_TEST_MAILBOX_TOOL } = await import('../readTestMailbox.js')

const SINCE = new Date('2026-01-31T09:00:00Z')
const email = (id: string, extra: Record<string, unknown> = {}) => ({
  status: 'found',
  email: {
    id,
    from: 'no-reply@app.test',
    subject: 'Reset your password',
    shownSubject: 'Reset your password',
    receivedAt: new Date('2026-01-31T09:00:12Z'),
    text: 'Hi Casey, reset here.',
    links: ['https://app.test/reset?t=SECRET'],
    code: null,
    attachments: [],
    ...extra,
  },
})

let logged: string[]
const ctx = (over: Record<string, unknown> = {}) => ({
  workspaceId: 'ws-1',
  since: SINCE,
  given: new Map<string, string[]>(),
  log: (_l: string, m: string) => { logged.push(m) },
  waitMs: 300,
  askEveryMs: 50,
  ...over,
})

beforeEach(() => {
  vi.clearAllMocks()
  logged = []
})

describe('read_test_mailbox', () => {
  it('names itself and asks for the address', () => {
    const tool = getReadTestMailboxTool()
    expect(tool.function.name).toBe(READ_TEST_MAILBOX_TOOL)
    expect(tool.function.parameters.required).toEqual(['to'])
  })

  it("passes the run's workspace and start time, and describes the email for the model", async () => {
    mail.findEmail.mockResolvedValue(email('7:1', { code: '482913', attachments: [{ name: 'a.pdf', contentType: 'application/pdf', content: Buffer.from('x') }] }))
    const answer = await handleReadTestMailbox({ to: 'casey+a1@acme.test', subject: 'Reset' }, ctx())
    expect(mail.findEmail).toHaveBeenCalledWith('ws-1', { to: 'casey+a1@acme.test', subject: 'Reset', since: SINCE, skip: [], signal: expect.any(AbortSignal) })
    expect(answer).toContain('From: no-reply@app.test')
    expect(answer).toContain('Subject: Reset your password')
    expect(answer).toContain('One-time code: 482913')
    expect(answer).toContain('1. https://app.test/reset?t=SECRET')
    expect(answer).toContain('Attachments: a.pdf (application/pdf)')
    expect(answer).toContain('Hi Casey, reset here.')
  })

  it('gives each email once per run: the next call skips it', async () => {
    const run = ctx()
    mail.findEmail.mockResolvedValueOnce(email('7:1')).mockResolvedValueOnce(email('7:2', { subject: 'Your receipt' }))
    await handleReadTestMailbox({ to: 'Casey+A1@acme.test' }, run)
    const second = await handleReadTestMailbox({ to: 'casey+a1@acme.test' }, run)
    expect(mail.findEmail.mock.calls[1][1]).toMatchObject({ skip: ['7:1'] })
    expect(second).toContain('Subject: Your receipt')
  })

  it('keeps one list per run with mailboxToolForRun', async () => {
    mail.findEmail.mockResolvedValue(email('7:1'))
    const run = mailboxToolForRun({ workspaceId: 'ws-1', since: SINCE })
    await run.handle({ to: 'casey+a1@acme.test' })
    await run.handle({ to: 'casey+a1@acme.test' })
    expect(mail.findEmail.mock.calls[1][1]).toMatchObject({ skip: ['7:1'] })
    const other = mailboxToolForRun({ workspaceId: 'ws-1', since: SINCE })
    await other.handle({ to: 'casey+a1@acme.test' })
    expect(mail.findEmail.mock.calls[2][1]).toMatchObject({ skip: [] })
  })

  it('waits for an email that arrives a little later', async () => {
    mail.findEmail.mockResolvedValueOnce({ status: 'none' }).mockResolvedValueOnce({ status: 'none' }).mockResolvedValue(email('7:1'))
    expect(await handleReadTestMailbox({ to: 'casey+a1@acme.test' }, ctx())).toContain('Subject: Reset your password')
    expect(mail.findEmail).toHaveBeenCalledTimes(3)
  })

  it('says no email arrived once the wait is over, and never to make one up', async () => {
    mail.findEmail.mockResolvedValue({ status: 'none' })
    const answer = await handleReadTestMailbox({ to: 'casey+a1@acme.test', subject: 'Reset' }, ctx())
    expect(answer).toContain('No email to casey+a1@acme.test with "Reset" in its subject arrived')
    expect(answer).toMatch(/arrived in the 0 seconds this tool waited/)
    expect(answer).toContain('Never make up what the email says.')
    expect(mail.findEmail.mock.calls.length).toBeGreaterThan(1)
  })

  it('says no mailbox is connected, and to report the step as unchecked', async () => {
    mail.findEmail.mockResolvedValue({ status: 'no-mailbox', message: 'No test mailbox is connected to this workspace.' })
    const answer = await handleReadTestMailbox({ to: 'casey+a1@acme.test' }, ctx())
    expect(answer).toContain('No test mailbox is connected to this workspace.')
    expect(answer).toContain("Report that this email step can't be checked")
    expect(answer).toContain('Never make up what the email says.')
    expect(mail.findEmail).toHaveBeenCalledTimes(1)
  })

  it("passes on a wrong address at once, naming the mailbox's", async () => {
    mail.findEmail.mockResolvedValue({ status: 'wrong-address', message: "x@acme.test isn't the test mailbox's address. Use casey@acme.test." })
    expect(await handleReadTestMailbox({ to: 'x@acme.test' }, ctx())).toContain('Use casey@acme.test.')
    expect(mail.findEmail).toHaveBeenCalledTimes(1)
  })

  it('stops at a refused password, and keeps trying a server it cannot reach', async () => {
    mail.findEmail.mockResolvedValue({ status: 'unreadable', reason: 'wrong-password', retry: false, message: 'The mail server refused the password.' })
    expect(await handleReadTestMailbox({ to: 'casey+a1@acme.test' }, ctx())).toContain('refused the password')
    expect(mail.findEmail).toHaveBeenCalledTimes(1)

    mail.findEmail.mockReset()
    mail.findEmail.mockResolvedValue({ status: 'unreadable', reason: 'unreachable', retry: true, message: "OttoTester couldn't reach imap.acme.test." })
    const answer = await handleReadTestMailbox({ to: 'casey+a1@acme.test' }, ctx())
    expect(answer).toContain("The test mailbox couldn't be read in 0 seconds: OttoTester couldn't reach imap.acme.test.")
    expect(mail.findEmail.mock.calls.length).toBeGreaterThan(1)
  })

  it('answers by the end of the wait even when a look is still running, and tells that look to stop', async () => {
    let seen: AbortSignal | undefined
    // A look that only ends when it is told to stop.
    mail.findEmail.mockImplementation((_ws: unknown, q: { signal: AbortSignal }) => {
      seen = q.signal
      return new Promise(() => undefined)
    })
    const started = Date.now()
    const answer = await handleReadTestMailbox({ to: 'casey+a1@acme.test' }, ctx({ waitMs: 300 }))
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(answer).toContain('No email to casey+a1@acme.test arrived')
    expect(seen?.aborted).toBe(true)
  })

  it('stops soon after the agent is stopped', async () => {
    let cancelled = false
    setTimeout(() => { cancelled = true }, 100)
    mail.findEmail.mockImplementation(() => new Promise(() => undefined))
    const started = Date.now()
    await handleReadTestMailbox({ to: 'casey+a1@acme.test' }, ctx({ waitMs: 20_000, isCancelled: () => cancelled }))
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('asks for the address when none is given, without looking', async () => {
    expect(await handleReadTestMailbox({}, ctx())).toContain('pass the address')
    expect(mail.findEmail).not.toHaveBeenCalled()
  })

  it('cuts off a very long text', async () => {
    mail.findEmail.mockResolvedValue(email('7:1', { text: 'x'.repeat(10_000) }))
    const answer = await handleReadTestMailbox({ to: 'casey+a1@acme.test' }, ctx())
    expect(answer).toContain('[the rest of the text is cut off]')
    expect(answer.length).toBeLessThan(7_000)
  })

  it('logs only whether an email was found, never its subject, text or links', async () => {
    mail.findEmail.mockResolvedValue(email('7:1', { code: '482913' }))
    await handleReadTestMailbox({ to: 'casey+a1@acme.test' }, ctx())
    expect(logged.join(' ')).toContain('found an email to casey+a1@acme.test')
    expect(logged.join(' ')).not.toMatch(/Reset your password|reset here|SECRET|482913/)
  })

  it('counts mail from two seconds before the start, for a slow mail server clock', () => {
    expect(mailboxSince(new Date('2026-01-31T09:00:02Z')).toISOString()).toBe('2026-01-31T09:00:00.000Z')
  })
})
