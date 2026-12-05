/**
 * The export stage in `otelInit.ts`, whichever tool is on:
 *   - `isAgentTraceSpan` keeps only the LLM/agent trace tree. AI
 *     spans carry the OpenInference span-kind attribute (stamped by the
 *     OpenInference processor before export); HTTP / DB / poller spans
 *     don't, so they never reach the tool.
 *   - `AgentTraceExporter` is the switch: it sends to the setup in use
 *     when a span is exported (none while tracing is off), adds that
 *     setup's resource values, applies the filter, and reports a failed
 *     export in plain words, at most once a minute.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace'
import { resourceFromAttributes } from '@opentelemetry/resources'
import {
  AgentTraceExporter,
  isAgentTraceSpan,
  reportExportFailure,
  __resetExportFailureLogForTesting,
  type TraceSetup,
} from '@server/infrastructure/observability/otelInit.js'
import type { TracingToolAdapter } from '@server/infrastructure/observability/provider.js'

const OI_KIND = 'openinference.span.kind'

describe('isAgentTraceSpan', () => {
  it('keeps spans carrying the OpenInference span-kind attribute', () => {
    expect(isAgentTraceSpan({ [OI_KIND]: 'LLM' })).toBe(true)
    expect(isAgentTraceSpan({ [OI_KIND]: 'AGENT' })).toBe(true)
    expect(isAgentTraceSpan({ [OI_KIND]: 'TOOL' })).toBe(true)
    expect(isAgentTraceSpan({ [OI_KIND]: 'CHAIN' })).toBe(true)
  })

  it('drops infra spans that lack the attribute', () => {
    // mongoose / DB span (Sentry auto-instrumentation)
    expect(isAgentTraceSpan({ 'sentry.origin': 'auto.db.otel.mongoose', 'db.system': 'mongodb' })).toBe(false)
    // HTTP span
    expect(isAgentTraceSpan({ 'sentry.origin': 'auto.http.otel.http', 'http.method': 'GET' })).toBe(false)
    // bare span, no attributes of interest
    expect(isAgentTraceSpan({ 'net.peer.name': 'mongo' })).toBe(false)
  })

  it('drops spans with no attributes at all', () => {
    expect(isAgentTraceSpan(undefined)).toBe(false)
    expect(isAgentTraceSpan({})).toBe(false)
  })

  it('keeps the attribute even when its value is falsy-but-present', () => {
    // Presence of the key is the signal; an empty-string kind (shouldn't
    // happen, but defensively) still counts as an OpenInference span.
    expect(isAgentTraceSpan({ [OI_KIND]: '' })).toBe(true)
  })
})

describe('AgentTraceExporter', () => {
  beforeEach(() => __resetExportFailureLogForTesting())

  const baseResource = resourceFromAttributes({ 'service.name': 'ottotester' })

  function span(attributes: Record<string, unknown>): ReadableSpan {
    return { attributes, resource: baseResource, spanContext: () => ({ traceId: 't', spanId: 's', traceFlags: 1 }) } as unknown as ReadableSpan
  }

  /** A setup whose exporter records what it gets and answers `code`. */
  function setup(label: string, resource: Record<string, string> = {}, answer: { code: number; error?: Error } = { code: 0 }) {
    const exported: ReadableSpan[][] = []
    const exporter = {
      export: (spans: ReadableSpan[], cb: (r: { code: number; error?: Error }) => void) => { exported.push(spans); cb(answer) },
      shutdown: async () => {},
    } as unknown as SpanExporter
    const s: TraceSetup = { tool: { label } as TracingToolAdapter, values: {}, key: label, exporter, resource }
    return { s, exported }
  }

  it('hands the tool only the agent trace spans', () => {
    const { s, exported } = setup('Langfuse')
    const sw = new AgentTraceExporter()
    sw.use(s)
    const done = vi.fn()
    sw.export([span({ [OI_KIND]: 'LLM' }), span({ 'http.method': 'GET' }), span({ 'db.system': 'mongodb' })], done)
    expect(exported[0]).toHaveLength(1)
    expect(done).toHaveBeenCalledWith({ code: 0 })
  })

  it('drops every span, and answers success, while tracing is off', () => {
    const sw = new AgentTraceExporter()
    const done = vi.fn()
    sw.export([span({ [OI_KIND]: 'LLM' })], done)
    expect(done).toHaveBeenCalledWith({ code: 0 })
    expect(sw.setup).toBeNull()
  })

  it('sends a span to the setup in use when it is exported, so a switch takes effect at once', () => {
    const phoenix = setup('Phoenix')
    const langfuse = setup('Langfuse')
    const sw = new AgentTraceExporter()
    sw.use(phoenix.s)
    sw.export([span({ [OI_KIND]: 'LLM' })], () => {})
    expect(sw.use(langfuse.s)).toBe(phoenix.s)
    // A span opened before the switch and ended after it goes to the new one.
    sw.export([span({ [OI_KIND]: 'AGENT' })], () => {})
    sw.use(null)
    sw.export([span({ [OI_KIND]: 'CHAIN' })], () => {})
    expect(phoenix.exported.flat()).toHaveLength(1)
    expect(langfuse.exported.flat()).toHaveLength(1)
  })

  it('adds the setup\'s resource values to each span, so a project change needs no restart', () => {
    const { s, exported } = setup('Phoenix', { 'openinference.project.name': 'checkout' })
    const sw = new AgentTraceExporter()
    sw.use(s)
    sw.export([span({ [OI_KIND]: 'LLM' }), span({ [OI_KIND]: 'TOOL' })], () => {})
    const [a, b] = exported[0]
    expect(a.resource.attributes).toMatchObject({ 'service.name': 'ottotester', 'openinference.project.name': 'checkout' })
    // One resource for the batch, so the exporter files it under one project.
    expect(a.resource).toBe(b.resource)
    expect(a.spanContext().spanId).toBe('s')
  })

  it('says a tool refused the keys, once a minute at most', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const refused = Object.assign(new Error('Unauthorized'), { code: 401 })
    const { s } = setup('Langfuse', {}, { code: 1, error: refused })
    const exporter = new AgentTraceExporter()
    exporter.use(s)
    exporter.export([span({ [OI_KIND]: 'LLM' })], () => {})
    exporter.export([span({ [OI_KIND]: 'LLM' })], () => {})
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toBe(
      "[tracing] Langfuse refused the keys (status 401), so traces are not being saved. Check Langfuse's settings.",
    )
    warn.mockRestore()
  })

  it('logs again after a minute, and gives other failures the exporter\'s words', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    reportExportFailure('Phoenix', new Error('connect ECONNREFUSED'), 1_000_000)
    reportExportFailure('Phoenix', new Error('connect ECONNREFUSED'), 1_030_000)
    reportExportFailure('Phoenix', new Error('connect ECONNREFUSED'), 1_061_000)
    expect(warn).toHaveBeenCalledTimes(2)
    expect(warn.mock.calls[0][0]).toBe('[tracing] Phoenix did not take a trace: connect ECONNREFUSED')
    warn.mockRestore()
  })
})
