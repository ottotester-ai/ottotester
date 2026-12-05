/**
 * parseEmail — turns one whole email, as a mail server sends it, into its
 * sender, subject, text, HTML and attachments.
 *
 * Layer: `infrastructure/`, beside `imapClient.ts`, which fetches the
 * email: both are mail plumbing any system would have. The mail parser
 * (`mailparser`) is imported here and nowhere else. What the email
 * means to a test, such as its links and one-time code, is worked out by
 * the caller (`application/mailboxes`).
 *
 * Nothing here logs or keeps what it parses.
 */
import { simpleParser } from 'mailparser'

/** One file attached to an email, including images shown inside it. */
export interface EmailAttachment {
  /** The file's name, or `attachment-<n>` when the email gives none. */
  name: string
  contentType: string
  content: Buffer
}

export interface ParsedEmail {
  /** The sender's address, lower case, or '' when there is none. */
  from: string
  subject: string
  /** The plain text. When the email has only HTML, the text of the HTML. */
  text: string
  /** The HTML, or `null` when the email has none. */
  html: string | null
  /** A one-time code the sender marked in the email's `OTP-Token`
   * header, when it has a valid one. */
  markedCode: string | null
  attachments: EmailAttachment[]
}

/** Parse one whole email. Throws when it can't be parsed at all. */
export async function parseEmail(source: Buffer): Promise<ParsedEmail> {
  const mail = await simpleParser(source, {
    // Links in the text are found by the caller; the parser's own HTML
    // copy of the text isn't needed.
    skipTextToHtml: true,
    skipTextLinks: true,
    skipImageLinks: true,
  })
  const from = mail.from?.value.find((a) => a.address)?.address?.toLowerCase() ?? ''
  return {
    from,
    subject: mail.subject ?? '',
    text: mail.text ?? '',
    html: typeof mail.html === 'string' ? mail.html : null,
    markedCode: mail.otp?.code ?? null,
    attachments: mail.attachments.map((a, i) => ({
      name: a.filename && a.filename.trim() !== '' ? a.filename : `attachment-${i + 1}`,
      contentType: a.contentType,
      content: a.content,
    })),
  }
}
