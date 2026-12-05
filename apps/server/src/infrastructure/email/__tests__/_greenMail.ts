/**
 * GreenMail, a test mail server, for the tests that read a real mailbox:
 * where it listens, its one mailbox, whether it is running, and sending it
 * an email.
 *
 * CI starts it (the "Start a test mail server" step). Locally:
 *
 *   docker run -p 127.0.0.1:3025:3025 -p 127.0.0.1:3143:3143 -e
 *   "GREENMAIL_OPTS=-Dgreenmail.setup.test.smtp -Dgreenmail.setup.test.imap
 *   -Dgreenmail.hostname=0.0.0.0 -Dgreenmail.users=casey:right-password@acme.test
 *   -Dgreenmail.users.login=email -Dgreenmail.sieve.ignore.detail=true"
 *   greenmail/standalone:2.1.15
 *
 * `greenmail.sieve.ignore.detail=true` files `casey+a1f3@` mail in casey's
 * mailbox with the tag kept in To, as Gmail and most mail servers do.
 * Without it GreenMail opens a separate mailbox per tag.
 *
 * Tests using it run when it is listening, and always in CI, so a server
 * that didn't start fails them instead of letting them pass quietly.
 *
 * Mail is sent over SMTP by hand, a few lines: only the email module may
 * load the app's mail library.
 */
import { connect } from 'node:net'

export const SMTP_PORT = 3025
export const IMAP_PORT = 3143
export const MAILBOX = 'casey@acme.test'
export const PASSWORD = 'right-password'

export const inCi = process.env.CI === 'true' || process.env.CI === '1'

function listening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port })
    socket.setTimeout(1000)
    socket.once('connect', () => { socket.destroy(); resolve(true) })
    socket.once('timeout', () => { socket.destroy(); resolve(false) })
    socket.once('error', () => resolve(false))
  })
}

/** Whether GreenMail is listening on both its ports. */
export async function greenMailUp(): Promise<boolean> {
  return (await listening(SMTP_PORT)) && (await listening(IMAP_PORT))
}

const CRLF = String.fromCharCode(13, 10)

/** Send one email over SMTP to `to`, `+tag` and all. Every reply is
 * checked for its expected code. */
export async function sendMail(to: string, subject: string, text: string, html = `<p>${text}</p>`): Promise<void> {
  const socket = connect({ host: '127.0.0.1', port: SMTP_PORT })
  let buffer = ''
  const waiters: Array<() => void> = []
  socket.on('data', (d: Buffer) => {
    buffer += d.toString('utf8')
    for (const w of waiters.splice(0)) w()
  })
  /** Wait for the last line of a reply, which has a space after its code. */
  const reply = async (code: string): Promise<void> => {
    for (;;) {
      const lines = buffer.split(CRLF)
      const done = lines.findIndex((l) => /^\d{3} /.test(l))
      if (done >= 0) {
        const line = lines[done]!
        buffer = lines.slice(done + 1).join(CRLF)
        if (!line.startsWith(code)) throw new Error(`SMTP answered "${line}", expected ${code}`)
        return
      }
      await new Promise<void>((r) => waiters.push(r))
    }
  }
  const say = (line: string) => socket.write(line + CRLF)
  await reply('220')
  say('EHLO localhost'); await reply('250')
  say('MAIL FROM:<no-reply@app.test>'); await reply('250')
  say(`RCPT TO:<${to}>`); await reply('250')
  say('DATA'); await reply('354')
  const boundary = 'b-' + Math.random().toString(36).slice(2)
  say([
    'From: Acme <no-reply@app.test>',
    `To: ${to}`,
    `Subject: ${subject}`,
    `Date: ${new Date().toUTCString()}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    text,
    `--${boundary}`,
    'Content-Type: text/html; charset=utf-8',
    '',
    html,
    `--${boundary}--`,
    '.',
  ].join(CRLF))
  await reply('250')
  say('QUIT')
  socket.end()
}
