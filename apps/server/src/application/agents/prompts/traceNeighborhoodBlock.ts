/**
 * Shared renderer for the "actions leading up to failure" trace block.
 *
 * Extracted from the analyzer prompt so the healer prompt can render
 * the same block as extra input. The block
 * shape and the failure-anchor footer are load-bearing and identical
 * across stages; only the heading may differ, so it takes an optional
 * `heading` param (defaulting to the original analyzer wording) rather
 * than forking the renderer. Layer: `application/agents/prompts` — both
 * consuming prompts already live here; the `TraceAction` shape it renders
 * is the infrastructure loader's output.
 */
import type { TraceAction } from '@server/infrastructure/playwright/traceNeighborhood.js'

/** Per-line cap for the rendered trace-neighborhood block. Each
 * line is `<index>. <action>(<args>)    <signed-ms>s` (a `goto` adds
 * `→ loaded <address>` before the time) — at 120 chars
 * the section stays compact at the analyzer's default count of 5 (≈600
 * chars, ~150 tokens) and bounded at the max count of 10 (≈1200 chars).
 * Exported so a rendering test can assert the deterministic truncation. */
export const TRACE_NEIGHBORHOOD_LINE_MAX_CHARS = 120

/** Render the "actions leading up to failure" block from a list of
 * `TraceAction`s. Each action becomes one numbered line carrying the
 * action verb, the most-useful single argument (selector or first
 * param), and a signed timestamp delta relative to the failure point.
 *
 * Below the numbered list, a separate footer line anchors the failure
 * itself: the trace loader returns only the actions BEFORE the failing
 * action (the failing one already shows up in the error string and the
 * test source), so tagging "← failed here" onto the last returned
 * action would be wrong — that action SUCCEEDED, it just preceded the
 * failure. The footer makes the boundary explicit.
 *
 * `heading` overrides the bold label prefix (default: the analyzer's
 * "Actions leading up to failure"), with the `(last N):` count suffix
 * appended. Pass `false` to omit the bold heading line entirely — for a
 * caller that already prints its own section header (and the count) and
 * wants only the numbered list + failure marker, avoiding two headings
 * back-to-back.
 *
 * Lines are length-capped via {@link TRACE_NEIGHBORHOOD_LINE_MAX_CHARS}
 * — long selectors or arg values that would blow past the cap get
 * truncated with `…` mid-line, same convention as the rest of the
 * prompt's truncation markers. */
export function renderTraceNeighborhoodBlock(
  actions: TraceAction[],
  heading: string | false = 'Actions leading up to failure',
): string {
  let out = heading === false ? '' : `**${heading} (last ${actions.length}):**\n`
  actions.forEach((act, i) => {
    out += `${formatTraceActionLine(i + 1, act)}\n`
  })
  // Footer anchor for the failing action. The failure itself is NOT
  // in `actions` (the loader excludes it by callId — see
  // `computeNeighborhoodFromTrace`) so we don't try to print its
  // selector / arg here. The error string + test source already
  // carry that.
  out += `↑ failed immediately after the last action above\n`
  return out
}

/** Format one action as a numbered line. Argument-rendering order
 * matches the issue body's example shape: `verb(<arg>)` when a single
 * arg is present, `verb` alone when none, with selector and other
 * args woven into the args string. The signed-ms suffix uses `s`
 * units (seconds) because at the typical 1–5 second pre-failure
 * window the ms values would be 3-4 digits each — the second-level
 * resolution is fine ("right before" vs "several actions back") and
 * the rendering is more readable.
 *
 * No per-action failure marker here — the block carries a SEPARATE
 * footer anchor for the failure (the failing action itself is excluded
 * from the returned list). Tagging the last returned action would be
 * wrong; see {@link renderTraceNeighborhoodBlock}. */
function formatTraceActionLine(index: number, act: TraceAction): string {
  const seconds = (act.timestampMs / 1000).toFixed(1)
  const signedSeconds = act.timestampMs <= 0 ? `${seconds}s` : `+${seconds}s`
  const args: string[] = []
  if (act.selector) args.push(quoteArg(act.selector))
  if (act.arg) args.push(quoteArg(act.arg))
  const argPart = args.length > 0 ? `(${args.join(', ')})` : ''
  const head = `${index}. ${act.action}${argPart}`
  const landed = landedPart(act)
  if (!landed) return truncateLine(`${head}   ${signedSeconds}`)
  // A line with a landed address shortens the address as written, not
  // the landed one: a cut-off landed address would point at the wrong
  // page. An address too long to show whole is replaced by a marker (see
  // `landedPart`), so the line stays bounded.
  const tail = `${landed}   ${signedSeconds}`
  const room = Math.max(TRACE_NEIGHBORHOOD_LINE_MAX_CHARS - tail.length, MIN_HEAD_CHARS)
  const shortHead = head.length <= room ? head : head.slice(0, room - 1) + '…'
  return shortHead + tail
}

/** The fewest characters a goto line keeps of its action and written
 * address when it makes room for the landed address. */
const MIN_HEAD_CHARS = 40

/** The longest landed address shown whole. A longer one is replaced by a
 * marker rather than cut, since a cut address names a different page. */
export const LANDED_URL_MAX_CHARS = 160

/** Where a `goto` landed, after the address as written: `goto('/')`
 * becomes `goto('/') → loaded https://site/`. The status is added only
 * when the page answered with an error. Empty for every other action, so
 * those lines read exactly as before. */
function landedPart(act: TraceAction): string {
  if (!act.landedUrl) return ''
  const status = act.landedStatus !== undefined ? ` (${act.landedStatus})` : ''
  const where = act.landedUrl.length <= LANDED_URL_MAX_CHARS
    ? act.landedUrl
    : 'a page whose address is too long to show'
  return ` → loaded ${where}${status}`
}

/** Wrap a string arg in single quotes for the rendered prompt line.
 * Naïvely escaping every quote inside isn't useful here — the model
 * reads the line as natural prose, not as code to re-parse — but we do
 * collapse newlines + tabs to single spaces so the rendered line stays
 * single-line. */
function quoteArg(s: string): string {
  return `'${s.replace(/\s+/g, ' ')}'`
}

function truncateLine(s: string): string {
  if (s.length <= TRACE_NEIGHBORHOOD_LINE_MAX_CHARS) return s
  return s.slice(0, TRACE_NEIGHBORHOOD_LINE_MAX_CHARS - 1) + '…'
}
