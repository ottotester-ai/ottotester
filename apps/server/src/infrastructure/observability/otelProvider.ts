/**
 * The observability provider: the one implementation of the
 * `ObservabilityProvider` port, sending spans through OpenTelemetry to
 * whichever tracing tool is on.
 *
 * Its span calls are plain OpenTelemetry and know no tool. `otelInit.ts`
 * builds the exporter for the tool that is on; this file opens and
 * closes the run, phase and agent spans, and at the end of a run hands
 * the auditor's scores to that tool's adapter. Everything that differs
 * between tools (where traces go, how scores attach, how a trace link
 * looks) lives in the adapters (`phoenix.ts`, `langfuse.ts`), chosen
 * through `tracingTools.ts`.
 *
 * Moved here from `phoenix.ts`, which used to be the provider and the
 * Phoenix specifics in one file. The span code is unchanged apart from
 * the explicit `parent` below.
 *
 * Trace shape:
 *   - `TraceHandle` from `startRunTrace` is the run's top OTel span, cast
 *     to the opaque port type. `traceIdOf` reads its trace id, the one
 *     fact about it callers may have.
 *   - Phase spans, and agent spans opened outside a phase, take the run's
 *     handle as `parent` and start under the top span explicitly. The top
 *     span is never made the active context: that would be shared state,
 *     and two runs in one process could pick up each other's spans.
 *   - AI SDK spans nest under the agent span through
 *     `context.with(agentCtx, ...)`, as before.
 *
 * Scores: the auditor records scores mid-run, but the simple
 * span processor exports a span only when it ends, and the run's top
 * span ends last. A tool asked to attach a score to a trace it has not
 * received yet refuses it, so `recordScore` buffers by top-span id and
 * `endRunTrace` ends the span, flushes it, then drains the buffer into
 * the tool's adapter. Best-effort: Mongo BI holds the durable copy, and
 * scores are never read back from the tool.
 *
 * OpenInference attributes (`openinference.span.kind` on every span the
 * provider opens) are what the export filter in `otelInit.ts` keys on to
 * keep web and database spans out of the tool.
 *
 * Custom attributes: `ottotester.run.id` (top span; on AI SDK spans it is
 * the runtime-context key of that name, `ai.settings.context.ottotester.run.id`,
 * which the OpenInference processor shows as `metadata.ottotester.run.id`),
 * `ottotester.variant.id` / `.application.id` / `.workspace.id` (tenant
 * filters), `ottotester.phase.name` / `ottotester.scan.host` (diagnostic).
 */
import {
  trace as otelTrace,
  context as otelContext,
  SpanStatusCode,
  type Context,
  type Span,
} from '@opentelemetry/api'

import type {
  ObservabilityProvider,
  TraceHandle,
  RunTraceInput,
  RunTraceOutput,
  ScanTraceInput,
  PhaseSpanInput,
  PhaseSpanOutput,
  AgentSpanInput,
  AgentSpanOutput,
  StartedSpan,
  ScoreInput,
  TelemetryOptionsInput,
  TelemetryOptions,
} from './provider.js'
import { registerActiveBearers as registerActiveBearersImpl } from './redaction.js'
import { flushOtelSDK, currentTraceSetup, type TraceSetup } from './otelInit.js'
import { activeTool } from './tracingTools.js'
import { monotonicNowMs, elapsedSinceMark } from '@server/infrastructure/spanTiming.js'

const tracer = otelTrace.getTracer('ottotester')

/** The runtime-context key an AI SDK call carries its run id under. The
 * same name as the run's top-span attribute, so one query finds both. */
export const RUN_ID_CONTEXT_KEY = 'ottotester.run.id'

// ── Run-id → top span map ──────────────────────────────────────
//
// Filled by `startRunTrace`, read by `recordScore` to find which run a
// score belongs to. Process-local. Entries are dropped
// `MAP_RETENTION_MS` after `endRunTrace`. `startScanTrace` does not add
// to it: the auditor never scores a scan.

interface RunRoot {
  spanId: string
  traceId: string
}

const runRoots = new Map<string, RunRoot>()

// The tool each ended top span was sent to (null when tracing was off as
// it ended), set in the same tick as `end()`. Read by `toolIdOf`, so the
// tool a run saves is the one that got its top span, not whichever is on
// when the run's figures are written later. Weak, so a finished run's
// span is not held.
const sentToBySpan = new WeakMap<Span, string | null>()

/** How long a finished run's entry is kept. Bounds growth in a
 * long-running process; nothing reads an entry after its run's drain. */
const MAP_RETENTION_MS = 60 * 60 * 1000

// ── Deferred score buffer ──────────────────────────────────────
//
// Keyed by top-span id: `endRunTrace` holds the closed span and drains
// without a reverse lookup.
const scoreBufferBySpanId = new Map<string, ScoreInput[]>()

// ── Helpers ────────────────────────────────────────────────────

/** JSON with a cycle-safe fallback. A span attribute set from caller
 * data must never throw, or the `*.error` attribute after it is lost. */
function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value)
  } catch {
    try {
      const seen = new WeakSet()
      return JSON.stringify(value, (_k, v) => {
        if (typeof v === 'object' && v !== null) {
          if (seen.has(v as object)) return '<cycle>'
          seen.add(v as object)
        }
        return v
      })
    } catch {
      return '<unserializable>'
    }
  }
}

function sanitizeForName(s: string): string {
  return s.replace(/[\/\\]+/g, '-').trim() || 'unknown'
}

/** Flatten metadata into OTel attributes (primitives only), prefixed
 * `metadata.` to stay out of reserved namespaces. */
function flattenMetadataAttrs(
  metadata: Record<string, unknown> | undefined,
): Record<string, string | number | boolean> {
  if (!metadata) return {}
  const out: Record<string, string | number | boolean> = {}
  for (const [k, v] of Object.entries(metadata)) {
    if (v === null || v === undefined) continue
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[`metadata.${k}`] = v
    } else {
      try {
        out[`metadata.${k}`] = JSON.stringify(v)
      } catch {
        // Skip unserializable values rather than crashing the emit path.
      }
    }
  }
  return out
}

/** The context a new run-level span starts in: under the run's top span
 * when a parent handle is given, else whatever is active. Builds a new
 * context value; the active context is never changed. */
function parentContext(parent: TraceHandle | null | undefined): Context {
  const active = otelContext.active()
  if (!parent) return active
  return otelTrace.setSpan(active, parent as unknown as Span)
}

/** Flush the just-ended top span, then hand every buffered score to the
 * adapter of the setup that span was sent to. Fired from `endRunTrace`
 * without waiting. One summary warn on failure, never one per score.
 *
 * `sentTo` is the setup in use when the top span ended, which is the
 * setup it was exported to: a note has to land beside its span. If the
 * install switched setups before the notes go out, they are dropped with
 * one line. Matching is on the whole setup (tool and values), so notes
 * never reach a different Phoenix server or Langfuse project. */
async function drainScoreBuffer(root: RunRoot, runId: string, sentTo: TraceSetup | null): Promise<void> {
  const buffered = scoreBufferBySpanId.get(root.spanId)
  // Claimed in one tick: every score is recorded inside a phase, and all
  // phases end before `endRunTrace` fires this, so no score can arrive
  // after it. Deleting first leaves no entry to leak.
  scoreBufferBySpanId.delete(root.spanId)
  if (!buffered || buffered.length === 0) return
  if (!sentTo || sentTo.tool.recordScores === 'not supported') return
  const active = { tool: sentTo.tool, values: sentTo.values }
  try {
    // Export the top span before attaching scores to its trace.
    await flushOtelSDK()
    if (currentTraceSetup()?.key !== sentTo.key) {
      console.warn(
        `[tracing] Tracing settings changed before run ${runId}'s scores were sent, so they were not sent to ${sentTo.tool.label}. The scores are still saved in OttoTester.`,
      )
      return
    }
    const outcome = await sentTo.tool.recordScores(
      active.values,
      { runId, traceId: root.traceId, rootSpanId: root.spanId },
      buffered,
    )
    if (outcome.failed > 0) {
      console.warn(
        `[tracing] ${active.tool.label} took ${buffered.length - outcome.failed} of ${buffered.length} scores for run ${runId}. Last problem: ${outcome.lastError ?? 'unknown'}`,
      )
    }
  } catch (err) {
    console.warn(
      `[tracing] Sending scores to ${active.tool.label} failed for run ${runId}: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

// ── Provider ───────────────────────────────────────────────────

export class OtelObservabilityProvider implements ObservabilityProvider {
  get enabled(): boolean {
    return activeTool() !== null
  }

  toolIdOf(handle: TraceHandle | null): string | null {
    if (!handle) return null
    const span = handle as unknown as Span
    if (sentToBySpan.has(span)) return sentToBySpan.get(span) ?? null
    return activeTool()?.tool.id ?? null
  }

  startRunTrace(input: RunTraceInput): TraceHandle | null {
    if (!this.enabled) return null
    const appPart = sanitizeForName(input.appName ?? input.applicationId ?? 'unknown')
    const variantPart = sanitizeForName(input.variantLabel ?? input.variantId ?? 'unknown')
    const span = tracer.startSpan(`test-run:${appPart}/${variantPart}`, {
      attributes: {
        'openinference.span.kind': 'CHAIN',
        'ottotester.run.id': input.runId,
        ...(input.variantId ? { 'session.id': input.variantId, 'ottotester.variant.id': input.variantId } : {}),
        ...(input.applicationId ? { 'ottotester.application.id': input.applicationId } : {}),
        ...(input.workspaceId ? { 'ottotester.workspace.id': input.workspaceId } : {}),
        ...(input.userId ? { 'user.id': input.userId } : {}),
        ...flattenMetadataAttrs(input.metadata),
      },
    })
    const { spanId, traceId } = span.spanContext()
    runRoots.set(input.runId, { spanId, traceId })
    return span as unknown as TraceHandle
  }

  endRunTrace(handle: TraceHandle | null, result: RunTraceOutput): void {
    if (!handle) return
    const span = handle as unknown as Span
    try {
      span.setAttribute('run.output', safeStringify(result.output ?? { success: result.success }))
      if (result.error) {
        span.setAttribute('run.error', result.error)
        span.recordException(new Error(result.error))
      }
      span.setStatus({
        code: result.success ? SpanStatusCode.OK : SpanStatusCode.ERROR,
        ...(result.error ? { message: result.error } : {}),
      })
      span.end()
      // Read in the same tick as `end()`, which exported the span: this
      // is the setup the top span went to.
      const sentTo = currentTraceSetup()
      sentToBySpan.set(span, sentTo?.tool.id ?? null)
      const { spanId, traceId } = span.spanContext()
      let runId: string | undefined
      for (const [id, root] of runRoots.entries()) {
        if (root.spanId === spanId) { runId = id; break }
      }
      // Fire-and-forget: observability must not hold up finishing the
      // run, and Mongo BI already has the durable copy of the scores.
      if (runId) void drainScoreBuffer({ spanId, traceId }, runId, sentTo)
      const timer = setTimeout(() => {
        if (runId) runRoots.delete(runId)
        // Safety net when the drain never ran.
        scoreBufferBySpanId.delete(spanId)
      }, MAP_RETENTION_MS)
      timer.unref()
    } catch {
      // Best-effort. Observability must not surface as a pipeline failure.
    }
  }

  traceIdOf(handle: TraceHandle | null): string | null {
    if (!handle) return null
    try {
      return (handle as unknown as Span).spanContext().traceId
    } catch {
      return null
    }
  }

  startScanTrace(input: ScanTraceInput): StartedSpan | null {
    if (!this.enabled) return null
    let host = 'unknown'
    try { host = new URL(input.url).hostname } catch { /* keep 'unknown' */ }
    const span = tracer.startSpan(`variant-scan:${host}`, {
      attributes: {
        'openinference.span.kind': 'CHAIN',
        'ottotester.scan.host': host,
        ...(input.variantId ? { 'ottotester.variant.id': input.variantId } : {}),
        ...(input.applicationId ? { 'ottotester.application.id': input.applicationId } : {}),
        ...flattenMetadataAttrs(input.metadata),
      },
    })
    const ctx = otelTrace.setSpan(otelContext.active(), span)
    return { span, ctx, startedAtMs: monotonicNowMs() }
  }

  endScanTrace(span: Span, result: RunTraceOutput): void {
    try {
      span.setAttribute('scan.output', safeStringify(result.output ?? { success: result.success }))
      if (result.error) {
        span.setAttribute('scan.error', result.error)
        span.recordException(new Error(result.error))
      }
      span.setStatus({
        code: result.success ? SpanStatusCode.OK : SpanStatusCode.ERROR,
        ...(result.error ? { message: result.error } : {}),
      })
      span.end()
    } catch {
      // Best-effort.
    }
  }

  startPhaseSpan(input: PhaseSpanInput): StartedSpan {
    const parentCtx = parentContext(input.parent)
    const span = tracer.startSpan(`phase:${input.phase}`, {
      attributes: {
        'openinference.span.kind': 'CHAIN',
        'ottotester.phase.name': input.phase,
        ...flattenMetadataAttrs(input.metadata),
      },
    }, parentCtx)
    const ctx = otelTrace.setSpan(parentCtx, span)
    return { span, ctx, startedAtMs: monotonicNowMs() }
  }

  endPhaseSpan(span: Span, result: PhaseSpanOutput): void {
    try {
      span.setAttribute('phase.output', safeStringify(result.output ?? { success: result.success, iterations: result.iterations }))
      if (typeof result.iterations === 'number') {
        span.setAttribute('phase.iterations', result.iterations)
      }
      if (result.error) {
        span.setAttribute('phase.error', result.error)
        span.recordException(new Error(result.error))
      }
      span.setStatus({
        code: result.success ? SpanStatusCode.OK : SpanStatusCode.ERROR,
        ...(result.error ? { message: result.error } : {}),
      })
      span.end()
    } catch {
      // Best-effort.
    }
  }

  startAgentSpan(input: AgentSpanInput): StartedSpan {
    const parentCtx = parentContext(input.parent)
    const span = tracer.startSpan(`agent:${input.agent}`, {
      attributes: {
        'openinference.span.kind': 'AGENT',
        'agent.name': input.agent,
        ...flattenMetadataAttrs(input.metadata),
      },
    }, parentCtx)
    const ctx = otelTrace.setSpan(parentCtx, span)
    return { span, ctx, startedAtMs: monotonicNowMs() }
  }

  endAgentSpan(span: Span, result: AgentSpanOutput, startedAtMs?: number): number | undefined {
    // Computed first and returned from every exit: the soft-failure
    // branch returns early, and must still report how long it ran.
    const elapsed = elapsedSinceMark(startedAtMs)
    try {
      span.setAttribute('agent.output', safeStringify(result.output ?? { success: result.success, iterations: result.iterations }))
      if (typeof result.iterations === 'number') {
        span.setAttribute('agent.iterations', result.iterations)
      }
      // A soft failure is recorded as a diagnostic, but leaves the
      // OTel status alone so it does not mark every span above it failed.
      if (result.softFailure && !result.success) {
        if (result.error) {
          span.setAttribute('agent.softError', result.error)
        }
        span.setStatus({ code: SpanStatusCode.OK })
        span.end()
        return elapsed
      }
      if (result.error) {
        span.setAttribute('agent.error', result.error)
        span.recordException(new Error(result.error))
      }
      span.setStatus({
        code: result.success ? SpanStatusCode.OK : SpanStatusCode.ERROR,
        ...(result.error ? { message: result.error } : {}),
      })
      span.end()
    } catch {
      // Best-effort: a telemetry failure must never fail the run.
    }
    return elapsed
  }

  registerActiveBearers(bearers: readonly string[]): () => void {
    return registerActiveBearersImpl(bearers)
  }

  async recordScore(input: ScoreInput): Promise<void> {
    if (!this.enabled) return
    const root = runRoots.get(input.runId)
    if (!root) {
      // No open run trace for this run in this process: recorded without
      // `startRunTrace`, or after a restart. Mongo BI still has it.
      console.warn(
        `[tracing] recordScore: no open trace for run ${input.runId} (score ${input.name}); not sent to the tracing tool`,
      )
      return
    }
    // Buffered until the run's trace is sent; see the file header.
    const buf = scoreBufferBySpanId.get(root.spanId) ?? []
    buf.push(input)
    scoreBufferBySpanId.set(root.spanId, buf)
  }

  buildTelemetryOptions(input: TelemetryOptionsInput): TelemetryOptions {
    // Hierarchy comes from OTel parent ids alone. `runId` rides along as
    // the runtime-context key `ottotester.run.id`, recorded on each AI SDK
    // span, so each span can be filtered by run. `isEnabled` gates the AI
    // SDK's spans and their input/output capture, which costs
    // serialization work even when no tool is on.
    return {
      telemetry: {
        isEnabled: this.enabled,
        ...(input.functionId ? { functionId: input.functionId } : {}),
        ...(input.runId ? { includeRuntimeContext: { [RUN_ID_CONTEXT_KEY]: true } } : {}),
      },
      ...(input.runId ? { runtimeContext: { [RUN_ID_CONTEXT_KEY]: input.runId } } : {}),
    }
  }

  async flush(): Promise<void> {
    // No-op when the SDK never started.
    await flushOtelSDK()
  }
}
