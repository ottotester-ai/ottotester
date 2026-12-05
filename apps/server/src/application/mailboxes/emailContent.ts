/**
 * What a test needs out of an email: its links and its one-time code, and
 * the subject with that code hidden for the report.
 *
 * Plain functions over text, kept beside the mailbox use cases
 * (`./index.ts`) so `findEmail` stays readable. Parsing the email itself
 * is `infrastructure/email/parseEmail.ts`; this file decides what counts
 * as a link or a code, which is a rule of this product, not of email.
 *
 * Nothing here logs or keeps what it reads.
 */

/** What replaces a one-time code in the subject the report shows. */
export const HIDDEN_CODE = '[code hidden]'

const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

/** Turn the HTML entities a link can hold (`&amp;` and the like) back
 * into characters. */
function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === '#') {
      const n = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10)
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : whole
    }
    return NAMED_ENTITIES[name.toLowerCase()] ?? whole
  })
}

/** Characters that end a sentence more often than a link. */
const TRAILING = /[.,;:!?'")\]}>]+$/

/**
 * Every web link in the email, in order, each once: the `href` of every
 * link in the HTML first, then any address written out in the text. Only
 * `http` and `https` links count.
 */
export function findLinks(text: string, html: string | null): string[] {
  const found: string[] = []
  const seen = new Set<string>()
  const add = (raw: string) => {
    const link = raw.trim()
    if (!/^https?:\/\/[^\s]+$/i.test(link) || seen.has(link)) return
    seen.add(link)
    found.push(link)
  }
  if (html) {
    for (const m of html.matchAll(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/gi)) {
      add(decodeEntities(m[1] ?? m[2] ?? m[3] ?? ''))
    }
  }
  for (const m of text.matchAll(/https?:\/\/[^\s<>"'\]\[]+/gi)) add(m[0].replace(TRAILING, ''))
  return found
}

/** Words that say a code is nearby. */
const CODE_WORD = /\b(?:code|passcode|pin|otp|one[- ]time|verification|verify|security|confirmation|token)\b/gi

/** A code: 4 to 8 digits or capital letters with at least one digit, or
 * two groups of three digits ("123 456"). */
const CODE_TOKEN = /\b(\d{3}[ -]\d{3}|(?=[A-Z0-9]*\d)[A-Z0-9]{4,8})\b/g

/** How far from a code word a code may sit, in characters. */
const NEAR = 60

/** The code nearest after a code word, else nearest before one, with any
 * space or dash inside it taken out. */
function codeIn(text: string): string | null {
  for (const word of text.matchAll(CODE_WORD)) {
    const at = word.index ?? 0
    const end = at + word[0].length
    const after = [...text.slice(end, end + NEAR).matchAll(CODE_TOKEN)][0]
    const before = [...text.slice(Math.max(0, at - NEAR), at).matchAll(CODE_TOKEN)].pop()
    const hit = after ?? before
    if (hit) return hit[1].replace(/[ -]/g, '')
  }
  return null
}

/**
 * The email's one-time code, or `null`. A code the sender marked in the
 * email's `OTP-Token` header wins. Otherwise the first code next to a
 * word such as "code", "PIN" or "verification", in the subject and then
 * the text. A number with no such word nearby is never taken for a code,
 * so an order number stays an order number.
 */
export function findCode(subject: string, text: string, markedCode: string | null): string | null {
  if (markedCode && markedCode.trim() !== '') return markedCode.trim()
  // Links are left out: a token inside a link is part of the link.
  const withoutLinks = (s: string) => s.replace(/https?:\/\/\S+/gi, ' ')
  return codeIn(withoutLinks(subject)) ?? codeIn(withoutLinks(text))
}

/**
 * The subject with the code replaced by `[code hidden]`, for the report,
 * however it is written there: as one run, or with a space or a dash
 * between any of its characters ("123 456", "123-456"), in any letter
 * case. Only a whole match counts, so the code inside a longer number is
 * left alone.
 */
export function hideCode(subject: string, code: string): string {
  const chars = [...code.replace(/[ -]/g, '')]
  if (chars.length === 0) return subject
  const spelled = chars.map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[ -]?')
  return subject.replace(new RegExp(`(?<![A-Za-z0-9])${spelled}(?![A-Za-z0-9])`, 'gi'), HIDDEN_CODE)
}
