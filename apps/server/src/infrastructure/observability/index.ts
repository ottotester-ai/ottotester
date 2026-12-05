/**
 * Observability module — public surface.
 *
 * Application code interacts with observability through these shapes:
 *   1. `getProvider()` — singleton ObservabilityProvider for runtime
 *      operations (open traces, attach scores, register PII bearers,
 *      build AI-SDK telemetry config, flush).
 *   2. Port types — vendor-neutral shapes the provider speaks
 *      (TraceHandle, RunTraceInput, StartedSpan, etc.).
 *   3. `initOtel()` — boot-time OTel SDK init, called once from the
 *      server entry point before any LLM call fires.
 *   4. Tracing tool status and trace links — which tool traces go to,
 *      and a run's link into it, for the Observability page.
 *
 * Tools: each tracing tool (Phoenix, Langfuse) is an adapter, and
 * `tracingTools.ts` holds the one list of them and the `TRACING_TOOL`
 * rule. Nothing outside the adapters and that list names a tool.
 * The PII redaction registry (`./redaction.ts`) and config fingerprint
 * (`./configFingerprint.ts`) are tool-neutral.
 */
import { OtelObservabilityProvider } from './otelProvider.js'
import type { ObservabilityProvider } from './provider.js'
import {
  tracingStatus,
  settingSource,
  settingFileValue,
  toolChoice,
  getSavedTracingLayer,
  TRACING_TOOL_SETTING,
  TRACING_TOOLS,
  TRACING_OFF,
  type SettingSource,
} from './tracingTools.js'

// ── Provider singleton ────────────────────────────────────────
//
// Lazy singleton — constructed on first access so module evaluation
// order isn't load-bearing. One implementation; which tool it sends to
// is the adapters' business, not a different provider.

let _provider: ObservabilityProvider | null = null

export function getProvider(): ObservabilityProvider {
  if (!_provider) {
    _provider = new OtelObservabilityProvider()
  }
  return _provider
}

/** Reset the singleton. Tests use this between cases to avoid
 * carrying state across tests; production code never calls it. */
export function __resetProviderForTesting(): void {
  _provider = null
}

// ── Port types ────────────────────────────────────────────────

export type {
  ObservabilityProvider,
  TraceHandle,
  RunTraceInput,
  RunTraceOutput,
  ScanTraceInput,
  Phase,
  Agent,
  PhaseSpanInput,
  PhaseSpanOutput,
  AgentSpanInput,
  AgentSpanOutput,
  StartedSpan,
  ScoreInput,
  TelemetryOptionsInput,
  TelemetryOptions,
} from './provider.js'

// ── Tracing tool status and links ─────────────────────────────

/** Which tracing tool traces go to, in the shape a screen shows:
 *   - `on`: traces go to `tool`.
 *   - `off`: no tool is set up (or `TRACING_TOOL=off`).
 *   - `missing`: `TRACING_TOOL` names `tool`, which lacks `missing`.
 *   - `unknown`: `TRACING_TOOL` holds `value`, which names no tool.
 * Tool ids and labels come from the adapters; a screen hard-codes none. */
export type TracingToolSummary =
  | { state: 'on'; tool: { id: string; label: string } }
  | { state: 'off' }
  | { state: 'missing'; tool: { id: string; label: string }; missing: string[] }
  | { state: 'unknown'; value: string; setting: string }

export function getTracingToolSummary(): TracingToolSummary {
  const s = tracingStatus()
  switch (s.state) {
    case 'on':
      return { state: 'on', tool: { id: s.tool.id, label: s.tool.label } }
    case 'missing':
      return { state: 'missing', tool: { id: s.tool.id, label: s.tool.label }, missing: s.missing }
    case 'unknown':
      return { state: 'unknown', value: s.value, setting: TRACING_TOOL_SETTING }
    default:
      return { state: 'off' }
  }
}

/** The setting that picks the tracing tool and the values it takes, the
 * tool ids first and `off` last, for a screen that tells an operator how
 * to set it. */
export function tracingToolChoices(): { setting: string; choices: string[] } {
  return { setting: TRACING_TOOL_SETTING, choices: [...TRACING_TOOLS.map((t) => t.id), TRACING_OFF] }
}

/** A run's trace link (see `traceLinkFor` in `tracingTools.ts`). */
export { traceLinkFor } from './tracingTools.js'

// ── Tracing settings, for the Observability page ──────────────

/** One field of a tool's card. Secrets carry their source only, never a
 * value: not the saved one, not the settings file's. */
export interface TracingFieldView {
  name: string
  label: string
  help: string
  required: boolean
  secret: boolean
  url: boolean
  headers: boolean
  source: SettingSource
  /** The value in use. Not for secrets. */
  value?: string
  /** The value saved on the page, for the field's input. Not for secrets. */
  saved?: string
  /** The settings file's value, for the field's hint. Not for secrets. */
  fileValue?: string
}

export interface TracingToolView {
  id: string
  label: string
  /** Traces go to this tool now. */
  inUse: boolean
  fields: TracingFieldView[]
}

export interface TracingSettingsView {
  /** "Send traces to": the choice in use, where it comes from, and the
   * settings file's `TRACING_TOOL`, when set. */
  choice: { value: string; source: SettingSource; fileValue?: string }
  tools: TracingToolView[]
}

/** Every tool's card, drawn from its adapter's settings list, with each
 * field's source. The page hard-codes no tool and no field. */
export function getTracingSettingsView(): TracingSettingsView {
  const status = tracingStatus()
  const layer = getSavedTracingLayer()
  return {
    choice: toolChoice(),
    tools: TRACING_TOOLS.map((tool) => ({
      id: tool.id,
      label: tool.label,
      inUse: status.state === 'on' && status.tool.id === tool.id,
      fields: tool.settings.map((s) => {
        const source = settingSource(tool, s.name)
        const base: TracingFieldView = {
          name: s.name,
          label: s.label,
          help: s.help,
          required: s.required,
          secret: s.secret,
          url: s.url,
          headers: s.headers,
          source,
        }
        if (s.secret) return base
        const saved = layer?.tools[tool.id]?.[s.name]
        const fileValue = settingFileValue(s.name)
        const value = saved ?? fileValue
        return {
          ...base,
          ...(value ? { value } : {}),
          ...(saved ? { saved } : {}),
          ...(fileValue ? { fileValue } : {}),
        }
      }),
    })),
  }
}

export {
  findTool,
  readToolSettings,
  getSavedTracingLayer,
  checkSettingValue,
  checkChosenToolComplete,
  connectionMessage,
  testTraceMessage,
  type SavedTracingSettings,
  type SettingSource,
} from './tracingTools.js'
export type { TracingToolAdapter, ToolSetting } from './provider.js'
export { prepareTracing, commitTracing, sendTestTrace, type PreparedTracing } from './otelInit.js'

// ── Config fingerprint ────────────────────────────────────────

export { computeConfigFingerprint, type ConfigFingerprint } from './configFingerprint.js'

// ── Boot ──────────────────────────────────────────────────────

// OTel → the tracing tool that is on, over OTLP. Called once from the
// server boot path before any LLM call fires.
export { initOtel } from './otelInit.js'

// ── Error tracking ────────────────────────────────────────────
//
// Sentry SDK pointed at Sentry SaaS — error fingerprint / dedup /
// triage / auto-issue. The tracing tool owns the LLM trace surface;
// error tracking is its sibling concern (siblings because they
// cross-link via OTel trace IDs and the operator reads them from the
// same auto-filed GitHub issue body).
//
// `initErrorTracking` must run AFTER `initOtel` so the Sentry
// propagator + span processor see the registered OTel provider.
// `captureExplicit` is the seam application code uses at known-
// painful catch sites. `flushErrorTracking` is graceful shutdown.
// `expressErrorHandler` is the route-layer middleware.

export {
  initErrorTracking,
  captureExplicit,
  flushErrorTracking,
  expressErrorHandler,
} from './errorTracking.js'
