/**
 * Bearer-value sanitizer for run logs and WebSocket events.
 *
 * Replaces every occurrence of a known secret string with `***` so
 * credential bearer values (passwords, tokens, totpSecrets,
 * clientSecrets) never reach the wire via the run log channel.
 *
 * **Exact-match only.** v1 deliberately doesn't pattern-match
 * "password-shaped" content — false positives (UUIDs, run ids,
 * etc. clobbered as if they were secrets) cause more confusion
 * than they prevent leaks. We have the credentials at
 * orchestration time; we know exactly what to redact. If a real
 * leak channel emerges that exact-match misses, add a narrow
 * regex specific to that shape — don't broaden this function.
 *
 * **Sanitization happens at write time** (in `orchestrator.log`
 * and equivalent broadcast points). The redacted form is what
 * gets persisted to Mongo and shipped over WebSocket; owners
 * don't see plaintext credentials in logs either, by design —
 * for debugging fidelity, dev environments can rely on the
 * agentRunner's separate disk-only debug log file.
 */

import { ENCRYPTED_BEARER_FIELDS, type EncryptedBearerField } from '@server/infrastructure/crypto/secretField.js'

const REDACTION = '***'

/** Replace every occurrence of each `secret` in `text` with `***`.
 *
 * Iterates secrets from longest to shortest so that overlapping
 * values (e.g. a token that's a substring of another) collapse
 * cleanly — the longer one consumes the bytes first, the shorter
 * second pass has nothing left to match.
 *
 * Empty / falsy / one-char secrets are ignored: a single character
 * appearing across logs would over-redact, and falsy values mean
 * "credential field absent" not "credential is empty string."
 *
 * Pure string operations — no regex, so callers pass arbitrary
 * secret content without escaping. */
export function sanitizeBearers(text: string, secrets: ReadonlyArray<string>): string {
  if (!text) return text
  if (secrets.length === 0) return text

  // Sort by descending length so longer matches consume their bytes
  // before a shorter substring would. Filter falsy + single-char to
  // avoid over-redaction. De-duplicate so a value that appears in
  // multiple credential steps (same token reused across roles) is
  // processed once per log line, not once per occurrence.
  const ordered = [...new Set(
    secrets.filter(s => typeof s === 'string' && s.length >= 2),
  )].sort((a, b) => b.length - a.length)

  let out = text
  for (const secret of ordered) {
    if (!out.includes(secret)) continue
    out = out.split(secret).join(REDACTION)
  }
  return out
}

/** A sign-in step's fields, as far as masking needs them. */
type SignInStep = { username?: string } & { [K in EncryptedBearerField]?: string }

/** The values to mask for a run's saved sign-ins, in two lists. The one
 * collector for both, so they can't drift apart.
 *
 * - `secrets`: each step's password, token, TOTP secret and client secret.
 *   Masked everywhere: the run log, the traces and what the AIs see.
 * - `usernames`: each step's username. Masked in the run log only. It isn't
 *   secret to the AIs: a page that shows "Signed in as <name>" must still
 *   read that way to them, or a test could end up checking for `***`. */
export function signInValuesOf(credentials: ReadonlyArray<{ steps?: ReadonlyArray<SignInStep> }>): { secrets: string[]; usernames: string[] } {
  const secrets: string[] = []
  const usernames: string[] = []
  for (const cred of credentials) {
    for (const step of cred.steps ?? []) {
      for (const field of ENCRYPTED_BEARER_FIELDS) {
        const v = step[field]
        if (typeof v === 'string' && v.length > 0) secrets.push(v)
      }
      if (typeof step.username === 'string' && step.username.length > 0) usernames.push(step.username)
    }
  }
  return { secrets, usernames }
}

/** A letter, digit or `_`: part of a word. */
function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && (/[\p{L}\p{N}_]/u).test(ch)
}

/** Whether the character at `i` joins the word next to it. A `.` does only
 * between two word characters, as inside `jane.doe`: a sentence's last
 * full stop doesn't. */
function joinsWord(text: string, i: number): boolean {
  const ch = text[i]
  if (ch === '.') return isWordChar(text[i - 1]) && isWordChar(text[i + 1])
  return isWordChar(ch)
}

/** Replace each of `words` in `text` with `***`, only where it stands as a
 * whole word: the characters on either side aren't letters, digits, `_`,
 * or a `.` inside a word. For usernames, which are often ordinary words
 * ("admin", "test"): masking every substring would turn "administrator"
 * into "***istrator". Secrets stay with `sanitizeBearers`, which masks
 * them anywhere.
 *
 * Scans by hand, no regex built from the words, so callers pass any
 * content without escaping. Longest first, as in `sanitizeBearers`. */
export function maskWholeWords(text: string, words: ReadonlyArray<string>): string {
  if (!text || words.length === 0) return text
  const ordered = [...new Set(words.filter(w => typeof w === 'string' && w.length >= 2))].sort((a, b) => b.length - a.length)
  let out = text
  for (const word of ordered) {
    let from = 0
    let next = ''
    for (let at = out.indexOf(word); at !== -1; at = out.indexOf(word, at + 1)) {
      const end = at + word.length
      if (joinsWord(out, at - 1) || joinsWord(out, end)) continue
      next += out.slice(from, at) + REDACTION
      from = end
      at = end - 1
    }
    out = next + out.slice(from)
  }
  return out
}
