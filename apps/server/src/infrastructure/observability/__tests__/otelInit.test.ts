/**
 * Starting tracing and changing it with no restart (`otelInit.ts`).
 *
 *   - `initOtel` always starts the SDK and puts the settings file's setup
 *     in use. A named tool missing a setting, or a value naming no tool,
 *     gets one plain warning and no setup; tracing off warns nothing.
 *   - `commitTracing` puts a prepared change in use in one step: the
 *     saved values the links read and the exporter spans go to. It closes
 *     the old exporter afterwards, and keeps it when nothing changed.
 *
 * The SDK is a stub here, so no test registers a real global tracer.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'

import { setTracingEnv, useCleanTracingEnv } from './_tracingEnv.js'

vi.mock('@opentelemetry/sdk-node', () => ({
  NodeSDK: class {
    start() {}
    async shutdown() {}
  },
}))

useCleanTracingEnv()

beforeEach(() => {
  // The start-up connection test must not reach the network.
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ data: [] })))
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.resetModules()
})

async function start() {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  const otel = await import('../otelInit.js')
  await otel.initOtel()
  return { otel, warnings: () => warn.mock.calls.map((c) => String(c[0])), logs: () => log.mock.calls.map((c) => String(c[0])) }
}

describe('initOtel', () => {
  it('names the settings a named tool is missing, once, and sends nothing', async () => {
    setTracingEnv({ TRACING_TOOL: 'langfuse', LANGFUSE_BASE_URL: 'http://langfuse.test:3000' })
    const { otel, warnings } = await start()
    expect(warnings()).toEqual([
      '[tracing] TRACING_TOOL is langfuse, but LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY are not set, so no traces are sent.',
    ])
    expect(otel.currentTraceSetup()).toBeNull()
  })

  it('says a value names no tool', async () => {
    setTracingEnv({ TRACING_TOOL: 'datadog' })
    const { warnings } = await start()
    expect(warnings()).toHaveLength(1)
    expect(warnings()[0]).toMatch(/TRACING_TOOL is "datadog", which is not one of/)
  })

  it('warns nothing when tracing is off, and still starts the SDK for a later switch', async () => {
    setTracingEnv({ TRACING_TOOL: 'off', PHOENIX_ENDPOINT: 'http://phoenix.test:6006' })
    const { otel, warnings, logs } = await start()
    expect(warnings()).toEqual([])
    expect(logs()).toContain('[otel] OpenTelemetry initialized.')
    expect(otel.currentTraceSetup()).toBeNull()
  })

  it('puts the settings file\'s tool in use', async () => {
    setTracingEnv({ PHOENIX_ENDPOINT: 'http://phoenix.test:6006', PHOENIX_PROJECT: 'ottotester' })
    const { otel, logs } = await start()
    expect(otel.currentTraceSetup()?.tool.id).toBe('phoenix')
    expect(otel.currentTraceSetup()?.resource).toEqual({ 'openinference.project.name': 'ottotester' })
    expect(logs()).toContain('[tracing] Sending traces to Phoenix at http://phoenix.test:6006.')
  })
})

describe('commitTracing', () => {
  it('switches tools with the saved values in one step, and closes the old exporter', async () => {
    setTracingEnv({ PHOENIX_ENDPOINT: 'http://phoenix.test:6006' })
    const { otel } = await start()
    const tools = await import('../tracingTools.js')
    const old = otel.currentTraceSetup()!
    const flushed = vi.spyOn(old.exporter, 'forceFlush')
    const closed = vi.spyOn(old.exporter, 'shutdown')

    const layer = {
      tool: 'langfuse',
      tools: { langfuse: { LANGFUSE_BASE_URL: 'http://langfuse.test:3000', LANGFUSE_PUBLIC_KEY: 'pk-lf-1', LANGFUSE_SECRET_KEY: 'sk-lf-1' } },
    }
    otel.commitTracing(otel.prepareTracing(layer))
    expect(otel.currentTraceSetup()?.tool.id).toBe('langfuse')
    expect(tools.getSavedTracingLayer()).toBe(layer)
    expect(tools.activeTool()?.tool.id).toBe('langfuse')
    await vi.waitFor(() => expect(closed).toHaveBeenCalled())
    expect(flushed).toHaveBeenCalled()
  })

  it('keeps the old exporter when the new setup is the same', async () => {
    setTracingEnv({ PHOENIX_ENDPOINT: 'http://phoenix.test:6006' })
    const { otel } = await start()
    const old = otel.currentTraceSetup()!
    const closed = vi.spyOn(old.exporter, 'shutdown')
    otel.commitTracing(otel.prepareTracing({ tools: {} }))
    expect(otel.currentTraceSetup()).toBe(old)
    expect(closed).not.toHaveBeenCalled()
  })

  it('turns tracing off with a saved Off, whatever the settings file says', async () => {
    setTracingEnv({ PHOENIX_ENDPOINT: 'http://phoenix.test:6006' })
    const { otel } = await start()
    otel.commitTracing(otel.prepareTracing({ tool: 'off', tools: {} }))
    expect(otel.currentTraceSetup()).toBeNull()
  })

  it('still succeeds when closing the old exporter fails, and says so', async () => {
    setTracingEnv({ PHOENIX_ENDPOINT: 'http://phoenix.test:6006' })
    const { otel, warnings } = await start()
    vi.spyOn(otel.currentTraceSetup()!.exporter, 'shutdown').mockRejectedValue(new Error('socket hang up'))
    otel.commitTracing(otel.prepareTracing({ tool: 'off', tools: {} }))
    expect(otel.currentTraceSetup()).toBeNull()
    await vi.waitFor(() => expect(warnings().some((w) => w.startsWith('[tracing] Closing the connection to Phoenix failed'))).toBe(true))
  })
})

describe('prepareTracing', () => {
  it('builds without putting anything in use', async () => {
    setTracingEnv({ PHOENIX_ENDPOINT: 'http://phoenix.test:6006' })
    const { otel } = await start()
    const before = otel.currentTraceSetup()
    const prepared = otel.prepareTracing({ tool: 'off', tools: {} })
    expect(prepared.setup).toBeNull()
    expect(otel.currentTraceSetup()).toBe(before)
  })
})
