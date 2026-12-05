/**
 * The SES transport, driven end to end through `sendEmail` (was
 * `sesClient.test.ts`). The SES SDK is fully mocked, so this runs
 * anywhere with no AWS account and no network.
 *
 * Going through `sendEmail` rather than calling the adapter directly is
 * deliberate: it exercises the selector, the subject prefix and the
 * sender resolution on the way in, which is the path production takes.
 *
 * Verifies the display-name parsing in the From header, and that
 * `SendRawEmailCommand` receives correctly built MIME.
 *
 * What is NOT here any more: the old dev no-op. "Do not send" is now
 * `EMAIL_PROVIDER=none`, which is a choice rather than something
 * inferred from a blank `EMAIL_FROM`, and it is covered in
 * `transport.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const sendSpy = vi.fn()
vi.mock('@aws-sdk/client-ses', () => {
  // Use real classes (not arrow fns) — `new` requires [[Construct]].
  class FakeSESClient {
    send = sendSpy
  }
  class FakeSendRawEmailCommand {
    constructor(public input: unknown) {}
  }
  return { SESClient: FakeSESClient, SendRawEmailCommand: FakeSendRawEmailCommand }
})

// Import AFTER the mock is in place.
const { sendEmail, _resetTransportForTests } = await import('@server/infrastructure/email/transport.js')
const { _resetClientForTests } = await import('@server/infrastructure/email/sesTransport.js')

const ENV_KEYS = ['EMAIL_FROM', 'NODE_ENV', 'AWS_SES_REGION', 'EMAIL_PROVIDER'] as const
const original: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}

beforeEach(() => {
  for (const k of ENV_KEYS) original[k] = process.env[k]
  sendSpy.mockReset()
  sendSpy.mockResolvedValue({})
  _resetClientForTests()
  _resetTransportForTests()
  // Named rather than relying on absent-means-ses, so this suite keeps
  // testing SES even if that default is ever revisited.
  process.env.EMAIL_PROVIDER = 'ses'
})
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (original[k] === undefined) delete process.env[k]
    else process.env[k] = original[k]
  }
})

describe('sendEmail — a chosen supplier needs a sender', () => {
  // Used to be two tests: a dev no-op and a production throw. Both are
  // gone because the NODE_ENV split is gone with them. Choosing `ses`
  // and leaving `EMAIL_FROM` blank is a misconfiguration on any machine,
  // and the message says which of the two things to fix.
  it.each(['development', 'production'])('throws when EMAIL_FROM is unset (NODE_ENV=%s)', async env => {
    delete process.env.EMAIL_FROM
    process.env.NODE_ENV = env

    await expect(
      sendEmail({ to: 'x@example.test', subject: 'hi', html: '<p>hi</p>', eventType: 'verification' }),
    ).rejects.toThrow(/EMAIL_FROM is not set/)
    expect(sendSpy).not.toHaveBeenCalled()
  })

  it('names EMAIL_PROVIDER=none as the way to turn mail off', async () => {
    // The error has to point somewhere. Without this the reader is told
    // what is missing but not that not-sending is a supported choice.
    delete process.env.EMAIL_FROM

    await expect(
      sendEmail({ to: 'x@example.test', subject: 'hi', html: '<p>hi</p>', eventType: 'verification' }),
    ).rejects.toThrow(/EMAIL_PROVIDER=none/)
  })
})

describe('sendEmail — From header formatting', () => {
  it('uses the bare email when EMAIL_FROM has no display name', async () => {
    process.env.EMAIL_FROM = 'sender@example.test'
    process.env.NODE_ENV = 'development'

    await sendEmail({ eventType: 'verification', to: 'recipient@example.test', subject: 'Test', html: '<p>body</p>' })

    expect(sendSpy).toHaveBeenCalledOnce()
    const cmd = sendSpy.mock.calls[0][0] as { input: { RawMessage: { Data: Buffer } } }
    const raw = cmd.input.RawMessage.Data.toString()
    expect(raw).toContain('From: sender@example.test')
    expect(raw).not.toContain('"undefined"')
  })

  it('uses quoted display name when EMAIL_FROM is "Display <email>"', async () => {
    process.env.EMAIL_FROM = 'OttoTester <noreply@example.com>'
    process.env.NODE_ENV = 'development'

    await sendEmail({ eventType: 'verification', to: 'recipient@example.test', subject: 'Welcome', html: '<p>hi</p>', text: 'hi' })

    const cmd = sendSpy.mock.calls[0][0] as { input: { RawMessage: { Data: Buffer } } }
    const raw = cmd.input.RawMessage.Data.toString()
    expect(raw).toContain('From: "OttoTester" <noreply@example.com>')
  })
})

describe('sendEmail — multipart body', () => {
  it('emits multipart/alternative with both text and html parts when text is provided', async () => {
    process.env.EMAIL_FROM = 'noreply@example.test'
    process.env.NODE_ENV = 'development'

    await sendEmail({ eventType: 'verification',
      to: 'r@example.test',
      subject: 'Subject',
      html: '<p>HTML body</p>',
      text: 'Plain body',
    })

    const cmd = sendSpy.mock.calls[0][0] as { input: { RawMessage: { Data: Buffer } } }
    const raw = cmd.input.RawMessage.Data.toString()
    expect(raw).toContain('Content-Type: multipart/alternative')
    expect(raw).toContain('Content-Type: text/plain; charset=UTF-8')
    expect(raw).toContain('Content-Type: text/html; charset=UTF-8')
    // Body parts are base64-encoded — assert presence of decoded source strings.
    expect(raw).toContain(Buffer.from('Plain body').toString('base64'))
    expect(raw).toContain(Buffer.from('<p>HTML body</p>').toString('base64'))
  })

  it('omits the text part when text is not provided', async () => {
    process.env.EMAIL_FROM = 'noreply@example.test'
    process.env.NODE_ENV = 'development'

    await sendEmail({ eventType: 'verification', to: 'r@example.test', subject: 'Subj', html: '<p>only html</p>' })

    const cmd = sendSpy.mock.calls[0][0] as { input: { RawMessage: { Data: Buffer } } }
    const raw = cmd.input.RawMessage.Data.toString()
    expect(raw).not.toContain('Content-Type: text/plain')
    expect(raw).toContain('Content-Type: text/html')
  })

  it('base64-encodes the subject line so non-ASCII chars survive', async () => {
    process.env.EMAIL_FROM = 'noreply@example.test'
    process.env.NODE_ENV = 'development'

    await sendEmail({ eventType: 'verification', to: 'r@example.test', subject: 'café ☕', html: '<p>x</p>' })

    const cmd = sendSpy.mock.calls[0][0] as { input: { RawMessage: { Data: Buffer } } }
    const raw = cmd.input.RawMessage.Data.toString()
    expect(raw).toContain(`Subject: =?UTF-8?B?${Buffer.from('café ☕').toString('base64')}?=`)
  })
})

describe('sendEmail — attachments (multipart/mixed)', () => {
  it('keeps the multipart/alternative shape when no attachments are passed', async () => {
    process.env.EMAIL_FROM = 'noreply@example.test'
    process.env.NODE_ENV = 'development'

    await sendEmail({ eventType: 'verification', to: 'r@example.test', subject: 'Subj', html: '<p>x</p>', text: 'x' })

    const cmd = sendSpy.mock.calls[0][0] as { input: { RawMessage: { Data: Buffer } } }
    const raw = cmd.input.RawMessage.Data.toString()
    // Outer Content-Type still multipart/alternative — attachments
    // branch is opt-in, doesn't change existing emails.
    expect(raw).toContain('Content-Type: multipart/alternative')
    expect(raw).not.toContain('multipart/mixed')
  })

  it('switches to multipart/mixed with the body as an inner multipart/alternative when attachments are passed', async () => {
    process.env.EMAIL_FROM = 'noreply@example.test'
    process.env.NODE_ENV = 'development'

    await sendEmail({ eventType: 'verification',
      to: 'r@example.test',
      subject: 'Subj',
      html: '<p>body</p>',
      text: 'body',
      attachments: [
        {
          filename: 'report.pdf',
          contentType: 'application/pdf',
          content: Buffer.from('%PDF-fake-bytes'),
        },
      ],
    })

    const cmd = sendSpy.mock.calls[0][0] as { input: { RawMessage: { Data: Buffer } } }
    const raw = cmd.input.RawMessage.Data.toString()
    // Outer container is multipart/mixed; inner is multipart/alternative.
    expect(raw).toContain('Content-Type: multipart/mixed')
    expect(raw).toContain('Content-Type: multipart/alternative')
    // Attachment headers present.
    expect(raw).toContain('Content-Type: application/pdf; name="report.pdf"')
    expect(raw).toContain('Content-Disposition: attachment; filename="report.pdf"')
    // Body parts still rendered.
    expect(raw).toContain('Content-Type: text/plain')
    expect(raw).toContain('Content-Type: text/html')
  })

  it('base64-encodes attachment bytes and wraps lines at 76 chars (RFC 2045)', async () => {
    process.env.EMAIL_FROM = 'noreply@example.test'
    process.env.NODE_ENV = 'development'

    // Long enough to force at least two wrapped lines (76-char wrap).
    const bytes = Buffer.from('x'.repeat(200))
    await sendEmail({ eventType: 'verification',
      to: 'r@example.test',
      subject: 'Subj',
      html: '<p>x</p>',
      attachments: [{ filename: 'long.bin', contentType: 'application/octet-stream', content: bytes }],
    })

    const cmd = sendSpy.mock.calls[0][0] as { input: { RawMessage: { Data: Buffer } } }
    const raw = cmd.input.RawMessage.Data.toString()
    // The attachment part includes the base64 of `bytes` wrapped at
    // 76 chars per line. Find the part by its content-disposition
    // header, then check that the subsequent base64 has \r\n breaks
    // and no line > 76 chars.
    const partStart = raw.indexOf('Content-Disposition: attachment; filename="long.bin"')
    expect(partStart).toBeGreaterThan(-1)
    const partTail = raw.slice(partStart)
    const lines = partTail.split('\r\n').filter((l) => /^[A-Za-z0-9+/=]+$/.test(l))
    expect(lines.length).toBeGreaterThan(1) // wrapped, not one giant line
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(76)
  })

  it('supports multiple attachments on one message', async () => {
    process.env.EMAIL_FROM = 'noreply@example.test'
    process.env.NODE_ENV = 'development'

    await sendEmail({ eventType: 'verification',
      to: 'r@example.test',
      subject: 'Subj',
      html: '<p>x</p>',
      attachments: [
        { filename: 'a.pdf', contentType: 'application/pdf', content: Buffer.from('A') },
        { filename: 'b.pdf', contentType: 'application/pdf', content: Buffer.from('B') },
      ],
    })

    const cmd = sendSpy.mock.calls[0][0] as { input: { RawMessage: { Data: Buffer } } }
    const raw = cmd.input.RawMessage.Data.toString()
    expect(raw).toContain('filename="a.pdf"')
    expect(raw).toContain('filename="b.pdf"')
  })
})

describe('sendEmail — attachment header sanitization', () => {
  it('strips CR/LF from filename so a hostile name can\'t inject MIME headers', async () => {
    process.env.EMAIL_FROM = 'noreply@example.test'
    process.env.NODE_ENV = 'development'

    await sendEmail({ eventType: 'verification',
      to: 'r@example.test',
      subject: 'Subj',
      html: '<p>x</p>',
      attachments: [
        {
          filename: 'evil.pdf\r\nX-Injected-Header: pwned',
          contentType: 'application/pdf',
          content: Buffer.from('x'),
        },
      ],
    })

    const cmd = sendSpy.mock.calls[0][0] as { input: { RawMessage: { Data: Buffer } } }
    const raw = cmd.input.RawMessage.Data.toString()
    // The injected header MUST NOT appear as a real header. The
    // sanitizer strips CR/LF, so the trailing payload survives as
    // part of the filename string but no new header line is created.
    expect(raw).not.toMatch(/^X-Injected-Header: pwned/m)
    // The filename keeps the leading "evil.pdf" portion (the
    // CR/LF + injected text get stripped, the remaining chars stay).
    expect(raw).toContain('filename="evil.pdf')
  })

  it('strips quote chars from filename so a quoted-string can\'t escape', async () => {
    process.env.EMAIL_FROM = 'noreply@example.test'
    process.env.NODE_ENV = 'development'

    await sendEmail({ eventType: 'verification',
      to: 'r@example.test',
      subject: 'Subj',
      html: '<p>x</p>',
      attachments: [
        {
          filename: 'evil".pdf',
          contentType: 'application/pdf',
          content: Buffer.from('x'),
        },
      ],
    })

    const cmd = sendSpy.mock.calls[0][0] as { input: { RawMessage: { Data: Buffer } } }
    const raw = cmd.input.RawMessage.Data.toString()
    // The stray `"` is stripped — `filename="evil.pdf"` not `filename="evil".pdf"`.
    expect(raw).toContain('filename="evil.pdf"')
  })

  it('falls back to a safe default when filename/contentType sanitize to empty', async () => {
    process.env.EMAIL_FROM = 'noreply@example.test'
    process.env.NODE_ENV = 'development'

    await sendEmail({ eventType: 'verification',
      to: 'r@example.test',
      subject: 'Subj',
      html: '<p>x</p>',
      attachments: [
        {
          filename: '\r\n', // sanitizes to empty
          contentType: '"', // sanitizes to empty
          content: Buffer.from('x'),
        },
      ],
    })

    const cmd = sendSpy.mock.calls[0][0] as { input: { RawMessage: { Data: Buffer } } }
    const raw = cmd.input.RawMessage.Data.toString()
    expect(raw).toContain('filename="attachment.bin"')
    expect(raw).toContain('Content-Type: application/octet-stream')
  })
})
