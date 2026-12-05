/**
 * Observability port — vendor-neutral interface for the observability
 * layer. One implementation, `otelProvider.ts`, sends spans through
 * OpenTelemetry to whichever tracing tool `tracingTools.ts` says is on.
 * Each tool is a `TracingToolAdapter` (bottom of this file) living in its
 * own file (`phoenix.ts`, `langfuse.ts`). Application code only imports
 * from this module and `index.ts`.
 *
 * Design constraints (enforce in review):
 *
 *   1. No vendor types appear in this file. Not as imports, not as
 *      method signatures, not as return shapes. The port describes the
 *      surface ottotester uses; implementations adapt their SDK to
 *      that surface internally.
 *
 *   2. `TraceHandle` is opaque. Callers obtain it from `startRunTrace`
 *      / `startScanTrace` and pass it back to `endRunTrace`; they MUST
 *      NOT inspect or cast it. Implementations cast their internal
 *      representation (e.g., a Langfuse trace client, an OTel span id)
 *      to `TraceHandle` on return, and back on input.
 *
 *   3. OTel types (`Span`, `Context` from `@opentelemetry/api`) are
 *      treated as framework-standard, not vendor-specific. They appear
 *      on the port surface for phase/agent spans because the AI SDK
 *      telemetry pipeline propagates parentage through OTel context,
 *      and callers legitimately need to wrap bodies in
 *      `context.with(ctx, ...)` so spans emitted inside (including the
 *      AI SDK's auto-instrumented LLM/tool spans) inherit the right
 *      parent.
 *
 *   4. No I/O, no env reads, no module-level state. This file is
 *      types-only. Implementations handle configuration, singleton
 *      lifecycle, and shutdown. See `infrastructure/observability/index.ts`
 *      for the `getProvider()` factory.
 *
 *   5. No ottotester domain concepts leak in. Score-name parsing,
 *      composite-score math, dimension normalization, and similar
 *      stay in `application/auditor/scoresService.ts`. The port
 *      surfaces raw score records and the consumer interprets them.
 */

import type { Span, Context } from '@opentelemetry/api'

// ── Opaque trace handle ─────────────────────────────────────────
//
// Callers receive a `TraceHandle` from `startRunTrace` /
// `startScanTrace`, hold onto it through the run, and pass it back to
// `endRunTrace` at the end. The shape is opaque on purpose:
// implementations cast their internal trace representation to
// `TraceHandle` on return, and cast back to the concrete type when the
// handle is passed in. Application code can store it, pass it through
// context, or discard it — but cannot inspect it.

declare const __traceHandleBrand: unique symbol

export interface TraceHandle {
  readonly [__traceHandleBrand]: never
}

// ── Phase + agent enums ─────────────────────────────────────────
//
// Two-level trace hierarchy names. Owned by the port (not by an
// implementation) so every provider sees the same vocabulary.

/** Pipeline stage (gerund-named). Opened by the orchestrator around
 * each phase body. `analysis` is reserved for a future overall-intent
 * auditor — no caller today. */
export type Phase = 'planning' | 'generation' | 'healing' | 'analysis'

/** Worker that performed the work inside a phase (actor-named). */
export type Agent =
  | 'planner'
  | 'generator'
  | 'healer'
  | 'extractor'
  | 'auditor'

// ── Run trace inputs / outputs ──────────────────────────────────

export interface RunTraceInput {
  runId: string
  variantId?: string
  applicationId?: string
  /** Human-readable application name (e.g., `Application.name`). Used
   * in the trace title; falls back to `applicationId` when absent. */
  appName?: string
  /** Human-readable variant label (e.g., the variant baseUrl hostname).
   * Used in the trace title; falls back to `variantId` when absent. */
  variantLabel?: string
  /** End-user identifier surfaced to the observability backend. For
   * HTTP-route runs, the app user's email; scheduler runs that have no
   * end user leave it undefined. */
  userId?: string
  /** Workspace this run belongs to. Surfaced as a tag/attribute so
   * dashboards can filter by tenant without reading metadata. */
  workspaceId?: string
  metadata?: Record<string, unknown>
}

export interface RunTraceOutput {
  success: boolean
  output?: unknown
  error?: string
}

export interface ScanTraceInput {
  /** baseUrl being scanned. */
  url: string
  /** Variant the scan was triggered for, when known. Lazy-backfill or
   * one-off `/scan` calls may omit this. */
  variantId?: string
  /** Application the variant belongs to, when known. */
  applicationId?: string
  metadata?: Record<string, unknown>
}

// ── Phase / agent span inputs ───────────────────────────────────

export interface PhaseSpanInput {
  phase: Phase
  metadata?: Record<string, unknown>
  /** The run whose trace this span belongs to. When given, the span is
   * started under the run's top span explicitly, instead of under
   * whatever OpenTelemetry context happens to be active. The run's top
   * span is never made the active context (that would be shared state
   * two runs in one process could both write), so a run-level span that
   * leaves this out starts a trace of its own. */
  parent?: TraceHandle | null
}

export interface PhaseSpanOutput {
  success: boolean
  iterations?: number
  output?: unknown
  error?: string
}

export interface AgentSpanInput {
  agent: Agent
  metadata?: Record<string, unknown>
  /** Same as `PhaseSpanInput.parent`: for an agent span the orchestrator
   * opens outside any phase. Inside a phase, leave it out; the phase's
   * context is the parent. */
  parent?: TraceHandle | null
}

export interface AgentSpanOutput {
  success: boolean
  iterations?: number
  output?: unknown
  error?: string
  /** Orchestrator contract: this stage is best-effort. When
   * `success: false` AND `softFailure: true`, the implementation must
   * record the `error` as a diagnostic attribute on the span but MUST
   * NOT set OTel status to ERROR and MUST NOT call `recordException`.
   * Soft failures propagating through OTel status pollute every other
   * span in the trace and mask the real signal. The "best-effort"
   * contract on the optional secondary stages (auditor judges, hint
   * adoption, etc.) belongs at the OTel layer too, not just in the
   * orchestrator's try/catch. */
  softFailure?: boolean
}

/** Started phase/agent span plus the OTel `Context` value the caller
 * must hand to `context.with(...)` to make the span the active OTel
 * parent for everything emitted inside the callback. Callers retain
 * `span` separately so they can call `endPhaseSpan` / `endAgentSpan`
 * in their `finally`. */
export interface StartedSpan {
  span: Span
  ctx: Context
  /** Start mark on a monotonic clock, so the close can report how long
   * the span was open without the caller timing it independently.
   *
   * Milliseconds since an arbitrary origin — meaningful only as a
   * difference, never as a timestamp. The provider picks the clock; it is
   * monotonic so an NTP correction mid-run cannot land in a reported
   * duration or make one negative.
   *
   * Duration used to be measured by hand-rolled brackets beside two of the
   * five agent spans, which is why three agents reported 0.0s while the
   * generator reported 460s. Carrying the mark on the span makes the
   * measurement a property of opening one. */
  startedAtMs: number
}

// ── Scores ──────────────────────────────────────────────────────

export interface ScoreInput {
  /** Pipeline run id. Becomes the score's primary association on the
   * observability backend (Langfuse `traceId`, Phoenix annotation
   * parent — provider-specific resolution happens inside the impl). */
  runId: string
  /** Score name. ottotester convention is
   * `auditor.<stage>.<slug>.<dimension>` (set in
   * `auditor/stages/generator.ts`); the provider is naming-agnostic
   * and stores whatever it receives. */
  name: string
  value: number
  /** Optional rationale, shown alongside the value in the debug UI. */
  comment?: string
}

// ── AI SDK telemetry attachment ─────────────────────────────────
//
// AI SDK's `telemetry` and `runtimeContext` options are the seam where
// auto-instrumented LLM-call spans get tagged with call-site identity and
// the run. Parentage comes from OTel context propagation alone. The
// provider builds both so call sites only declare intent.

export interface TelemetryOptionsInput {
  /** Becomes AI SDK `functionId`, the primary call-site identifier
   * surfaced as a group-by dimension in the debug UI. Convention:
   * `agent:<name>[:<kind>]` (e.g. `agent:planner`,
   * `agent:extractor:gen-hints`). Optional — single-shot wrapper
   * call sites may not have a stable identifier; when omitted, AI
   * SDK falls back to its own root-span name. */
  functionId?: string
  /** Pipeline run id to associate the generation with. Optional —
   * calls outside a pipeline run (one-off scanner calls, etc.) omit
   * this and the generation lands unattached. */
  runId?: string
}

/** The two fields the LLM wrapper spreads into an AI SDK call: `telemetry`
 * goes to its `telemetry` option and `runtimeContext` to its
 * `runtimeContext` option. Both are shaped so they drop in without a cast;
 * the AI SDK type is not named here.
 *
 * The run id rides in `runtimeContext`, named in
 * `telemetry.includeRuntimeContext`, because AI SDK 7 has no per-call
 * metadata: a runtime-context key it is told to record lands on each span
 * as `ai.settings.context.<key>`, which the OpenInference processor shows
 * as the span's metadata. */
export interface TelemetryOptions {
  telemetry: {
    isEnabled: boolean
    functionId?: string
    includeRuntimeContext?: Record<string, boolean>
  }
  runtimeContext?: Record<string, string>
}

// ── The port ────────────────────────────────────────────────────

export interface ObservabilityProvider {
  /** True when the implementation is configured and operational.
   * False when required env is missing or the SDK was disabled at boot.
   * Callers can short-circuit work that's pointless without a sink
   * (e.g., skip serializing a large metadata payload). */
  readonly enabled: boolean

  /** The id of the tracing tool (an adapter's `id`) a run's top span was
   * sent to, captured when `endRunTrace` ended it; before that, the tool
   * in use now. Null for a null handle, or when tracing was off as the
   * span ended. The orchestrator saves it beside the run's trace id, so
   * the run's link points at the tool that has its trace, even when the
   * settings change between the span ending and the run being saved. */
  toolIdOf(handle: TraceHandle | null): string | null

  // ─ Trace lifecycle ─

  /** Open the per-run trace. Returns `null` when the provider is
   * disabled. The returned handle is opaque; callers store it and
   * pass it to `endRunTrace`. */
  startRunTrace(input: RunTraceInput): TraceHandle | null

  /** Close the per-run trace. No-op when `handle` is null. */
  endRunTrace(handle: TraceHandle | null, result: RunTraceOutput): void

  /** The run's OpenTelemetry trace id (32 hex characters), or null for a
   * null handle. Every tracing tool keys a trace by this id, so it is
   * what a run saves for its trace link. The handle itself stays opaque:
   * this is the one fact about it a caller may read. */
  traceIdOf(handle: TraceHandle | null): string | null

  /** Open a per-scan trace. Used by the scanner; not nested under a
   * run trace because scans happen at variant-creation / rescan time,
   * not inside a pipeline run. Returns `null` when disabled.
   *
   * Symmetric with `startPhaseSpan` / `startAgentSpan`: returns
   * `{ span, ctx }` so callers can wrap sub-spans in
   * `context.with(ctx, ...)` for correct OTel parentage. The scanner
   * uses this to nest its `scan-call-1`, `tavily-search`, etc.
   * sub-spans under the scan trace. */
  startScanTrace(input: ScanTraceInput): StartedSpan | null

  /** Close a per-scan trace. Records the scan output as span
   * attributes + sets status. No-op contract is on the caller — the
   * caller should only invoke this when `startScanTrace` returned
   * non-null. */
  endScanTrace(span: Span, result: RunTraceOutput): void

  // ─ Span hierarchy (OTel-shaped) ─

  /** Open a `phase:*` span, under `input.parent` (the run) when given,
   * else under the currently-active OTel context. Caller wraps the body
   * in `context.with(returned.ctx, ...)` so spans emitted inside (agent
   * spans, AI-SDK telemetry spans) nest correctly. */
  startPhaseSpan(input: PhaseSpanInput): StartedSpan

  /** Close a `phase:*` span. Records iteration count + error status. */
  endPhaseSpan(span: Span, result: PhaseSpanOutput): void

  /** Open an `agent:*` span. Same shape and contract as
   * `startPhaseSpan`; under the orchestrator's `context.with(phaseCtx,
   * ...)` wrapping, the new span's OTel parent is the surrounding
   * `phase:*` span. */
  startAgentSpan(input: AgentSpanInput): StartedSpan

  /** Close an `agent:*` span. Records iteration count + error status, and
   * returns how long the span was open in ms so the caller can
   * account for it. Returns `undefined` when the span carried no start
   * mark — a caller that built one by hand rather than via
   * `startAgentSpan`. The observability layer deliberately does NOT record
   * the duration itself: that would mean importing the token tracker from
   * `application/`, inverting the layering. */
  endAgentSpan(span: Span, result: AgentSpanOutput, startedAtMs?: number): number | undefined

  // ─ PII redaction ─

  /** Register `bearers` as strings to mask out of any emitted payload.
   * Strings shorter than 4 characters are ignored (too short to be a
   * real secret; high false-positive rate). Returns a disposer the
   * caller invokes when the run ends so the bearer set drains. */
  registerActiveBearers(bearers: readonly string[]): () => void

  // ─ Auditor scores ─

  /** Record one score under a run. The provider holds it until the run's
   * trace is sent, then hands it to the tool's adapter, which attaches it
   * its own way (Phoenix: a note on the run's top span; Langfuse: a score
   * on the trace). Best-effort: failures must not surface as a pipeline
   * error. Scores are read back from Mongo, never from the tool. */
  recordScore(input: ScoreInput): Promise<void>

  // ─ AI SDK telemetry attachment ─

  /** Build the `telemetry` and `runtimeContext` options AI SDK expects.
   * Call sites only declare intent (`functionId`, `runId`); the provider
   * decides how the run reaches the span. */
  buildTelemetryOptions(input: TelemetryOptionsInput): TelemetryOptions

  // ─ Shutdown ─

  /** Drain any buffered events. Called on graceful shutdown
   * (SIGTERM / SIGINT) and at the end of long-running batch entry
   * points. Best-effort: must not throw. */
  flush(): Promise<void>
}

// ── Tracing tool adapters ───────────────────────────────────────
//
// Everything that differs between tracing tools lives behind this one
// shape, one adapter per tool (`phoenix.ts`, `langfuse.ts`). The list of
// adapters in `tracingTools.ts` is the only place that names the tools;
// the sender, the screens and the settings read go through the list.
// A new tool is one adapter file plus one line there, and the shared
// contract test (`__tests__/tracingTools.contract.test.ts`) runs it
// through the same checks as the others.
//
// Adapters take their setting values as an argument and never read the
// environment themselves. The values come from `tracingTools.ts`, which
// lays settings saved on the Observability page over the settings file,
// so an adapter never knows which of the two a value came from.

/** One setting a tracing tool reads. The list is also what the
 * Observability page draws each tool's card from, so the label and help
 * are written for an operator, not a contributor. */
export interface ToolSetting {
  /** The name in the settings file, e.g. `LANGFUSE_SECRET_KEY`. */
  name: string
  /** Tracing to this tool cannot work without it. */
  required: boolean
  /** A key, password or header set: never shown back once saved. */
  secret: boolean
  /** The value is a web address and must start with http:// or https://. */
  url: boolean
  /** The value is extra request headers, written as a JSON object of
   * text values, without `Authorization` (the tool's key sets that). */
  headers: boolean
  label: string
  help: string
}

/** A tool's setting values, keyed by setting name. Settings with no
 * value are absent, never empty strings. */
export type ToolSettingValues = Readonly<Record<string, string>>

/** Where the OpenTelemetry exporter sends a tool's traces. */
export interface TraceDestination {
  /** The full traces address, path included. */
  url: string
  /** Sent with every export, the sign-in header among them. */
  headers: Record<string, string>
}

/** The finished run trace a tool's scores attach to. */
export interface RunTraceRef {
  runId: string
  /** OpenTelemetry trace id, 32 hex characters. */
  traceId: string
  /** The run's top span, 16 hex characters. */
  rootSpanId: string
}

/** How a batch of score posts went. One summary per run, so a refused
 * key logs one line rather than one per score. */
export interface ScorePostOutcome {
  failed: number
  /** The last failure, in words a log reader can act on. */
  lastError?: string
}

/** Why a tool could not be reached or used. A fixed list on purpose: the
 * words a screen or log shows are built from it (`connectionMessage` in
 * `tracingTools.ts`), never from text the other end sent back. */
export type ConnectionProblem = 'unreachable' | 'refused' | 'not-this-tool' | 'timeout'

/** A connection test's answer. */
export type ConnectionResult = { ok: true } | { ok: false; problem: ConnectionProblem }

export interface TracingToolAdapter {
  /** Stable id: the `TRACING_TOOL` value that selects this tool, and the
   * value a run saves as `traceTool`. Lowercase, never renamed. */
  readonly id: string
  /** The tool's name as an operator reads it: "Open in <label>". */
  readonly label: string
  readonly settings: readonly ToolSetting[]
  /** Where traces go and how to sign in. Called only with every required
   * setting present. */
  destination(values: ToolSettingValues): TraceDestination
  /** Resource attributes the tool reads off each trace, beyond the
   * shared ones (Phoenix files traces under a project named here). */
  resourceAttributes?(values: ToolSettingValues): Record<string, string>
  /** Attach the auditor's scores to a finished run trace, or
   * `'not supported'`. Called after the trace has been sent. */
  readonly recordScores:
    | ((values: ToolSettingValues, run: RunTraceRef, scores: readonly ScoreInput[]) => Promise<ScorePostOutcome>)
    | 'not supported'
  /** The address a browser opens for one trace, or `'none'` for a tool
   * with no trace pages. The function may answer null when this install
   * cannot build one (no link address set, or the tool did not answer a
   * lookup). */
  readonly traceUrl: ((values: ToolSettingValues, traceId: string) => Promise<string | null>) | 'none'
  /** Ask the tool whether it is reachable, takes these settings, and is
   * this tool rather than something else answering at the address. */
  testConnection(values: ToolSettingValues): Promise<ConnectionResult>
  /** The sentence shown when the tool refuses the keys, naming the
   * fields to check. */
  readonly refusedMessage: string
  /** Where to look for the test trace once it is sent, as one sentence. */
  testTraceHint(values: ToolSettingValues): string
}
