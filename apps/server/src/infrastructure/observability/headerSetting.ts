/**
 * Reading a headers setting: extra request headers a tracing tool sends,
 * written as a JSON object of text values, such as `{"X-Team": "qa"}`.
 *
 * One reader for both places that need it: the adapter that sends the
 * headers, and the save check on the Observability page. Its own file
 * because the adapters cannot import `tracingTools.ts` (which imports
 * them), and `provider.ts` holds types only.
 *
 * `Authorization` is refused: the tool's key sets that header, and a
 * second copy would either be ignored or silently replace the key.
 */

export type HeaderSettingResult =
  | { ok: true; headers: Record<string, string> }
  | { ok: false; problem: 'not-json-object' | 'authorization' }

export function parseHeaderSetting(raw: string): HeaderSettingResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, problem: 'not-json-object' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, problem: 'not-json-object' }
  }
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== 'string' || name.trim() === '') return { ok: false, problem: 'not-json-object' }
    if (name.trim().toLowerCase() === 'authorization') return { ok: false, problem: 'authorization' }
    headers[name.trim()] = value
  }
  return { ok: true, headers }
}
