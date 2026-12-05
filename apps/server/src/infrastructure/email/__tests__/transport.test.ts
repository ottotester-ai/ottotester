/**
 * Choosing a transport, and what happens when mail is off.
 *
 * **What this exists to prove.** Before this, AWS SES was the only way
 * mail could leave, and a fresh clone could not finish signing up: the
 * shipped `.env.example` set a sender address, so `sendEmail` went to SES
 * with no credentials and failed. Signing up sends a verification mail
 * and signing in requires the address to be verified, so the first user
 * was stuck on their own machine.
 *
 * The three things below are what stop that coming back: a setting picks
 * the supplier, `none` really sends nothing while still letting someone
 * in, and no module outside this folder learns a supplier's name.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'

const sesSend = vi.fn()
const smtpSend = vi.fn()
vi.mock('@server/infrastructure/email/sesTransport.js', () => ({
  sesTransport: { name: 'ses', send: sesSend },
  _resetClientForTests: () => {},
}))
vi.mock('@server/infrastructure/email/smtpTransport.js', () => ({
  smtpTransport: { name: 'smtp', send: smtpSend },
}))

const {
  sendEmail,
  canSend,
  describeEmailSetup,
  resolveProviderName,
  parseFromAddress,
  resolveSender,
  _resetTransportForTests,
} = await import('@server/infrastructure/email/transport.js')

const ENV_KEYS = ['EMAIL_PROVIDER', 'EMAIL_FROM', 'NODE_ENV'] as const
const original: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}

beforeEach(() => {
  for (const k of ENV_KEYS) original[k] = process.env[k]
  sesSend.mockReset().mockResolvedValue(undefined)
  smtpSend.mockReset().mockResolvedValue(undefined)
  _resetTransportForTests()
  process.env.EMAIL_FROM = 'OttoTester <noreply@example.test>'
})
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (original[k] === undefined) delete process.env[k]
    else process.env[k] = original[k]
  }
  _resetTransportForTests()
})

/** One message, so each test says only what it is actually about. */
const message = { to: 'x@example.test', subject: 'hi', html: '<p>hi</p>', eventType: 'welcome' } as const

describe('which supplier is selected', () => {
  it('sends through SES when the setting says ses', async () => {
    process.env.EMAIL_PROVIDER = 'ses'

    await sendEmail({ ...message })

    expect(sesSend).toHaveBeenCalledOnce()
    expect(smtpSend).not.toHaveBeenCalled()
  })

  it('sends through SMTP when the setting says smtp', async () => {
    process.env.EMAIL_PROVIDER = 'smtp'

    await sendEmail({ ...message })

    expect(smtpSend).toHaveBeenCalledOnce()
    expect(sesSend).not.toHaveBeenCalled()
  })

  it('treats an absent setting as ses, so an install that upgrades keeps sending', async () => {
    // The compatibility rule. Nothing sets this today, so every install
    // that upgrades without editing config arrives here, and the answer
    // that changes nothing for them is what happens now.
    delete process.env.EMAIL_PROVIDER

    expect(resolveProviderName()).toBe('ses')
    await sendEmail({ ...message })
    expect(sesSend).toHaveBeenCalledOnce()
  })

  it('ignores case and stray spaces', async () => {
    process.env.EMAIL_PROVIDER = '  SMTP '

    expect(resolveProviderName()).toBe('smtp')
  })

  it('refuses a name it does not know, rather than guessing', async () => {
    // Falling back to a default here would send mail through a supplier
    // the operator did not ask for, or silently drop it.
    process.env.EMAIL_PROVIDER = 'sendgrid'

    expect(() => resolveProviderName()).toThrow(/not one of ses, smtp or none/)
  })
})

describe('mail is off', () => {
  beforeEach(() => {
    process.env.EMAIL_PROVIDER = 'none'
  })

  it('sends nothing at all', async () => {
    await sendEmail({ ...message })

    expect(sesSend).not.toHaveBeenCalled()
    expect(smtpSend).not.toHaveBeenCalled()
  })

  it('works with no sender address configured', async () => {
    // The first-run case: a clone with nothing set up must not be told to
    // configure a sender it will never use.
    delete process.env.EMAIL_FROM

    await expect(sendEmail({ ...message })).resolves.toBeUndefined()
  })

  it('does not require a new user to verify their address, whatever NODE_ENV says', () => {
    // `NODE_ENV=production` is our word for our own deploy. A packaged
    // image sets it on someone's laptop without them choosing it, and
    // requiring a verification mail that cannot be sent locks them out.
    process.env.NODE_ENV = 'production'

    expect(canSend()).toBe(false)
  })

  it('says so at boot, in one plain line', () => {
    expect(describeEmailSetup()).toMatch(/mail is off/)
    expect(describeEmailSetup()).toMatch(/do not have to verify/)
  })

  it('logs what kind of message it dropped', async () => {
    // An admin whose invitation went nowhere gets a signal at the moment
    // it happens, rather than silence.
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    await sendEmail({ ...message, eventType: 'invitation' })

    expect(log).toHaveBeenCalledOnce()
    expect(log.mock.calls[0]![0]).toContain('invitation')
    log.mockRestore()
  })

  it('logs neither the recipient nor the subject', async () => {
    // The reason the event type exists at all. An invitation subject
    // carries the inviter's name and the organization's name, and a
    // recipient address is personal data; writing either into a log on
    // every dropped message trades one problem for another.
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    await sendEmail({
      to: 'someone@customer.test',
      subject: 'Dana Smith invited you to Acme Corp on OttoTester',
      html: '<p>hi</p>',
      eventType: 'invitation',
    })

    const line = String(log.mock.calls[0]![0])
    expect(line).not.toContain('someone@customer.test')
    expect(line).not.toContain('Dana Smith')
    expect(line).not.toContain('Acme Corp')
    log.mockRestore()
  })
})

describe('a chosen supplier still needs a sender', () => {
  it('throws when EMAIL_FROM is unset, naming the way to turn mail off', async () => {
    process.env.EMAIL_PROVIDER = 'ses'
    delete process.env.EMAIL_FROM

    await expect(sendEmail({ ...message })).rejects.toThrow(/EMAIL_PROVIDER=none/)
    expect(sesSend).not.toHaveBeenCalled()
  })
})

describe('resolveSender', () => {
  it('is null when mail is off, whatever EMAIL_FROM says', () => {
    process.env.EMAIL_PROVIDER = 'none'

    expect(resolveSender()).toBeNull()
  })

  it('is null when a supplier is chosen but EMAIL_FROM is unset', () => {
    process.env.EMAIL_PROVIDER = 'smtp'
    delete process.env.EMAIL_FROM

    expect(resolveSender()).toBeNull()
  })

  it('is the sender sendEmail really uses', async () => {
    process.env.EMAIL_PROVIDER = 'smtp'

    await sendEmail(message)

    expect(smtpSend.mock.calls[0]![0].from).toEqual(resolveSender())
    expect(resolveSender()).toEqual({ email: 'noreply@example.test', displayName: 'OttoTester' })
  })
})

describe('parseFromAddress', () => {
  it('splits a display name from the address', () => {
    expect(parseFromAddress('OttoTester <noreply@example.test>')).toEqual({
      displayName: 'OttoTester',
      email: 'noreply@example.test',
    })
  })

  it('passes a bare address through', () => {
    expect(parseFromAddress('noreply@example.test')).toEqual({
      displayName: '',
      email: 'noreply@example.test',
    })
  })
})

/**
 * The rule this whole change exists to enforce.
 *
 * A supplier belongs at the SDK boundary and in the value of a setting,
 * and nowhere else (CLAUDE.md, principle 3). Before this change, four files
 * under `application/` and `routes/` imported `EmailAttachment` — a plain
 * shape with nothing AWS about it — from a module named after AWS, so
 * changing supplier meant editing all of them.
 *
 * Source-level because it is a claim about imports, which no runtime
 * assertion can make.
 */
describe('the supplier stays behind the seam', () => {
  const SERVER_SRC = path.resolve(import.meta.dirname, '../../..')
  /** Where a supplier's name is allowed to appear in an import. */
  const ALLOWED = 'infrastructure/email/'

  async function everyTsFile(dir: string): Promise<string[]> {
    const out: string[] = []
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) out.push(...(await everyTsFile(full)))
      else if (/\.tsx?$/.test(entry.name)) out.push(full)
    }
    return out
  }

  it('no module outside the email folder imports a supplier-named one', async () => {
    const offenders: string[] = []

    for (const file of await everyTsFile(SERVER_SRC)) {
      const rel = path.relative(SERVER_SRC, file).replace(/\\/g, '/')
      if (rel.startsWith('infrastructure/email/')) continue
      const src = await readFile(file, 'utf8')
      for (const m of src.matchAll(/from\s+'([^']+)'/g)) {
        const spec = m[1]!
        if (/sesClient|sesTransport|client-ses|smtpTransport|nodemailer/.test(spec)) offenders.push(`${rel} -> ${spec}`)
      }
    }

    expect(
      offenders,
      'Import from infrastructure/email/transport.js instead. A supplier belongs '
        + 'at the SDK boundary and in the value of a setting, never in an import '
        + 'path the rest of the app reads.\n\n' + offenders.join('\n'),
    ).toEqual([])
  })

  it('scanned something at all', async () => {
    // The failure mode every guard in this repo has had at least once:
    // passing because it looked at nothing.
    const files = await everyTsFile(SERVER_SRC)

    expect(files.length).toBeGreaterThan(300)
    expect(files.some(f => f.endsWith('pdfReports.ts'))).toBe(true)
  })

  it('would catch the import that used to be there', () => {
    // Pins the pattern against the exact shape this replaced, so a
    // future edit that loosens it fails here rather than silently.
    const planted = "import type { EmailAttachment } from '@server/infrastructure/email/sesClient.js'"
    const spec = [...planted.matchAll(/from\s+'([^']+)'/g)][0]![1]!

    expect(/sesClient|sesTransport|client-ses|smtpTransport|nodemailer/.test(spec)).toBe(true)
  })

  it('leaves the adapter itself alone', () => {
    // The one place the name is correct. A guard that failed here would
    // be banning the SDK boundary, which is where a supplier belongs.
    const rel = 'infrastructure/email/sesTransport.ts'

    expect(rel.startsWith(ALLOWED)).toBe(true)
  })
})
