/**
 * OpenTelemetry init — wires the AI SDK's spans (registered once through
 * `@ai-sdk/otel`), and the provider's run/phase/agent spans, through to the tracing
 * tool that is on, via the OpenInference span processor and a standard
 * OTLP/HTTP protobuf exporter. (Protobuf, not the JSON `-otlp-http`
 * variant: Phoenix's `/v1/traces` accepts protobuf only and answers 415
 * to JSON. Langfuse takes either.)
 *
 * Which tool, where its traces go and how to sign in all come from the
 * tool's adapter, picked by `tracingTools.ts`; nothing here names a tool.
 *
 * Pipeline (registration order matters for SpanProcessor.onEnd):
 *
 *   1. PiiRedactionSpanProcessor — scrubs registered bearer tokens
 *      from span attributes + events before any export-side processor
 *      sees them, so no tool ever receives them.
 *
 *   2. OpenInferenceBatchSpanProcessor — translates AI SDK
 *      `gen_ai.*` spans into OpenInference semantic
 *      conventions (openinference.span.kind = LLM/TOOL/AGENT/CHAIN,
 *      llm.model, tool.name, etc.) and sends them in batches via the
 *      OTLP exporter, wrapped in `AgentTraceExporter` below.
 *
 *      Batches, not one send per span. The OTLP exporter refuses a send
 *      while 30 of its own are still waiting for an answer ("Concurrent
 *      export limit reached"), and the span is lost. Sending each span on
 *      its own hit that limit in an ordinary run whenever the tracing tool
 *      answered slowly. The batch processor has one send out at a time.
 *
 * Trace parentage is OTel `parent_span_id` alone. AI SDK calls inside
 * `context.with(agentSpanCtx, ...)` nest under their agent span through
 * OTel context propagation.
 *
 * Switching: the SDK always starts, and its exporter is a switch
 * (`AgentTraceExporter`) holding the setup in use, or none when tracing
 * is off. A save on the Observability page prepares the new setup, writes
 * it, then commits it (`prepareTracing`, `commitTracing`), with no
 * restart. The provider's `enabled` reads the same rule, so both share
 * one switch.
 */
import { NodeSDK } from '@opentelemetry/sdk-node'
// `-proto`, not `-http`. The `-http` package serializes spans as JSON;
// Phoenix's `/v1/traces` endpoint accepts protobuf only and returns
// 415 on JSON payloads. Both packages send over HTTP — the suffix
// names the wire format, not the transport.
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto'
import { OpenInferenceBatchSpanProcessor, enrichSpanWithOpenInference } from '@arizeai/openinference-vercel'
import { OpenTelemetry } from '@ai-sdk/otel'
import { registerTelemetry } from 'ai'
import { resourceFromAttributes, type Resource } from '@opentelemetry/resources'
import { ATTR_SERVICE_NAME } from '@opentelemetry/semantic-conventions'
import { SemanticConventions } from '@arizeai/openinference-semantic-conventions'
import { trace as otelTrace, ProxyTracerProvider } from '@opentelemetry/api'
import { TracerProvider, type ReadableSpan, type SpanExporter } from '@opentelemetry/sdk-trace'

/** The `(result) => void` callback shape `SpanExporter.export` takes —
 * derived from the interface so we don't need a direct
 * `@opentelemetry/core` import just for the `ExportResult` type. */
type ExportResultCallback = Parameters<SpanExporter['export']>[1]

import { PiiRedactionSpanProcessor } from './piiRedactionProcessor.js'
import type { ConnectionProblem, ConnectionResult, ToolSettingValues, TracingToolAdapter } from './provider.js'
import {
  tracingStatus,
  tracingProblem,
  setSavedTracingLayer,
  connectionMessage,
  TEST_TRACE_NAME,
  type SavedTracingSettings,
  type TracingStatus,
} from './tracingTools.js'

let _sdk: NodeSDK | null = null

/** The attribute key the OpenInference processor stamps on AI spans
 * (`openinference.span.kind` → LLM / AGENT / TOOL / CHAIN / …). A span
 * that carries it is part of the LLM/agent trace tree; a span that
 * doesn't (HTTP, DB/mongoose, auth, outbox pollers) is infra noise. */
const OI_SPAN_KIND = SemanticConventions.OPENINFERENCE_SPAN_KIND

/**
 * Keep only the LLM/agent trace tree for the tracing tool. True
 * iff the span carries the OpenInference span-kind attribute — set by the
 * OpenInference processor on AI/agent/tool/chain spans before export,
 * and absent on the HTTP/DB/poller spans that Sentry's auto-
 * instrumentation creates on the shared OTel provider. Tracing tools are
 * for LLM observability; the infra spans go to Sentry APM (see
 * `errorTracking.ts`) or are dropped. Exported for unit tests.
 */
export function isAgentTraceSpan(attributes: Record<string, unknown> | undefined): boolean {
  return !!attributes && attributes[OI_SPAN_KIND] !== undefined
}

/** At most one export-failure line per this long, so a tool that keeps
 * refusing does not flood the log with one line per span. */
const EXPORT_FAILURE_LOG_INTERVAL_MS = 60_000
let lastExportFailureLogAt = 0

/** Log a failed export in plain words, at most once a minute. A refused
 * sign-in says so; anything else gives the exporter's message. Exported
 * for unit tests. */
export function reportExportFailure(label: string, error: unknown, now = Date.now()): void {
  if (now - lastExportFailureLogAt < EXPORT_FAILURE_LOG_INTERVAL_MS) return
  lastExportFailureLogAt = now
  const status = (error as { code?: unknown } | undefined)?.code
  if (status === 401 || status === 403) {
    console.warn(`[tracing] ${label} refused the keys (status ${status}), so traces are not being saved. Check ${label}'s settings.`)
    return
  }
  const message = error instanceof Error ? error.message : String(error ?? 'unknown error')
  console.warn(`[tracing] ${label} did not take a trace: ${message}`)
}

/** Reset the once-a-minute clock. Tests only. */
export function __resetExportFailureLogForTesting(): void {
  lastExportFailureLogAt = 0
}

// ── Setups: one tool's exporter, ready to use ─────────────────

/** Everything needed to send to one tool: its exporter, and the values it
 * was built from. */
export interface TraceSetup {
  tool: TracingToolAdapter
  values: ToolSettingValues
  /** The same tool with the same values gives the same key. Score notes
   * compare keys to tell whether the setup a run's top span went to is
   * still the one in use. */
  key: string
  exporter: SpanExporter
  /** Resource attributes this tool reads off each batch (Phoenix's
   * project), added by the switch below. */
  resource: Record<string, string>
}

/** A stable key for one tool and its values, secrets included. Kept in
 * memory only. */
export function setupKey(tool: TracingToolAdapter, values: ToolSettingValues): string {
  const entries = Object.entries(values).sort(([a], [b]) => a.localeCompare(b))
  return `${tool.id}\n${JSON.stringify(entries)}`
}

/** Build the exporter for `tool`. Registers nothing and sends nothing, so
 * a save can build first and only then write. Throws when the
 * destination cannot be built. */
export function buildTraceSetup(tool: TracingToolAdapter, values: ToolSettingValues): TraceSetup {
  const destination = tool.destination(values)
  // Throws on an address that does not parse, before any exporter exists.
  new URL(destination.url)
  const exporter = new OTLPTraceExporter({
    url: destination.url,
    ...(Object.keys(destination.headers).length > 0 ? { headers: destination.headers } : {}),
  })
  return {
    tool,
    values,
    key: setupKey(tool, values),
    exporter,
    resource: tool.resourceAttributes?.(values) ?? {},
  }
}

// Merged resources, one per (span resource, setup), so the serializer,
// which groups spans by resource, puts a batch under one resource.
const mergedResources = new WeakMap<Resource, Map<string, Resource>>()

/** The span as the tool should see it: the same span, with the setup's
 * resource attributes added. The server's resource is fixed when it
 * starts; adding these per batch is what lets a changed Phoenix project
 * apply with no restart. A plain copy, not a wrapper: the exporter only
 * reads these fields. */
function withSetupResource(span: ReadableSpan, setup: TraceSetup): ReadableSpan {
  if (Object.keys(setup.resource).length === 0) return span
  let bySetup = mergedResources.get(span.resource)
  if (!bySetup) {
    bySetup = new Map()
    mergedResources.set(span.resource, bySetup)
  }
  let resource = bySetup.get(setup.key)
  if (!resource) {
    resource = span.resource.merge(resourceFromAttributes(setup.resource))
    bySetup.set(setup.key, resource)
  }
  return {
    name: span.name,
    kind: span.kind,
    spanContext: () => span.spanContext(),
    parentSpanContext: span.parentSpanContext,
    startTime: span.startTime,
    endTime: span.endTime,
    status: span.status,
    attributes: span.attributes,
    links: span.links,
    events: span.events,
    duration: span.duration,
    ended: span.ended,
    resource,
    instrumentationScope: span.instrumentationScope,
    droppedAttributesCount: span.droppedAttributesCount,
    droppedEventsCount: span.droppedEventsCount,
    droppedLinksCount: span.droppedLinksCount,
  }
}

/**
 * The exporter the SDK holds for its whole life, and the switch between
 * tools. Forwards ONLY AI/agent spans to the setup in use, with that
 * setup's resource attributes, and reports a failed export in plain
 * words. With no setup in use (tracing off), every span is dropped.
 *
 * A span goes to the setup in use when its batch is sent, up to
 * `TRACE_BATCH_DELAY_MS` after it ends. So a span that ends shortly
 * before a switch can go to the new setup; sends already under way
 * finish to the old one, which `commitTracing` then flushes and shuts
 * down.
 *
 * Sits at the export stage, AFTER the OpenInference processor has
 * stamped `openinference.span.kind` on AI spans, so the filter is
 * reliable. An empty filtered batch is still handed to the exporter,
 * which answers success; no bespoke ExportResult is built while a setup
 * is in use. Exported for unit tests.
 */
export class AgentTraceExporter implements SpanExporter {
  private current: TraceSetup | null = null

  /** Put `next` in use and return the setup it replaced. */
  use(next: TraceSetup | null): TraceSetup | null {
    const previous = this.current
    this.current = next
    return previous
  }

  /** The setup in use, or null when tracing is off. */
  get setup(): TraceSetup | null {
    return this.current
  }

  export(spans: ReadableSpan[], resultCallback: ExportResultCallback): void {
    const setup = this.current
    if (!setup) {
      // `ExportResultCode.SUCCESS` is 0; a literal keeps
      // `@opentelemetry/core` out of the runtime imports.
      resultCallback({ code: 0 } as Parameters<ExportResultCallback>[0])
      return
    }
    const kept = spans
      .filter((s) => isAgentTraceSpan(s.attributes as Record<string, unknown>))
      .map((s) => withSetupResource(s, setup))
    setup.exporter.export(kept, (result) => {
      if (result.code !== 0) reportExportFailure(setup.tool.label, result.error)
      resultCallback(result)
    })
  }

  shutdown(): Promise<void> {
    return this.current ? this.current.exporter.shutdown() : Promise.resolve()
  }

  forceFlush(): Promise<void> {
    const exporter = this.current?.exporter
    return exporter?.forceFlush ? exporter.forceFlush() : Promise.resolve()
  }
}

/** The one switch, created with the SDK at start. */
const traceSwitch = new AgentTraceExporter()

/**
 * How long a finished span waits before its batch is sent. One second,
 * not the batch processor's default of five, so a trace still shows in
 * the tracing tool about as soon as it did when each span was sent on
 * its own. A run's end flushes what is waiting (`flushOtelSDK`), and so
 * does shutdown. The other batch settings keep their defaults: up to
 * 2048 spans waiting, up to 512 per send.
 */
const TRACE_BATCH_DELAY_MS = 1000

/** The setup in use now, or null when tracing is off. */
export function currentTraceSetup(): TraceSetup | null {
  return traceSwitch.setup
}

// ── Preparing and committing a tracing change ─────────────────

/** A tracing change, checked and built, not yet in use. */
export interface PreparedTracing {
  layer: SavedTracingSettings | null
  status: TracingStatus
  setup: TraceSetup | null
}

/** Work out what `layer` turns tracing into and build its exporter. Uses
 * nothing and changes nothing, so a save can call it before writing and
 * give up cleanly if it throws. */
export function prepareTracing(layer: SavedTracingSettings | null): PreparedTracing {
  const status = tracingStatus(layer)
  const setup = status.state === 'on' ? buildTraceSetup(status.tool, status.values) : null
  return { layer, status, setup }
}

/**
 * Put a prepared change in use: the saved values the links and status
 * read, and the exporter spans go to, in one synchronous step, so no
 * span or link can see one without the other.
 *
 * Cannot fail. The old exporter is flushed and shut down afterwards
 * without waiting; a failure there is logged and changes nothing, since
 * the new setup is already in use. When the new setup matches the old
 * one, the old exporter stays and the new one is discarded unused.
 */
export function commitTracing(prepared: PreparedTracing): void {
  setSavedTracingLayer(prepared.layer)
  const previous = traceSwitch.setup
  if (previous && prepared.setup && previous.key === prepared.setup.key) {
    void prepared.setup.exporter.shutdown().catch(() => { /* never used */ })
    return
  }
  traceSwitch.use(prepared.setup)
  if (previous) {
    void (async () => {
      try {
        if (previous.exporter.forceFlush) await previous.exporter.forceFlush()
        await previous.exporter.shutdown()
      } catch (err) {
        console.warn(
          `[tracing] Closing the connection to ${previous.tool.label} failed: ${err instanceof Error ? err.message : String(err)}. New traces already go to the new setting.`,
        )
      }
    })()
  }
  reportTracingStatus(prepared.status, prepared.setup)
}

/** One line on where traces go now, or why none are sent, then, not
 * awaited, one line on whether the tool answers. */
function reportTracingStatus(status: TracingStatus, setup: TraceSetup | null): void {
  if (!setup) {
    const problem = tracingProblem(status)
    if (problem) console.warn(problem)
    else console.log('[tracing] Tracing is off, so no traces are sent.')
    return
  }
  const destination = setup.tool.destination(setup.values)
  console.log(`[tracing] Sending traces to ${setup.tool.label} at ${originOf(destination.url)}.`)
  void setup.tool.testConnection(setup.values).then(
    (r) => {
      const words = connectionMessage(setup.tool, setup.values, r)
      if (r.ok) console.log(`[tracing] ${words}`)
      else console.warn(`[tracing] ${words} Traces may not be saved.`)
    },
    () => { /* the adapter answers with a result; a throw is not worth a line */ },
  )
}

/**
 * Send one test span to `tool` with `values`, through an exporter of its
 * own: the live exporter, and the setup in use, are not touched.
 * Answers with a fixed result, never the other end's text.
 */
export async function sendTestTrace(tool: TracingToolAdapter, values: ToolSettingValues): Promise<ConnectionResult> {
  let setup: TraceSetup
  try {
    setup = buildTraceSetup(tool, values)
  } catch {
    return { ok: false, problem: 'unreachable' }
  }
  const ended: ReadableSpan[] = []
  const provider = new TracerProvider({
    resource: resourceFromAttributes({ [ATTR_SERVICE_NAME]: 'ottotester', ...setup.resource }),
    spanProcessors: [{
      onStart: () => {},
      onEnd: (span: ReadableSpan) => { ended.push(span) },
      forceFlush: () => Promise.resolve(),
      shutdown: () => Promise.resolve(),
    }],
  })
  const span = provider.getTracer('ottotester').startSpan(TEST_TRACE_NAME, {
    attributes: { [OI_SPAN_KIND]: 'CHAIN', 'ottotester.test_trace': true },
  })
  span.end()
  try {
    const result = await new Promise<Parameters<ExportResultCallback>[0]>((resolve) => setup.exporter.export(ended, resolve))
    return result.code === 0 ? { ok: true } : { ok: false, problem: exportProblem(result.error) }
  } finally {
    await setup.exporter.shutdown().catch(() => {})
    await provider.shutdown().catch(() => {})
  }
}

/** A failed export's error as one of the fixed problems. */
function exportProblem(error: unknown): ConnectionProblem {
  const code = (error as { code?: unknown } | undefined)?.code
  if (code === 401 || code === 403) return 'refused'
  if (typeof code === 'number' && code >= 300) return 'not-this-tool'
  const message = error instanceof Error ? error.message : String(error ?? '')
  return /time ?out/i.test(message) ? 'timeout' : 'unreachable'
}

/**
 * Start the OpenTelemetry SDK, with the switch above as its exporter, and
 * put the settings file's tracing setup in use. The SDK always starts, so
 * a tool chosen later on the Observability page can take traces with no
 * restart; with tracing off the switch drops every span. Safe to call
 * from the boot path; a second call does nothing.
 *
 * Must be called BEFORE any LLM call fires so the AI SDK picks up
 * the registered global tracer provider. In `index.ts` that means at
 * the top of `startServer()`, before `connectDB()` and before any
 * agent code paths can resolve. Saved settings are applied later, once
 * the database is up (`commitTracing` from `index.ts`).
 */
export async function initOtel(): Promise<void> {
  if (_sdk) return

  const sdk = new NodeSDK({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: 'ottotester',
      ...(process.env.NODE_ENV ? { 'deployment.environment.name': process.env.NODE_ENV } : {}),
      ...(process.env.BUILD_GIT_SHA
        ? { 'service.version': process.env.BUILD_GIT_SHA.slice(0, 12) }
        : {}),
    }),
    // SpanProcessor.onEnd callbacks fire in registration order. PII
    // redaction MUST run before the export-side processor sees the
    // span; otherwise scrubbed values would reach the tool.
    spanProcessors: [
      new PiiRedactionSpanProcessor(),
      // The switch keeps only the LLM/agent trace tree. The
      // OpenInference processor stamps `openinference.span.kind` on AI
      // spans here (onEnd) before the exporter runs, so the filter
      // downstream sees it reliably and drops the HTTP/DB/poller noise
      // Sentry's auto-instrumentation emits onto the shared OTel provider.
      new OpenInferenceBatchSpanProcessor({
        exporter: traceSwitch,
        config: { scheduledDelayMillis: TRACE_BATCH_DELAY_MS },
      }),
    ],
  })

  try {
    // `NodeSDK.start()` synchronously registers the global tracer
    // provider in current OTel versions — the await is defensive.
    await sdk.start()
    _sdk = sdk
  } catch (err) {
    console.warn(
      `[otel] Failed to start OpenTelemetry SDK; continuing without trace export: ${
        err instanceof Error ? err.message : String(err)
      }`,
    )
    return
  }

  // Graceful shutdown: flush any in-flight spans before the process
  // exits. SIGTERM is the compose / k8s shutdown signal; SIGINT is
  // Ctrl-C in dev. Without this, the last few spans of a run can be
  // lost when the dev container restarts.
  const shutdown = async () => {
    try {
      await sdk.shutdown()
    } catch {
      // Best-effort.
    }
  }
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)

  registerAiTelemetry()
  console.log('[otel] OpenTelemetry initialized.')
  try {
    commitTracing(prepareTracing(null))
  } catch (err) {
    console.warn(`[tracing] The settings file's tracing setting could not be used: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/**
 * Have the AI SDK emit its spans through the global tracer provider the SDK
 * above registered. AI SDK 7 emits nothing until an integration is
 * registered, and then emits for every call unless the call opts out, which
 * the provider's `telemetry.isEnabled` does when tracing is off.
 *
 * - `enrichSpan` lets the OpenInference processor tell span roles apart
 *   where the GenAI attributes alone do not.
 * - `usage` adds the token details the GenAI attributes leave out (cache
 *   writes, reasoning), and `providerMetadata` the supplier's extras.
 * - `runtimeContext` records the context keys a call names in
 *   `includeRuntimeContext`, which is how the run id reaches each span.
 * - `agentSpanName: 'functionId'` names a call's top span after its
 *   call site (`invoke_agent agent:planner`), as the trace list showed it
 *   before, rather than after the model; a call with none falls back to
 *   the model.
 *
 * `headers` stays off: request headers can carry a supplier key.
 */
function registerAiTelemetry(): void {
  registerTelemetry(new OpenTelemetry({
    enrichSpan: enrichSpanWithOpenInference,
    usage: true,
    providerMetadata: true,
    runtimeContext: true,
    agentSpanName: 'functionId',
  }))
}

/** The scheme, host and port of an address, for a log line that should
 * not carry a path or anything after it. */
function originOf(url: string): string {
  try {
    return new URL(url).origin
  } catch {
    return url
  }
}

/**
 * Force-flush the global tracer provider so buffered spans are
 * exported synchronously. Called from `OtelObservabilityProvider.flush()`
 * at run end (via the orchestrator's `observability.flush()`) so
 * trace data is durable before the run completes.
 *
 * Best-effort: no-op when the SDK never started (disabled mode).
 *
 * Implementation note: `@opentelemetry/api`'s `getTracerProvider()`
 * returns a `ProxyTracerProvider` wrapping the real one registered
 * by `sdk.start()`. The Proxy itself does NOT expose `forceFlush` —
 * a naive `tp.forceFlush()` check against the Proxy is a silent
 * no-op, which would defeat the purpose of this call. Unwrap via
 * `getDelegate()` first; the delegate is the actual SDK tracer
 * provider (the trace SDK's `TracerProvider`) which exposes
 * `forceFlush`.
 */
export async function flushOtelSDK(): Promise<void> {
  if (!_sdk) return
  try {
    const tp = otelTrace.getTracerProvider()
    const real = tp instanceof ProxyTracerProvider ? tp.getDelegate() : tp
    const candidate = real as unknown as { forceFlush?: () => Promise<void> }
    if (typeof candidate.forceFlush === 'function') {
      await candidate.forceFlush()
    }
  } catch {
    // Best-effort.
  }
}
