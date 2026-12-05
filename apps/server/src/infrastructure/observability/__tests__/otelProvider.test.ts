/**
 * The shared provider (`otelProvider.ts`): the span tree, the trace id it
 * hands out, and the scores it passes to the tool that is on.
 *
 * Spans come from a real in-memory OpenTelemetry tracer, so parent and
 * trace ids are the ones a tracing tool would receive. `flushOtelSDK` is
 * mocked so the flush-before-scores order can be checked without booting
 * the SDK; `fetch` is stubbed to stand in for the tool.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach, beforeEach } from 'vitest'
import { trace as otelTrace } from '@opentelemetry/api'
import {
  TracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace'

import { OtelObservabilityProvider } from '../otelProvider.js'
import { LANGFUSE_ENV, PHOENIX_ENV, setTracingEnv, useCleanTracingEnv } from './_tracingEnv.js'

const { flushOtelSdkSpy } = vi.hoisted(() => ({ flushOtelSdkSpy: vi.fn(async () => {}) }))
// The setup in use stands in for the real switch: it follows the
// settings, as `commitTracing` keeps it doing, keyed by tool and values.
vi.mock('../otelInit.js', async () => {
  const tools = await import('../tracingTools.js')
  return {
    flushOtelSDK: flushOtelSdkSpy,
    currentTraceSetup: () => {
      const active = tools.activeTool()
      return active
        ? { tool: active.tool, values: active.values, key: `${active.tool.id}${JSON.stringify(active.values)}`, resource: {} }
        : null
    },
  }
})

const exporter = new InMemorySpanExporter()

beforeAll(() => {
  otelTrace.setGlobalTracerProvider(
    new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] }),
  )
})

afterAll(() => {
  // Unregister, so no other test file in this worker inherits the tracer.
  otelTrace.disable()
})

useCleanTracingEnv()

beforeEach(() => {
  exporter.reset()
  flushOtelSdkSpy.mockClear()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

function finished(name: string) {
  const span = exporter.getFinishedSpans().find((s) => s.name === name)
  if (!span) throw new Error(`no finished span named ${name}`)
  return span
}

describe('which tool, and whether to trace at all', () => {
  it('is off, and opens no run trace, when no tool is on', () => {
    setTracingEnv({ TRACING_TOOL: 'off', ...PHOENIX_ENV })
    const provider = new OtelObservabilityProvider()
    expect(provider.enabled).toBe(false)
    expect(provider.toolIdOf(null)).toBeNull()
    expect(provider.startRunTrace({ runId: 'off-1' })).toBeNull()
    expect(provider.startScanTrace({ url: 'https://example.com' })).toBeNull()
    expect(provider.buildTelemetryOptions({ runId: 'off-1' }).telemetry.isEnabled).toBe(false)
  })

  it('names the tool that is on', () => {
    setTracingEnv({ TRACING_TOOL: 'langfuse', ...LANGFUSE_ENV })
    const provider = new OtelObservabilityProvider()
    expect(provider.enabled).toBe(true)
    expect(provider.toolIdOf(provider.startRunTrace({ runId: 'tool-1' }))).toBe('langfuse')
    expect(provider.buildTelemetryOptions({ functionId: 'agent:planner', runId: 'r1' })).toEqual({
      telemetry: {
        isEnabled: true,
        functionId: 'agent:planner',
        includeRuntimeContext: { 'ottotester.run.id': true },
      },
      runtimeContext: { 'ottotester.run.id': 'r1' },
    })
    // No run, no runtime context.
    expect(provider.buildTelemetryOptions({ functionId: 'agent:scanner' })).toEqual({
      telemetry: { isEnabled: true, functionId: 'agent:scanner' },
    })
  })
})

describe('the tool a finished run keeps', () => {
  it('is the tool its top span went to, even when the settings change while the run finishes', () => {
    setTracingEnv({ TRACING_TOOL: 'langfuse', ...LANGFUSE_ENV, ...PHOENIX_ENV })
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({})))
    const provider = new OtelObservabilityProvider()
    const run = provider.startRunTrace({ runId: 'finalize-1' })
    provider.endRunTrace(run, { success: true })
    // A switch lands before the run's figures are saved.
    setTracingEnv({ TRACING_TOOL: 'phoenix' })
    expect(provider.toolIdOf(run)).toBe('langfuse')
  })

  it('is none when tracing was off as the top span ended', () => {
    setTracingEnv({ TRACING_TOOL: 'langfuse', ...LANGFUSE_ENV })
    const provider = new OtelObservabilityProvider()
    const run = provider.startRunTrace({ runId: 'finalize-2' })
    setTracingEnv({ TRACING_TOOL: 'off' })
    provider.endRunTrace(run, { success: true })
    setTracingEnv({ TRACING_TOOL: 'langfuse' })
    expect(provider.toolIdOf(run)).toBeNull()
  })
})

describe('one tree per run', () => {
  it('hands out the run\'s trace id', () => {
    setTracingEnv({ TRACING_TOOL: 'phoenix', ...PHOENIX_ENV })
    const provider = new OtelObservabilityProvider()
    const run = provider.startRunTrace({ runId: 'tree-1' })
    const traceId = provider.traceIdOf(run)
    expect(traceId).toMatch(/^[0-9a-f]{32}$/)
    provider.endRunTrace(run, { success: true })
    expect(finished('test-run:unknown/unknown').spanContext().traceId).toBe(traceId)
    expect(provider.traceIdOf(null)).toBeNull()
  })

  it('puts a phase given the run as parent under the run\'s top span', () => {
    setTracingEnv({ TRACING_TOOL: 'phoenix', ...PHOENIX_ENV })
    const provider = new OtelObservabilityProvider()
    const run = provider.startRunTrace({ runId: 'tree-2' })
    const phase = provider.startPhaseSpan({ phase: 'planning', parent: run })
    provider.endPhaseSpan(phase.span, { success: true })
    provider.endRunTrace(run, { success: true })

    const top = finished('test-run:unknown/unknown')
    const planning = finished('phase:planning')
    expect(planning.spanContext().traceId).toBe(top.spanContext().traceId)
    expect(planning.parentSpanContext?.spanId).toBe(top.spanContext().spanId)
  })

  it('puts an agent span given the run as parent under the run, and a child of the phase\'s context under the phase', () => {
    setTracingEnv({ TRACING_TOOL: 'phoenix', ...PHOENIX_ENV })
    const provider = new OtelObservabilityProvider()
    const run = provider.startRunTrace({ runId: 'tree-3' })
    const auditor = provider.startAgentSpan({ agent: 'auditor', parent: run })
    provider.endAgentSpan(auditor.span, { success: true }, auditor.startedAtMs)
    const phase = provider.startPhaseSpan({ phase: 'generation', parent: run })
    const generator = otelTrace.getTracer('test').startSpan('child', {}, phase.ctx)
    generator.end()
    provider.endPhaseSpan(phase.span, { success: true })
    provider.endRunTrace(run, { success: true })

    const top = finished('test-run:unknown/unknown').spanContext()
    expect(finished('agent:auditor').parentSpanContext?.spanId).toBe(top.spanId)
    expect(finished('child').parentSpanContext?.spanId).toBe(finished('phase:generation').spanContext().spanId)
    expect(finished('child').spanContext().traceId).toBe(top.traceId)
  })

  it('starts a separate trace for a phase with no parent, which is what the run used to look like', () => {
    setTracingEnv({ TRACING_TOOL: 'phoenix', ...PHOENIX_ENV })
    const provider = new OtelObservabilityProvider()
    const run = provider.startRunTrace({ runId: 'tree-4' })
    const phase = provider.startPhaseSpan({ phase: 'healing' })
    provider.endPhaseSpan(phase.span, { success: true })
    provider.endRunTrace(run, { success: true })
    expect(finished('phase:healing').spanContext().traceId).not.toBe(
      finished('test-run:unknown/unknown').spanContext().traceId,
    )
  })

  it('keeps two runs at once apart', () => {
    setTracingEnv({ TRACING_TOOL: 'phoenix', ...PHOENIX_ENV })
    const provider = new OtelObservabilityProvider()
    const a = provider.startRunTrace({ runId: 'both-a', appName: 'A' })
    const b = provider.startRunTrace({ runId: 'both-b', appName: 'B' })
    const pa = provider.startPhaseSpan({ phase: 'planning', parent: a, metadata: { run: 'a' } })
    const pb = provider.startPhaseSpan({ phase: 'planning', parent: b, metadata: { run: 'b' } })
    provider.endPhaseSpan(pa.span, { success: true })
    provider.endPhaseSpan(pb.span, { success: true })
    expect(exporter.getFinishedSpans().find((s) => s.attributes['metadata.run'] === 'a')?.spanContext().traceId)
      .toBe(provider.traceIdOf(a))
    expect(exporter.getFinishedSpans().find((s) => s.attributes['metadata.run'] === 'b')?.spanContext().traceId)
      .toBe(provider.traceIdOf(b))
    provider.endRunTrace(a, { success: true })
    provider.endRunTrace(b, { success: true })
  })
})

describe('scores go to the tool that is on, after the trace', () => {
  it('holds scores until the run ends, flushes, then posts them to Langfuse against the trace id', async () => {
    setTracingEnv({ TRACING_TOOL: 'langfuse', ...LANGFUSE_ENV })
    const fetchMock = vi.fn(async () => Response.json({ id: 's' }))
    vi.stubGlobal('fetch', fetchMock)
    const provider = new OtelObservabilityProvider()
    const run = provider.startRunTrace({ runId: 'score-1' })
    await provider.recordScore({ runId: 'score-1', name: 'auditor.planner.pqi', value: 90 })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(flushOtelSdkSpy).not.toHaveBeenCalled()

    provider.endRunTrace(run, { success: true })
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>
    expect(calls[0][0]).toBe('http://langfuse.test:3000/api/public/scores')
    expect(JSON.parse(String(calls[0][1].body)).traceId).toBe(provider.traceIdOf(run))
    expect(flushOtelSdkSpy.mock.invocationCallOrder[0]).toBeLessThan(fetchMock.mock.invocationCallOrder[0])
  })

  it('posts Phoenix scores as notes on the run\'s top span', async () => {
    setTracingEnv({ TRACING_TOOL: 'phoenix', ...PHOENIX_ENV })
    const fetchMock = vi.fn(async () => new Response('', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const provider = new OtelObservabilityProvider()
    const run = provider.startRunTrace({ runId: 'score-2' })
    await provider.recordScore({ runId: 'score-2', name: 'x', value: 1 })
    provider.endRunTrace(run, { success: true })
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>
    expect(calls[0][0]).toBe('http://phoenix.test:6006/v1/span_annotations?sync=true')
    expect(JSON.parse(String(calls[0][1].body)).data[0].span_id).toBe(
      finished('test-run:unknown/unknown').spanContext().spanId,
    )
  })

  it('logs one line for a batch the tool turned down', async () => {
    setTracingEnv({ TRACING_TOOL: 'langfuse', ...LANGFUSE_ENV })
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 401 })))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const provider = new OtelObservabilityProvider()
    const run = provider.startRunTrace({ runId: 'score-3' })
    await provider.recordScore({ runId: 'score-3', name: 'a', value: 1 })
    await provider.recordScore({ runId: 'score-3', name: 'b', value: 2 })
    provider.endRunTrace(run, { success: true })
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1))
    expect(warn.mock.calls[0][0]).toBe(
      '[tracing] Langfuse took 0 of 2 scores for run score-3. Last problem: Langfuse refused the keys (status 401)',
    )
    warn.mockRestore()
  })

  it('drops the scores, with one line, when the settings change before they go out', async () => {
    setTracingEnv({ TRACING_TOOL: 'langfuse', ...LANGFUSE_ENV })
    const fetchMock = vi.fn(async () => Response.json({ id: 's' }))
    vi.stubGlobal('fetch', fetchMock)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const provider = new OtelObservabilityProvider()
    const run = provider.startRunTrace({ runId: 'score-5' })
    await provider.recordScore({ runId: 'score-5', name: 'a', value: 1 })
    provider.endRunTrace(run, { success: true })
    // Same tool, a different project's keys: not the setup the span went to.
    setTracingEnv({ TRACING_TOOL: 'langfuse', ...LANGFUSE_ENV, LANGFUSE_PUBLIC_KEY: 'pk-lf-other' })
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1))
    expect(warn.mock.calls[0][0]).toBe(
      "[tracing] Tracing settings changed before run score-5's scores were sent, so they were not sent to Langfuse. The scores are still saved in OttoTester.",
    )
    expect(fetchMock).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('sends nothing when no tool is on, and warns for a score with no open run', async () => {
    setTracingEnv({ TRACING_TOOL: 'off' })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    await new OtelObservabilityProvider().recordScore({ runId: 'score-4', name: 'x', value: 1 })
    expect(fetchMock).not.toHaveBeenCalled()

    setTracingEnv({ TRACING_TOOL: 'phoenix', ...PHOENIX_ENV })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await new OtelObservabilityProvider().recordScore({ runId: 'never-opened', name: 'x', value: 1 })
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/no open trace for run never-opened/))
    expect(fetchMock).not.toHaveBeenCalled()
    warn.mockRestore()
  })
})
