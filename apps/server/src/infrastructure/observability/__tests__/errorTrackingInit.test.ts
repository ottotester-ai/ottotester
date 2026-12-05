/**
 * The options `initErrorTracking()` actually hands to `Sentry.init`.
 *
 * Sentry appends an `integrations` array to its defaults unless
 * `defaultIntegrations` is false, so a filtered list on its own still left
 * every default tracing integration installed. These hold the real init
 * call to error capture only, with data collection closed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ROOT_CONTEXT, context, trace, TraceFlags } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'

const init = vi.fn()
const tags: Record<string, string> = {}
const captured: unknown[] = []
vi.mock('@sentry/node', async (importOriginal) => {
  const real = await importOriginal<typeof import('@sentry/node')>()
  return {
    ...real,
    init: (options: unknown) => init(options),
    withScope: (cb: (scope: unknown) => void) =>
      cb({ setTag: (k: string, v: string) => (tags[k] = v), setExtra: () => {} }),
    captureException: (err: unknown) => captured.push(err),
  }
})

describe('initErrorTracking passes Sentry an error-only setup', () => {
  beforeEach(() => {
    vi.resetModules()
    init.mockClear()
    process.env.SENTRY_DSN_BACKEND = 'https://public@example.ingest.sentry.io/1'
  })
  afterEach(() => {
    delete process.env.SENTRY_DSN_BACKEND
  })

  async function initOptions() {
    const mod = await import('../errorTracking.js')
    mod.initErrorTracking()
    expect(init).toHaveBeenCalledTimes(1)
    return { mod, options: init.mock.calls[0][0] as Record<string, unknown> }
  }

  it('turns Sentry default integrations off, so only the listed ones run', async () => {
    const { options } = await initOptions()
    expect(options.defaultIntegrations).toBe(false)
  })

  it('lists error capture, request context and trace linking, and nothing that traces', async () => {
    const { options } = await initOptions()
    const names = (options.integrations as Array<{ name: string }>).map((i) => i.name).sort()
    expect(names).toEqual(
      ['ContextLines', 'Http', 'LinkedErrors', 'OnUncaughtException', 'OnUnhandledRejection', 'OpenTelemetry', 'RequestData'].sort(),
    )
  })

  it('passes the closed data collection settings', async () => {
    const { mod, options } = await initOptions()
    expect(options.dataCollection).toBe(mod.SENTRY_DATA_COLLECTION)
    expect(options).not.toHaveProperty('sendDefaultPii')
  })

  it('tags an error captured inside an active span with that span trace ID', async () => {
    const { mod } = await initOptions()
    const manager = new AsyncLocalStorageContextManager().enable()
    context.setGlobalContextManager(manager)
    try {
      const traceId = '0af7651916cd43dd8448eb211c80319c'
      const span = trace.wrapSpanContext({ traceId, spanId: 'b7ad6b7169203331', traceFlags: TraceFlags.SAMPLED })
      for (const k of Object.keys(tags)) delete tags[k]
      captured.length = 0
      context.with(trace.setSpan(ROOT_CONTEXT, span), () => mod.captureExplicit(new Error('boom')))
      expect(tags.trace_id).toBe(traceId)
      expect(captured).toHaveLength(1)
    } finally {
      context.disable()
    }
  })

})

describe('error reports link to the run\'s trace', () => {
  const TRACE_ID = '0af7651916cd43dd8448eb211c80319c'
  const LANGFUSE = {
    TRACING_TOOL: 'langfuse',
    LANGFUSE_BASE_URL: 'http://langfuse.test:3000',
    LANGFUSE_PUBLIC_KEY: 'pk-lf-test',
    LANGFUSE_SECRET_KEY: 'sk-lf-test',
    LANGFUSE_PUBLIC_URL: 'http://localhost:3300',
  }
  const KEYS = [...Object.keys(LANGFUSE), 'ERROR_REPORTER_ENABLED', 'ERROR_REPORTER_PROVIDER']
  const saved: Record<string, string | undefined> = {}

  beforeEach(() => {
    vi.resetModules()
    init.mockClear()
    for (const k of KEYS) saved[k] = process.env[k]
    process.env.SENTRY_DSN_BACKEND = 'https://public@example.ingest.sentry.io/1'
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    delete process.env.SENTRY_DSN_BACKEND
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  })

  /** Run `fn` with a span of `TRACE_ID` as the active OTel span. */
  function inRunSpan(fn: () => void): void {
    const manager = new AsyncLocalStorageContextManager().enable()
    context.setGlobalContextManager(manager)
    try {
      const span = trace.wrapSpanContext({ traceId: TRACE_ID, spanId: 'b7ad6b7169203331', traceFlags: TraceFlags.SAMPLED })
      context.with(trace.setSpan(ROOT_CONTEXT, span), fn)
    } finally {
      context.disable()
    }
  }

  it('adds the link on the way out to any event carrying a trace id, when a tool is on', async () => {
    Object.assign(process.env, LANGFUSE)
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: [{ id: 'lf-proj-1' }] })))
    const mod = await import('../errorTracking.js')
    mod.initErrorTracking()
    const beforeSend = (init.mock.calls[0][0] as { beforeSend: (e: unknown) => Promise<{ tags?: Record<string, string> }> }).beforeSend
    const sent = await beforeSend({ tags: { trace_id: TRACE_ID, component: 'agent:planner' } })
    expect(sent.tags).toEqual({
      trace_id: TRACE_ID,
      component: 'agent:planner',
      trace_tool: 'Langfuse',
      trace_url: `http://localhost:3300/project/lf-proj-1/traces/${TRACE_ID}`,
    })
    expect((await beforeSend({ tags: { component: 'route:express' } })).tags).toEqual({ component: 'route:express' })
  })

  it('adds no link when no tracing tool is on', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const mod = await import('../errorTracking.js')
    const event = { tags: { trace_id: TRACE_ID } }
    await mod.addTraceLink(event)
    expect(event.tags).toEqual({ trace_id: TRACE_ID })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('tags an agent failure captured through the error reporter with the run\'s trace id', async () => {
    // The path a caught agent failure takes: `getErrorReporter()`, not
    // `captureExplicit`. Its tag is what `beforeSend` turns into the link.
    Object.assign(process.env, { ERROR_REPORTER_ENABLED: 'true', ERROR_REPORTER_PROVIDER: 'sentry-saas' })
    const reporter = await import('../../errorReporter/index.js')
    reporter.__resetReporterForTesting()
    reporter.initErrorReporter()
    await vi.waitFor(() => expect(init).toHaveBeenCalledTimes(1))
    for (const k of Object.keys(tags)) delete tags[k]
    captured.length = 0
    inRunSpan(() => reporter.getErrorReporter().captureException(new Error('model call failed'), {
      tags: { component: 'agent:planner' },
    }))
    expect(captured).toHaveLength(1)
    expect(tags).toMatchObject({ component: 'agent:planner', trace_id: TRACE_ID })
  })
})
