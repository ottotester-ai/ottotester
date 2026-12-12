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
 *
 * Why exact match, and what the run log may hold: ADR 0048,
 * docs/adrs/README.md#0048-what-the-run-log-records.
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

/**
 * Text shaped like a key or token, each in its own narrow pattern: a key
 * that starts `sk-`, a key that starts `AIza`, the value after `Bearer`, and
 * the value after a field named like a key (`api_key`, `x-api-key`,
 * `access_token`). Kept narrow on purpose, as the exact-match rule above
 * asks, so ordinary words and ids are left alone.
 */
const KEY_SHAPES: ReadonlyArray<[RegExp, string]> = [
  [/\bsk-[A-Za-z0-9_-]{8,}/g, `sk-${REDACTION}`],
  [/\bAIza[0-9A-Za-z_-]{20,}/g, REDACTION],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, `$1${REDACTION}`],
  [/\b((?:x-)?api[_-]?key|access[_-]?token)(["']?\s*[:=]\s*["']?)[^\s"',}]{8,}/gi, `$1$2${REDACTION}`],
]

/** `text` with anything shaped like a key masked (`KEY_SHAPES`). Not the
 * main rule, which is exact match (`sanitizeBearers`): for text from
 * outside, such as an AI supplier's error, which can echo part of a key
 * this run never held. */
export function maskKeyShapes(text: string): string {
  if (!text) return text
  let out = text
  for (const [shape, replacement] of KEY_SHAPES) out = out.replace(shape, replacement)
  return out
}

/** A sign-in step's fields, as far as masking needs them. */
type SignInStep = { [K in EncryptedBearerField]?: string }

/** The secrets of a run's saved sign-ins: each step's password, token, TOTP
 * secret and client secret. The one collector of them. They're masked
 * everywhere: the run log, the traces and what the AIs see.
 *
 * A step's username isn't collected: it isn't masked anywhere, since a
 * test's result can depend on which username signed in. */
export function signInValuesOf(credentials: ReadonlyArray<{ steps?: ReadonlyArray<SignInStep> }>): string[] {
  const secrets: string[] = []
  for (const cred of credentials) {
    for (const step of cred.steps ?? []) {
      for (const field of ENCRYPTED_BEARER_FIELDS) {
        const v = step[field]
        if (typeof v === 'string' && v.length > 0) secrets.push(v)
      }
    }
  }
  return secrets
}
