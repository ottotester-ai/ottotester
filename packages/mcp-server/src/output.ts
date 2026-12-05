/**
 * What a coding-agent tool may send back, and how it is made safe.
 *
 * A reply leaves OttoTester for an outside program, and from there it may
 * reach a model provider's logs or a chat transcript. So no tool passes the
 * API's answer through as it is. Three rules:
 *
 * 1. **Named fields only.** Each tool lists the fields it returns. A field
 *    the API adds later stays out until a tool names it.
 * 2. **Free text is cleaned.** Log lines, error messages, failure reasons
 *    and addresses can hold a secret nobody meant to store. `cleanText`
 *    masks anything shaped like one: the user name and password in an
 *    address, every query value in an address, `key=value` pairs whose key
 *    names a secret, `Bearer` values, OttoTester tokens, and the caller's
 *    own token wherever it appears.
 * 3. **Bounded.** Text is cut to a length and lists to a count, so one huge
 *    log line, or a run with ten thousand log rows, can't flood the agent.
 *
 * The server has its own helpers for cleaning a run's network and console
 * logs. This package can't import them (it must not depend on the server),
 * and its address rule is stricter on purpose: every query value goes, not
 * only the ones whose names look secret, because an agent has no use for
 * them. A field that can't be made safe this way is left out of the tool.
 */

import type { ApiResult } from './apiClient.js'

/** The longest a single text field may be, in characters. */
export const MAX_TEXT = 1_000

/** The longest a name may be, in characters. */
export const MAX_NAME = 200

/** The most log lines one call returns. */
export const MAX_LOG_LINES = 200

/** The largest image a tool sends back, in bytes: just under 1 MB. A
 * screenshot is usually 80 to 200 KB. */
export const MAX_IMAGE_BYTES = 1_000_000

const MASK = '[redacted]'

/** `scheme://user:password@host` → `scheme://[redacted]@host`. */
const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]+@/gi

/** A web address's query string, up to the end of the address. */
const WEB_ADDRESS_QUERY = /(\bhttps?:\/\/[^\s"'<>`?#]*\?)([^\s"'<>`#]*)/gi

/** `password=…`, `api_key: …`, `"token": "…"`, `Authorization: Bearer …`.
 * The key must name a secret; the value runs to the next space, comma,
 * semicolon, ampersand or quote, or is a whole quoted string, or is a
 * `Bearer`/`Basic` scheme and the value after it.
 *
 * A quoted value with no closing quote runs to the end of the text. The
 * API cuts long messages before a tool sees them (a failure summary keeps
 * 200 characters), so `password="hunter2 …` can arrive with its closing
 * quote cut off; masking the rest of the message is the safe reading. */
const SECRET_PAIR =
  /(["']?\b(?:password|passwd|pwd|passcode|secret|client_secret|token|access_token|refresh_token|id_token|api[_-]?key|apikey|authorization|cookie|set-cookie|sessionid|session_id)\b["']?\s*[:=]\s*)((?:Bearer|Basic)\s+[^\s,;&"']+|"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s,;&"']+)/gi

/** `Bearer abc.def` → `Bearer [redacted]`. */
const AUTH_VALUE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/g

/** OttoTester's own tokens carry one of these prefixes: `otto_pat_` for a
 * personal access token, `otto_op_` for an operator token. */
const OTTO_TOKEN = /\botto_(?:pat|op)_[A-Za-z0-9_-]+/g

/** Terminal color codes, such as the ones Playwright puts in a failure
 * message. They mean nothing to an agent and hide the words. */
const TERMINAL_CODES = /\u001b\[[0-9;]*[A-Za-z]/g

/** Cut `text` to at most `max` characters, notice included, saying so when
 * it was cut. The notice's room is sized for the whole text's length, which
 * has at least as many digits as the part cut off, so the result never runs
 * over. */
export function cut(text: string, max = MAX_TEXT): string {
  if (text.length <= max) return text
  const notice = (n: number) => `… [cut, ${n} more characters]`
  const keep = max - notice(text.length).length
  if (keep <= 0) return text.slice(0, max)
  return text.slice(0, keep) + notice(text.length - keep)
}

/** Every query value in `query` replaced, names kept: `a=1&b=2` →
 * `a=[redacted]&b=[redacted]`. */
function blankQueryValues(query: string): string {
  return query
    .split('&')
    .map(pair => {
      const eq = pair.indexOf('=')
      return eq < 0 ? pair : `${pair.slice(0, eq)}=${MASK}`
    })
    .join('&')
}

/** `text` with every exact value in `secrets` masked. Longest first, so a
 * value that contains a shorter one is masked whole. Values under four
 * characters are skipped: too short to be a real secret, and masking them
 * would wreck ordinary text. */
function maskExact(text: string, secrets: ReadonlyArray<string>): string {
  const values = [...new Set(secrets.filter(s => typeof s === 'string' && s.length >= 4))]
    .sort((a, b) => b.length - a.length)
  let out = text
  for (const value of values) out = out.split(value).join(MASK)
  return out
}

/**
 * Text made safe to hand to an outside agent. `secrets` are exact values
 * to mask wherever they appear, the caller's token among them.
 */
export function cleanText(value: unknown, secrets: ReadonlyArray<string> = [], max = MAX_TEXT): string {
  if (value === undefined || value === null) return ''
  let text = typeof value === 'string' ? value : String(value)
  text = text.replace(TERMINAL_CODES, '')
  text = maskExact(text, secrets)
  text = text.replace(URL_USERINFO, `$1${MASK}@`)
  text = text.replace(WEB_ADDRESS_QUERY, (_whole, start: string, query: string) => `${start}${blankQueryValues(query)}`)
  text = text.replace(SECRET_PAIR, `$1${MASK}`)
  text = text.replace(AUTH_VALUE, `$1 ${MASK}`)
  text = text.replace(OTTO_TOKEN, MASK)
  return cut(text, max)
}

/** Like `cleanText`, but `undefined` for a missing or empty value, so a
 * reply can leave the field out rather than show an empty string. */
export function cleanOptional(value: unknown, secrets: ReadonlyArray<string> = [], max = MAX_TEXT): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  return cleanText(value, secrets, max)
}

/** A string field, or undefined when the value is not a string. For ids,
 * names and other short fields that are not free text. */
export function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/** A number field, or undefined. */
export function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** A date field as ISO text, or undefined. The API sends dates as text. */
export function when(value: unknown): string | undefined {
  if (typeof value !== 'string' && !(value instanceof Date)) return undefined
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

/** `value` as a list, empty when it is not one. */
export function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** The first `max` of `items`, and how many were left out when there were
 * more. A reply that cuts a list says by how much, so the agent knows it
 * did not see everything. */
export function capped<T>(items: readonly T[], max: number): { shown: T[]; notShown: number | undefined } {
  return { shown: items.slice(0, max), notShown: items.length > max ? items.length - max : undefined }
}

/** `value` as a plain object, empty when it is not one. */
export function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

/** Drops undefined fields, so a reply shows only what it has. */
export function compact<T extends Record<string, unknown>>(value: T): Partial<T> {
  const out: Partial<T> = {}
  for (const [key, field] of Object.entries(value)) {
    if (field !== undefined) (out as Record<string, unknown>)[key] = field
  }
  return out
}

export interface ToolText {
  [key: string]: unknown
  content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>
  isError?: boolean
}

/** A tool's reply that is an image, with a line of text to go with it. The
 * text is cleaned like any other. */
export function imageReply(bytes: Uint8Array, mimeType: string, caption: string, secrets: ReadonlyArray<string> = []): ToolText {
  return {
    content: [
      { type: 'image', data: Buffer.from(bytes).toString('base64'), mimeType },
      { type: 'text', text: cleanText(caption, secrets) },
    ],
  }
}

/** A tool's reply. The data goes out as JSON text, which every MCP client
 * reads. */
export function reply(data: unknown): ToolText {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] }
}

/** A tool's refusal: the API's own message, cleaned like any other text. */
export function refusal(message: string, secrets: ReadonlyArray<string> = []): ToolText {
  return { isError: true, content: [{ type: 'text', text: cleanText(message, secrets) }] }
}

/** The usual tool body: one API call, then either the refusal or the reply
 * `shape` builds from what the API sent. `shape` names every field that
 * goes out. */
export async function answer<T>(
  call: Promise<ApiResult<T>>,
  secrets: ReadonlyArray<string>,
  shape: (data: T) => unknown,
): Promise<ToolText> {
  const result = await call
  if (!result.ok) return refusal(result.message, secrets)
  return reply(shape(result.data))
}
