/**
 * The test mailbox service: sign in first, then save; an update that
 * leaves the password out keeps the saved one; a failed sign-in changes
 * nothing; a test records its result only against the details it used.
 *
 * The repository and the sign-in check are replaced at the module
 * boundary, so these tests pin the order of calls and what is passed. The
 * repository's own behavior against real Mongo is in its integration
 * test.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const repo = vi.hoisted(() => ({
  findByWorkspace: vi.fn(),
  create: vi.fn(),
  replaceDetails: vi.fn(),
  recordCheck: vi.fn(),
  deleteByWorkspace: vi.fn(),
  decryptMailboxSecret: vi.fn((envelope: string) => `plain(${envelope})`),
}))
const imap = vi.hoisted(() => ({ checkSignIn: vi.fn() }))

vi.mock('@server/domain/mailboxes/index.js', () => {
  class MailboxExistsError extends Error {}
  class MailboxChangedError extends Error {}
  return {
    ...repo,
    MailboxExistsError,
    MailboxChangedError,
    toRedactedView: (d: Record<string, unknown>) => {
      const { secret, ...rest } = d
      return { ...rest, hasSecret: typeof secret === 'string' }
    },
  }
})
vi.mock('@server/infrastructure/email/imapClient.js', async () => {
  const actual = await vi.importActual<typeof import('@server/infrastructure/email/imapClient.js')>(
    '@server/infrastructure/email/imapClient.js',
  )
  return { ...actual, checkSignIn: (...a: unknown[]) => imap.checkSignIn(...a) }
})

const service = await import('../index.js')
const { SIGN_IN_FAILURES } = await import('@server/infrastructure/email/imapClient.js')
const { MailboxExistsError, MailboxChangedError } = await import('@server/domain/mailboxes/index.js')

const WS = 'ws-1'
const INPUT = {
  address: 'casey@acme.com',
  host: 'imap.acme.com',
  port: 993,
  secure: true,
  username: 'casey@acme.com',
  password: 'app-password',
}
const SAVED = {
  address: 'casey@acme.com',
  host: 'imap.acme.com',
  port: 993,
  secure: true,
  username: 'casey@acme.com',
  secret: 'enc:v1:saved',
}

beforeEach(() => {
  for (const f of Object.values(repo)) f.mockReset()
  repo.decryptMailboxSecret.mockImplementation((envelope: string) => `plain(${envelope})`)
  imap.checkSignIn.mockReset()
})

describe('connect', () => {
  it('signs in with the typed details, then saves them', async () => {
    repo.findByWorkspace.mockResolvedValue(null)
    imap.checkSignIn.mockResolvedValue({ ok: true })
    repo.create.mockResolvedValue({ ...SAVED })
    const outcome = await service.connect(WS, INPUT)
    expect(outcome.status).toBe('saved')
    expect(imap.checkSignIn).toHaveBeenCalledWith(INPUT)
    expect(repo.create).toHaveBeenCalledWith(WS, INPUT, expect.any(Date))
    expect(imap.checkSignIn.mock.invocationCallOrder[0]!).toBeLessThan(repo.create.mock.invocationCallOrder[0]!)
    expect(JSON.stringify(outcome)).not.toContain('app-password')
  })

  it('saves nothing when sign-in fails, and says why in plain words', async () => {
    repo.findByWorkspace.mockResolvedValue(null)
    imap.checkSignIn.mockResolvedValue({ ok: false, reason: 'unreachable' })
    const outcome = await service.connect(WS, INPUT)
    expect(outcome).toEqual({
      status: 'refused',
      reason: 'unreachable',
      message: "OttoTester couldn't reach imap.acme.com on port 993. Check the server name and port.",
    })
    expect(repo.create).not.toHaveBeenCalled()
  })

  it('refuses a second mailbox without signing in', async () => {
    repo.findByWorkspace.mockResolvedValue({ ...SAVED })
    await expect(service.connect(WS, INPUT)).resolves.toEqual({ status: 'exists' })
    expect(imap.checkSignIn).not.toHaveBeenCalled()
  })

  it('answers exists when another admin connected one in the meantime', async () => {
    repo.findByWorkspace.mockResolvedValue(null)
    imap.checkSignIn.mockResolvedValue({ ok: true })
    repo.create.mockRejectedValue(new MailboxExistsError())
    await expect(service.connect(WS, INPUT)).resolves.toEqual({ status: 'exists' })
  })
})

describe('update', () => {
  it('signs in with the saved password when none is given, and keeps it', async () => {
    repo.findByWorkspace.mockResolvedValue({ ...SAVED })
    imap.checkSignIn.mockResolvedValue({ ok: true })
    repo.replaceDetails.mockResolvedValue({ ...SAVED, port: 143 })
    const { password: _omit, ...withoutPassword } = INPUT
    const outcome = await service.update(WS, { ...withoutPassword, port: 143 })
    expect(outcome.status).toBe('saved')
    expect(imap.checkSignIn).toHaveBeenCalledWith({ ...withoutPassword, port: 143, password: 'plain(enc:v1:saved)' })
    const [, saved] = repo.replaceDetails.mock.calls[0]!
    expect(saved).not.toHaveProperty('password')
  })

  it('passes a new password through to be saved, over the details it read before signing in', async () => {
    repo.findByWorkspace.mockResolvedValue({ ...SAVED })
    imap.checkSignIn.mockResolvedValue({ ok: true })
    repo.replaceDetails.mockResolvedValue({ ...SAVED })
    await service.update(WS, INPUT)
    expect(repo.replaceDetails).toHaveBeenCalledWith(WS, INPUT, expect.any(Date), {
      address: 'casey@acme.com',
      host: 'imap.acme.com',
      port: 993,
      secure: true,
      username: 'casey@acme.com',
      secret: 'enc:v1:saved',
    })
  })

  it('answers changed, saving nothing, when another admin changed the mailbox during the sign-in', async () => {
    repo.findByWorkspace.mockResolvedValue({ ...SAVED })
    imap.checkSignIn.mockResolvedValue({ ok: true })
    repo.replaceDetails.mockRejectedValue(new MailboxChangedError())
    const { password: _omit, ...withoutPassword } = INPUT
    await expect(service.update(WS, withoutPassword)).resolves.toEqual({ status: 'changed' })
  })

  it('leaves the saved details alone when the new ones fail to sign in', async () => {
    repo.findByWorkspace.mockResolvedValue({ ...SAVED })
    imap.checkSignIn.mockResolvedValue({ ok: false, reason: 'wrong-password' })
    const outcome = await service.update(WS, INPUT)
    expect(outcome).toMatchObject({ status: 'refused', reason: 'wrong-password' })
    expect(repo.replaceDetails).not.toHaveBeenCalled()
  })

  it('answers missing when the workspace has no mailbox', async () => {
    repo.findByWorkspace.mockResolvedValue(null)
    await expect(service.update(WS, INPUT)).resolves.toEqual({ status: 'missing' })
    expect(imap.checkSignIn).not.toHaveBeenCalled()
  })
})

describe('check', () => {
  it('signs in with the saved details and records that it worked, against those details', async () => {
    repo.findByWorkspace.mockResolvedValue({ ...SAVED })
    imap.checkSignIn.mockResolvedValue({ ok: true })
    repo.recordCheck.mockResolvedValue({ ...SAVED, lastValidatedAt: new Date() })
    const outcome = await service.check(WS)
    expect(outcome).toMatchObject({ status: 'checked', ok: true })
    expect(imap.checkSignIn).toHaveBeenCalledWith({
      host: 'imap.acme.com',
      port: 993,
      secure: true,
      username: 'casey@acme.com',
      password: 'plain(enc:v1:saved)',
    })
    expect(repo.recordCheck).toHaveBeenCalledWith(
      WS,
      { host: 'imap.acme.com', port: 993, secure: true, username: 'casey@acme.com', secret: 'enc:v1:saved' },
      { at: expect.any(Date) },
    )
  })

  it('records a failure with its code, keeps the mailbox, and words the fix for saved details', async () => {
    repo.findByWorkspace.mockResolvedValue({ ...SAVED })
    imap.checkSignIn.mockResolvedValue({ ok: false, reason: 'wrong-password' })
    repo.recordCheck.mockResolvedValue({ ...SAVED, lastCheckError: 'wrong-password' })
    const outcome = await service.check(WS)
    expect(repo.recordCheck).toHaveBeenCalledWith(WS, expect.anything(), { at: expect.any(Date), error: 'wrong-password' })
    expect(repo.deleteByWorkspace).not.toHaveBeenCalled()
    expect(outcome).toMatchObject({
      status: 'checked',
      ok: false,
      reason: 'wrong-password',
      message: 'The mail server refused the username or password. Update credentials with a new app password.',
    })
    if (outcome.status === 'checked') {
      expect(outcome.mailbox.lastCheckMessage).toBe(
        'The mail server refused the username or password. Update credentials with a new app password.',
      )
    }
  })

  it('answers with the mailbox as it is now when its details changed while the check ran', async () => {
    repo.findByWorkspace.mockResolvedValueOnce({ ...SAVED }).mockResolvedValueOnce({ ...SAVED, port: 143 })
    imap.checkSignIn.mockResolvedValue({ ok: false, reason: 'timeout' })
    repo.recordCheck.mockResolvedValue(null)
    const outcome = await service.check(WS)
    expect(outcome.status === 'checked' && outcome.mailbox.port).toBe(143)
  })
})

describe('parseMailboxInput', () => {
  const body = { ...INPUT }

  it('reads a full connect body, lower-casing the address and taking a port typed as text', () => {
    const parsed = service.parseMailboxInput({ ...body, address: 'Casey@Acme.com', port: '993' }, { passwordRequired: true })
    expect(parsed).toEqual({ ok: true, input: { ...INPUT, address: 'casey@acme.com' } })
  })

  it('treats a missing password as "keep the saved one" on update, and requires one on connect', () => {
    const { password: _omit, ...rest } = body
    expect(service.parseMailboxInput(rest, { passwordRequired: false })).toMatchObject({ ok: true })
    expect(service.parseMailboxInput(rest, { passwordRequired: true })).toMatchObject({ ok: false })
  })

  it.each([
    [{ password: '' }, "The password can't be empty. Leave it out to keep the saved one."],
    [{ address: 'casey+tag@acme.com' }, "Use the mailbox's own address, without a + part. Each run adds its own."],
    [{ address: 'not-an-address' }, "Enter the mailbox's email address, such as casey@acme.com."],
    [{ host: 'imap://imap.acme.com' }, "Enter the mail server's name only, such as imap.gmail.com, with no imap:// or port."],
    [{ host: 'imap.acme.com:993' }, "Enter the mail server's name only, such as imap.gmail.com, with no imap:// or port."],
    [{ port: 0 }, 'Enter a port between 1 and 65535. Most mail servers use 993.'],
    [{ port: 70000 }, 'Enter a port between 1 and 65535. Most mail servers use 993.'],
    [{ secure: 'yes' }, 'Say whether to use a secure connection (true or false).'],
    [{ username: '  ' }, 'Enter the username the mail server signs in with, usually the email address.'],
  ])('refuses %j with a plain message', (change, message) => {
    expect(service.parseMailboxInput({ ...body, ...change }, { passwordRequired: false })).toEqual({ ok: false, message })
  })

  it('takes an IPv6 address for the server, with or without brackets', () => {
    expect(service.parseMailboxInput({ ...body, host: '[fd00::25]' }, { passwordRequired: true })).toMatchObject({
      ok: true,
      input: { host: 'fd00::25' },
    })
  })
})

describe('signInFailureMessage', () => {
  it('has a plain message for every code, naming the server where it helps', () => {
    for (const reason of SIGN_IN_FAILURES) {
      const message = service.signInFailureMessage(reason, { host: 'imap.acme.com', port: 993 })
      expect(message.length).toBeGreaterThan(20)
      expect(message).not.toMatch(/undefined|\{|\}/)
    }
    expect(service.signInFailureMessage('timeout', { host: 'imap.acme.com', port: 993 })).toBe(
      "imap.acme.com didn't answer within 15 seconds. Check the server name and port, then try again.",
    )
  })
})
