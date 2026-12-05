/**
 * The shapes an email transport deals in.
 *
 * Separate from `transport.ts` on purpose. `transport.ts` imports each
 * adapter to choose between them, and each adapter needs these types, so
 * putting them in `transport.ts` would make every adapter import the
 * module that imports it. Types alone are erased at compile time, but a
 * file with no imports of its own cannot form a cycle at all, which is
 * cheaper to reason about than remembering which imports were type-only.
 *
 * Nothing here names a supplier. That is the point of the seam: the
 * supplier appears in the VALUE of `EMAIL_PROVIDER` and inside one
 * adapter file, and nowhere else (CLAUDE.md, principle 3).
 */

/**
 * One attachment. `content` is raw bytes, and what happens to them next
 * is the adapter's business: one that builds its own MIME base64-encodes
 * them itself, and one that hands them to a library lets the library do
 * it. Encoding them here would mean the second kind had to undo it.
 *
 * The same split applies to `filename` and `contentType`. An adapter that
 * interpolates them into raw MIME headers has to sanitize them first, or
 * a hostile filename could forge a header; one whose library builds the
 * headers does not. So the sanitizing lives with the MIME building rather
 * than here.
 */
export interface EmailAttachment {
  filename: string
  contentType: string
  content: Buffer
}

/** A sender split into its parts, so an adapter can render it the way
 * its own library wants without re-parsing `EMAIL_FROM`. */
export interface ParsedFrom {
  email: string
  displayName: string
}

/**
 * What a message is for.
 *
 * Required on every send, because the `none` transport logs it and has
 * nothing else it is allowed to say: a recipient address is personal
 * data, and an invitation subject carries the inviter's name and the
 * organization's name. Required rather than optional so the compiler
 * catches a call site that forgets, instead of a log line quietly
 * reading `undefined`.
 */
export type EmailEventType =
  | 'verification'
  | 'email-change'
  | 'password-reset'
  | 'welcome'
  | 'invitation'
  | 'notification'
  | 'report'

/**
 * One message, ready to send, with every supplier-independent decision
 * already made: the subject carries its prefix, and the sender has been
 * resolved against the AppSettings override.
 *
 * Structured rather than raw MIME. A supplier that wants MIME builds it
 * from this; a supplier whose library builds its own does that instead.
 * Insisting on MIME here would make the second kind unpick work it does
 * better than we do.
 */
export interface OutboundMessage {
  from: ParsedFrom
  to: string
  subject: string
  html: string
  text?: string
  eventType: EmailEventType
  attachments?: EmailAttachment[]
}

/** One way of getting mail out. `name` is what `EMAIL_PROVIDER` selected,
 * and appears in logs. */
export interface EmailTransport {
  name: string
  send(message: OutboundMessage): Promise<void>
}
