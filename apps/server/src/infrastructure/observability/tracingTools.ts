/**
 * The tracing tools: the one list of adapters, the `TRACING_TOOL`
 * setting that picks one, and the read of their settings.
 *
 * This is the only place that knows which tools exist. The sender
 * (`otelInit.ts`), the provider (`otelProvider.ts`), the trace links and
 * the Observability page all go through it. A new tool is one adapter
 * file (see `TracingToolAdapter` in `provider.ts`) plus one line in
 * `TRACING_TOOLS`; the shared contract test then runs it through the same
 * checks as the others.
 *
 * The rule, in one place:
 *   - `TRACING_TOOL` names the tool by its adapter id (`phoenix`,
 *     `langfuse`), or `off`. The tool's name is the value, not part of
 *     the setting's name, so switching tools costs a setting.
 *   - For sending, only the named tool's settings are read. Two tools
 *     are never on at once, whatever else is filled in.
 *   - Unset means the first tool when its required settings are filled in
 *     (`PHOENIX_ENDPOINT`), otherwise off. Installs that traced to Phoenix
 *     before this setting existed keep doing so with no change.
 *   - A named tool missing a required setting, or a value naming no tool,
 *     sends nothing; the server says why once at start.
 *
 * Where the values come from: settings saved on the Observability page,
 * laid over the settings file. A value saved there wins; a setting with
 * nothing saved uses the file's value; a saved "Send traces to" choice
 * wins over `TRACING_TOOL`. The saved layer is plain data handed in by
 * `commitTracing` (`otelInit.ts`), which swaps the exporter in the same
 * step, so what the links read and where spans go never disagree. Before
 * the first hand-in (the server starting, its database not yet up) only
 * the file counts. This module never reads the database: it is
 * infrastructure, and the saved values arrive as arguments.
 *
 * Every caller (the sender, the provider, the trace links, the Sentry
 * link, the status line) goes through `readToolSettings` and
 * `readTracingToolSetting`, so all of them follow saved settings without
 * a change of their own.
 *
 * Why its own file: `index.ts` is the module's door, and the list plus
 * its rule is a concern of its own that the contract test imports alone.
 */
import type { ConnectionResult, ToolSetting, ToolSettingValues, TracingToolAdapter } from './provider.js'
import { phoenixTool } from './phoenix.js'
import { langfuseTool } from './langfuse.js'
import { parseHeaderSetting } from './headerSetting.js'

/** Every tracing tool, in the order screens list them. The first one is
 * what an unset `TRACING_TOOL` falls back to. */
export const TRACING_TOOLS: readonly TracingToolAdapter[] = [phoenixTool, langfuseTool]

/** The setting that names the tool. */
export const TRACING_TOOL_SETTING = 'TRACING_TOOL'

/** The `TRACING_TOOL` value that turns tracing off. */
export const TRACING_OFF = 'off'

/** Which tool traces go to, and why not when they go nowhere. */
export type TracingStatus =
  | { state: 'on'; tool: TracingToolAdapter; values: ToolSettingValues }
  | { state: 'off' }
  | { state: 'missing'; tool: TracingToolAdapter; missing: string[] }
  | { state: 'unknown'; value: string }

export function findTool(id: string): TracingToolAdapter | undefined {
  return TRACING_TOOLS.find((t) => t.id === id)
}

// ── The saved layer ───────────────────────────────────────────

/** Tracing settings saved on the Observability page, as plain values.
 * Secrets are already decrypted: this never leaves the server. */
export interface SavedTracingSettings {
  /** `off` or an adapter id. Absent: `TRACING_TOOL` decides. */
  tool?: string
  /** Per adapter id, setting name to value. A setting with nothing saved
   * is absent, never an empty string. */
  tools: Record<string, Record<string, string>>
}

let savedLayer: SavedTracingSettings | null = null

/** Replace the saved layer. Called only by `commitTracing`, so the
 * exporter and these values change in one step; tests may call it to
 * set up a state. Null goes back to the settings file alone. */
export function setSavedTracingLayer(next: SavedTracingSettings | null): void {
  savedLayer = next
}

/** The saved layer in use, or null before the first hand-in. */
export function getSavedTracingLayer(): SavedTracingSettings | null {
  return savedLayer
}

/** Where a setting's value comes from. */
export type SettingSource = 'saved' | 'file' | 'unset'

function fileValue(name: string): string | undefined {
  return process.env[name]?.trim() || undefined
}

/** A tool's setting values: saved ones over the settings file's. Blank
 * values are left out, so a present key always has a value. `layer`
 * defaults to the layer in use; a save passes the layer it is about to
 * write, to check it before anything changes. */
export function readToolSettings(
  tool: TracingToolAdapter,
  layer: SavedTracingSettings | null = savedLayer,
): ToolSettingValues {
  const values: Record<string, string> = {}
  const saved = layer?.tools[tool.id] ?? {}
  for (const setting of tool.settings) {
    const v = saved[setting.name] ?? fileValue(setting.name)
    if (v) values[setting.name] = v
  }
  return values
}

/** The tool choice, lowercased: the saved one, else `TRACING_TOOL`, else
 * undefined. */
export function readTracingToolSetting(layer: SavedTracingSettings | null = savedLayer): string | undefined {
  if (layer?.tool) return layer.tool
  return fileValue(TRACING_TOOL_SETTING)?.toLowerCase()
}

/** Where one of a tool's settings comes from now. */
export function settingSource(tool: TracingToolAdapter, name: string): SettingSource {
  if (savedLayer?.tools[tool.id]?.[name]) return 'saved'
  return fileValue(name) ? 'file' : 'unset'
}

/** The settings file's value for one setting, or undefined. For a field's
 * hint on the page; never called for a secret. */
export function settingFileValue(name: string): string | undefined {
  return fileValue(name)
}

/** The tool choice in use, where it comes from, and what the settings
 * file says, for the page's "Send traces to" card. `value` is `off` when
 * nothing is chosen and no tool is set up. */
export function toolChoice(): { value: string; source: SettingSource; fileValue?: string } {
  const file = fileValue(TRACING_TOOL_SETTING)?.toLowerCase()
  const status = tracingStatus()
  const value = status.state === 'on' || status.state === 'missing' ? status.tool.id : status.state === 'unknown' ? status.value : TRACING_OFF
  const fileHint = file ? { fileValue: file } : {}
  if (savedLayer?.tool) return { value, source: 'saved', ...fileHint }
  // Unset `TRACING_TOOL` with Phoenix set up still comes from the file.
  return { value, source: file || value !== TRACING_OFF ? 'file' : 'unset', ...fileHint }
}

/** The required settings `values` has no value for. */
export function missingSettings(tool: TracingToolAdapter, values: ToolSettingValues): string[] {
  return tool.settings.filter((s) => s.required && !values[s.name]).map((s) => s.name)
}

/** True when every required setting of `tool` is filled in. Whether a
 * run's saved tool can still build its link, whichever tool is on. */
export function hasRequiredSettings(tool: TracingToolAdapter): boolean {
  return missingSettings(tool, readToolSettings(tool)).length === 0
}

/** Apply the rule in the file header. Reads settings every call: cheap,
 * and it keeps tests simple. `layer` as in `readToolSettings`. */
export function tracingStatus(layer: SavedTracingSettings | null = savedLayer): TracingStatus {
  const named = readTracingToolSetting(layer)
  if (named === TRACING_OFF) return { state: 'off' }
  if (named === undefined) {
    const fallback = TRACING_TOOLS[0]!
    const values = readToolSettings(fallback, layer)
    return missingSettings(fallback, values).length === 0
      ? { state: 'on', tool: fallback, values }
      : { state: 'off' }
  }
  const tool = findTool(named)
  if (!tool) return { state: 'unknown', value: named }
  const values = readToolSettings(tool, layer)
  const missing = missingSettings(tool, values)
  return missing.length === 0 ? { state: 'on', tool, values } : { state: 'missing', tool, missing }
}

/** The tool traces go to now, with its values, or null. */
export function activeTool(): { tool: TracingToolAdapter; values: ToolSettingValues } | null {
  const status = tracingStatus()
  return status.state === 'on' ? { tool: status.tool, values: status.values } : null
}

/** The one line the server logs at start when tracing is meant to be on
 * but cannot be, or null when there is nothing wrong. */
export function tracingProblem(status: TracingStatus = tracingStatus()): string | null {
  if (status.state === 'missing') {
    const list = status.missing.join(', ')
    return `[tracing] ${TRACING_TOOL_SETTING} is ${status.tool.id}, but ${list} ${status.missing.length === 1 ? 'is' : 'are'} not set, so no traces are sent.`
  }
  if (status.state === 'unknown') {
    const ids = [...TRACING_TOOLS.map((t) => t.id), TRACING_OFF].join(', ')
    return `[tracing] ${TRACING_TOOL_SETTING} is "${status.value}", which is not one of ${ids}, so no traces are sent.`
  }
  return null
}

/** A run's trace link: to the tool that got its trace when the run saved
 * one, as long as that tool's required settings are still filled in,
 * else (an older run) to the tool that is on now. Null when there is no
 * such tool, it has no trace pages, or it cannot build a link here. */
export async function traceLinkFor(
  traceId: string | undefined | null,
  savedToolId?: string | null,
): Promise<{ label: string; url: string } | null> {
  if (!traceId) return null
  let tool: TracingToolAdapter | undefined
  let values: ToolSettingValues
  if (savedToolId) {
    tool = findTool(savedToolId)
    if (!tool) return null
    values = readToolSettings(tool)
    if (missingSettings(tool, values).length > 0) return null
  } else {
    const active = activeTool()
    if (!active) return null
    tool = active.tool
    values = active.values
  }
  if (tool.traceUrl === 'none') return null
  try {
    const url = await tool.traceUrl(values, traceId)
    return url ? { label: tool.label, url } : null
  } catch {
    return null
  }
}

// ── Words for the page and the log ────────────────────────────
//
// Built from fixed templates and values this install typed, never from
// text the other end sent back.

/** The address a tool's traces go to, for a message: its first required
 * web-address setting. */
function addressOf(tool: TracingToolAdapter, values: ToolSettingValues): string {
  const setting = tool.settings.find((s) => s.required && s.url)
  return (setting && values[setting.name]) || 'that address'
}

/** A connection test's answer as one plain sentence. */
export function connectionMessage(tool: TracingToolAdapter, values: ToolSettingValues, result: ConnectionResult): string {
  if (result.ok) return `Connected to ${tool.label}.`
  const where = addressOf(tool, values)
  switch (result.problem) {
    case 'refused':
      return tool.refusedMessage
    case 'not-this-tool':
      return `Something answered at ${where}, but it isn't ${tool.label}. Check the address.`
    case 'timeout':
      return `${tool.label} took too long to answer. Check the address, then try again.`
    default:
      return `Couldn't reach ${tool.label} at ${where}. Check the address, and that ${tool.label} is running.`
  }
}

/** The test trace's name, the one a person looks for in the tool. */
export const TEST_TRACE_NAME = 'OttoTester test trace'

/** How sending the test trace went, as one plain sentence. */
export function testTraceMessage(tool: TracingToolAdapter, values: ToolSettingValues, result: ConnectionResult): string {
  if (result.ok) return `Sent "${TEST_TRACE_NAME}". ${tool.testTraceHint(values)}`
  return `Couldn't send the test trace. ${connectionMessage(tool, values, result)}`
}

// ── Checking values before a save ─────────────────────────────

/** The longest value a setting may hold. Far above any real address, key
 * or header set; it only stops a pasted file being saved. */
const MAX_VALUE_LENGTH = 4096

/** A setting's label inside a sentence: lowercase first letter, unless it
 * starts with the tool's name ("the Phoenix address", "the link address"). */
function labelInSentence(tool: TracingToolAdapter, setting: ToolSetting): string {
  if (setting.label.startsWith(tool.label)) return setting.label
  return setting.label.charAt(0).toLowerCase() + setting.label.slice(1)
}

function withArticle(label: string): string {
  return /^[aeiou]/i.test(label) ? `an ${label}` : `a ${label}`
}

function joinAnd(items: string[]): string {
  if (items.length <= 1) return items.join('')
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
}

/** Why `value` cannot be saved for `setting`, or null when it can. */
export function checkSettingValue(tool: TracingToolAdapter, setting: ToolSetting, value: string): string | null {
  if (value.length > MAX_VALUE_LENGTH) return `The ${labelInSentence(tool, setting)} is too long. Nothing was saved.`
  if (setting.url) {
    let ok = false
    try {
      const u = new URL(value)
      ok = u.protocol === 'http:' || u.protocol === 'https:'
    } catch { /* not a web address */ }
    if (!ok) return `The ${labelInSentence(tool, setting)} must start with http:// or https://. Nothing was saved.`
  }
  if (setting.headers) {
    const parsed = parseHeaderSetting(value)
    if (!parsed.ok && parsed.problem === 'authorization') {
      const keySetting = tool.settings.find((s) => s.secret && !s.headers)
      return `Leave Authorization out of the headers. Put the key in ${keySetting?.label ?? 'the key setting'} instead. Nothing was saved.`
    }
    if (!parsed.ok) {
      return 'Headers must be names and values in quotes, inside braces, like {"X-Team": "qa"}. Every value needs quotes, numbers too. Nothing was saved.'
    }
  }
  return null
}

/** Why a layer cannot be saved because the tool traces would go to lacks
 * a required setting, or null. The tool is the resolved choice: saved on
 * the page, or `TRACING_TOOL` when nothing is saved, so removing the last
 * key of a tool the settings file picks is refused too. Only that tool is
 * held to this: the other cards may be half filled in.
 *
 * `before` is the layer in use before the save. A save that leaves the
 * tool missing nothing it had before is let through, so an install whose
 * settings file already names an incomplete tool can still save other
 * cards, or fill that tool in one field at a time. */
export function checkChosenToolComplete(
  layer: SavedTracingSettings,
  before: SavedTracingSettings | null = null,
): string | null {
  const status = tracingStatus(layer)
  if (status.state !== 'missing') return null
  const was = tracingStatus(before)
  if (was.state === 'missing' && was.tool.id === status.tool.id && status.missing.every((m) => was.missing.includes(m))) {
    return null
  }
  const labels = status.missing.map((name) => {
    const setting = status.tool.settings.find((s) => s.name === name)
    return withArticle(setting?.label ?? name)
  })
  return `${status.tool.label} needs ${joinAnd(labels)} before traces can go there. Nothing was saved.`
}
