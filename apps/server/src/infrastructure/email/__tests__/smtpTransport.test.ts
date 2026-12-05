/**
 * The SMTP transport, against a real SMTP server.
 *
 * **Why this is not mocked.** Every other test in this folder mocks the
 * supplier, which proves we call a library correctly and nothing more.
 * SMTP had never been exercised at all: the only transport this system
 * ever had was SES, and there was no way to send a message anywhere else.
 * A mock would have carried that gap forward while looking like coverage.
 *
 * So this starts a real SMTP server on a random port, hands nodemailer a
 * real message, and reads what arrived on the wire. It runs anywhere,
 * because the server is in this process and nothing leaves the machine.
 *
 * **What it still does not prove.** A self-signed certificate, implicit
 * TLS on port 465, or an unusual login method, which is what a corporate
 * relay is most likely to have. Those need a real relay, and the gap is
 * written down here rather than left to be found later.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { SMTPServer } from 'smtp-server'
import type { AddressInfo } from 'node:net'

/** Raw messages the server received, newest last. */
const received: string[] = []
/** Logins the server was offered. */
const logins: Array<{ username: string; password: string }> = []

let server: SMTPServer
let port = 0

beforeAll(async () => {
  server = new SMTPServer({
    // No certificate here, so TLS is not on offer; nodemailer sends in
    // the clear, which is what a local mail catcher does too.
    hideSTARTTLS: true,
    authOptional: true,
    onAuth(auth, _session, callback) {
      logins.push({ username: auth.username ?? '', password: auth.password ?? '' })
      callback(null, { user: auth.username })
    },
    onData(stream, _session, callback) {
      const chunks: Buffer[] = []
      stream.on('data', (c: Buffer) => chunks.push(c))
      stream.on('end', () => {
        received.push(Buffer.concat(chunks).toString('utf8'))
        callback()
      })
    },
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  port = (server.server.address() as AddressInfo).port
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
})

const ENV_KEYS = [
  'EMAIL_PROVIDER',
  'EMAIL_FROM',
  'EMAIL_SMTP_HOST',
  'EMAIL_SMTP_PORT',
  'EMAIL_SMTP_USER',
  'EMAIL_SMTP_PASSWORD',
  'EMAIL_SMTP_SECURE',
] as const
const original: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}

beforeEach(async () => {
  for (const k of ENV_KEYS) original[k] = process.env[k]
  received.length = 0
  logins.length = 0
  process.env.EMAIL_PROVIDER = 'smtp'
  process.env.EMAIL_FROM = 'OttoTester <noreply@example.test>'
  process.env.EMAIL_SMTP_HOST = '127.0.0.1'
  process.env.EMAIL_SMTP_PORT = String(port)
  const { _resetTransportForTests } = await import('@server/infrastructure/email/transport.js')
  const { _resetTransporterForTests } = await import('@server/infrastructure/email/smtpTransport.js')
  _resetTransportForTests()
  _resetTransporterForTests()
})

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (original[k] === undefined) delete process.env[k]
    else process.env[k] = original[k]
  }
})

async function send(overrides: Record<string, unknown> = {}): Promise<void> {
  const { sendEmail } = await import('@server/infrastructure/email/transport.js')
  await sendEmail({
    to: 'someone@example.test',
    subject: 'Verify your OttoTester email',
    html: '<p>Please verify.</p>',
    text: 'Please verify.',
    eventType: 'verification',
    ...overrides,
  } as Parameters<typeof sendEmail>[0])
}

describe('delivery through a real SMTP server', () => {
  it('the message actually arrives', async () => {
    await send()

    expect(received).toHaveLength(1)
  })

  it('carries the subject and the sender', async () => {
    await send()

    const raw = received[0]!
    expect(raw).toContain('noreply@example.test')
    expect(raw).toContain('someone@example.test')
    // Subjects may arrive encoded, so match the readable form or the
    // encoded one rather than pinning an encoding choice nodemailer owns.
    expect(/Verify your OttoTester email|=\?UTF-8\?/i.test(raw)).toBe(true)
  })

  it('carries both the HTML and the plain-text parts', async () => {
    await send()

    const raw = received[0]!
    expect(raw).toContain('text/plain')
    expect(raw).toContain('text/html')
  })

  it('carries an attachment when there is one', async () => {
    await send({
      attachments: [
        { filename: 'report.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF-1.4 fake') },
      ],
    })

    const raw = received[0]!
    expect(raw).toContain('report.pdf')
    expect(raw).toContain('application/pdf')
  })

  it('sends no login when no user is configured', async () => {
    // A local mail catcher wants none, and offering an empty username
    // fails the handshake rather than being ignored. This is why the
    // whole auth block is omitted rather than passed empty.
    await send()

    expect(logins).toHaveLength(0)
  })

  it('sends the login when a user is configured', async () => {
    process.env.EMAIL_SMTP_USER = 'mailer'
    process.env.EMAIL_SMTP_PASSWORD = 'secret'
    const { _resetTransporterForTests } = await import('@server/infrastructure/email/smtpTransport.js')
    _resetTransporterForTests()

    await send()

    expect(logins).toEqual([{ username: 'mailer', password: 'secret' }])
  })
})

describe('configuration problems say what to do', () => {
  it('names the missing host, and the way to turn mail off', async () => {
    delete process.env.EMAIL_SMTP_HOST
    const { _resetTransporterForTests } = await import('@server/infrastructure/email/smtpTransport.js')
    _resetTransporterForTests()

    await expect(send()).rejects.toThrow(/EMAIL_SMTP_HOST[\s\S]*EMAIL_PROVIDER=none/)
  })

  it('treats a blank port as 587, the way .env.example promises', async () => {
    // A `.env` file cannot say "unset": commenting the line out leaves the
    // variable absent, clearing it leaves an empty string. `Number('')` is
    // 0, so reading it directly rejected a blank line as port zero and
    // contradicted the documented default.
    //
    // Asserted through the error message rather than a delivery, because
    // nothing is listening on 587 here: reaching a connection attempt at
    // all proves the port was accepted, which is what is under test.
    process.env.EMAIL_SMTP_PORT = ''
    const { _resetTransporterForTests } = await import('@server/infrastructure/email/smtpTransport.js')
    _resetTransporterForTests()

    await expect(send()).rejects.not.toThrow(/not a port number/)
  })

  it('refuses a port outside the valid range', async () => {
    process.env.EMAIL_SMTP_PORT = '70000'
    const { _resetTransporterForTests } = await import('@server/infrastructure/email/smtpTransport.js')
    _resetTransporterForTests()

    await expect(send()).rejects.toThrow(/not a port number/)
  })

  it('refuses a port that is not a number', async () => {
    process.env.EMAIL_SMTP_PORT = 'definitely-not-a-port'
    const { _resetTransporterForTests } = await import('@server/infrastructure/email/smtpTransport.js')
    _resetTransporterForTests()

    await expect(send()).rejects.toThrow(/not a port number/)
  })
})
