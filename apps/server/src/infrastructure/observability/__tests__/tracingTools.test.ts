/**
 * The `TRACING_TOOL` rule and the trace-link rule, in `tracingTools.ts`.
 *
 * The rule: the named tool's settings alone decide sending; unset means
 * Phoenix when `PHOENIX_ENDPOINT` is set, otherwise off; a named tool
 * missing a setting, or a value naming no tool, sends nothing and says
 * why once. The link rule: a run links to the tool that got its trace
 * while that tool's required settings are filled in; an older run with
 * no saved tool links to the tool that is on.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'

import {
  activeTool,
  tracingProblem,
  tracingStatus,
  traceLinkFor,
} from '../tracingTools.js'
import { __resetPhoenixProjectIdsForTesting } from '../phoenix.js'
import { __resetLangfuseProjectIdsForTesting } from '../langfuse.js'
import { LANGFUSE_ENV, PHOENIX_ENV, setTracingEnv, useCleanTracingEnv } from './_tracingEnv.js'

useCleanTracingEnv()

afterEach(() => {
  vi.unstubAllGlobals()
  __resetPhoenixProjectIdsForTesting()
  __resetLangfuseProjectIdsForTesting()
})

const TRACE_ID = '5ab23fbf8cbeedb48a0be0b82579f847'

describe('TRACING_TOOL picks the tool', () => {
  it('phoenix sends to Phoenix, even when Langfuse settings are filled in', () => {
    setTracingEnv({ TRACING_TOOL: 'phoenix', ...PHOENIX_ENV, ...LANGFUSE_ENV })
    expect(activeTool()?.tool.id).toBe('phoenix')
  })

  it('langfuse sends to Langfuse, even when PHOENIX_ENDPOINT is set', () => {
    setTracingEnv({ TRACING_TOOL: 'langfuse', ...PHOENIX_ENV, ...LANGFUSE_ENV })
    const active = activeTool()
    expect(active?.tool.id).toBe('langfuse')
    // Only the named tool's settings are read.
    expect(Object.keys(active!.values).every((k) => k.startsWith('LANGFUSE_'))).toBe(true)
  })

  it('off sends nothing, whatever else is set', () => {
    setTracingEnv({ TRACING_TOOL: 'off', ...PHOENIX_ENV, ...LANGFUSE_ENV })
    expect(tracingStatus()).toEqual({ state: 'off' })
    expect(activeTool()).toBeNull()
    expect(tracingProblem()).toBeNull()
  })

  it('reads the value without minding case or spaces', () => {
    setTracingEnv({ TRACING_TOOL: '  Langfuse ', ...LANGFUSE_ENV })
    expect(activeTool()?.tool.id).toBe('langfuse')
  })
})

describe('TRACING_TOOL unset', () => {
  it('means Phoenix when PHOENIX_ENDPOINT is set, as before the setting existed', () => {
    setTracingEnv({ PHOENIX_ENDPOINT: PHOENIX_ENV.PHOENIX_ENDPOINT })
    expect(activeTool()?.tool.id).toBe('phoenix')
  })

  it('means off when PHOENIX_ENDPOINT is unset, and says nothing about it', () => {
    expect(tracingStatus()).toEqual({ state: 'off' })
    expect(tracingProblem()).toBeNull()
  })

  it('does not guess Langfuse from its settings being filled in', () => {
    setTracingEnv({ ...LANGFUSE_ENV })
    expect(activeTool()).toBeNull()
  })

  it('treats an empty value as unset', () => {
    setTracingEnv({ TRACING_TOOL: '', PHOENIX_ENDPOINT: PHOENIX_ENV.PHOENIX_ENDPOINT })
    expect(activeTool()?.tool.id).toBe('phoenix')
  })
})

describe('a named tool that cannot send', () => {
  it('sends nothing and names the missing settings in one line', () => {
    setTracingEnv({ TRACING_TOOL: 'langfuse', LANGFUSE_BASE_URL: LANGFUSE_ENV.LANGFUSE_BASE_URL, LANGFUSE_PUBLIC_KEY: 'pk' })
    const status = tracingStatus()
    expect(status.state).toBe('missing')
    expect(activeTool()).toBeNull()
    expect(tracingProblem()).toBe(
      '[tracing] TRACING_TOOL is langfuse, but LANGFUSE_SECRET_KEY is not set, so no traces are sent.',
    )
  })

  it('lists every missing setting', () => {
    setTracingEnv({ TRACING_TOOL: 'langfuse' })
    expect(tracingProblem()).toBe(
      '[tracing] TRACING_TOOL is langfuse, but LANGFUSE_BASE_URL, LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY are not set, so no traces are sent.',
    )
  })

  it('a blank required setting counts as missing', () => {
    setTracingEnv({ TRACING_TOOL: 'phoenix', PHOENIX_ENDPOINT: '   ' })
    expect(tracingStatus().state).toBe('missing')
  })

  it('a value naming no tool sends nothing and says what it takes', () => {
    setTracingEnv({ TRACING_TOOL: 'jaeger', ...PHOENIX_ENV })
    expect(tracingStatus()).toEqual({ state: 'unknown', value: 'jaeger' })
    expect(activeTool()).toBeNull()
    expect(tracingProblem()).toBe(
      '[tracing] TRACING_TOOL is "jaeger", which is not one of phoenix, langfuse, off, so no traces are sent.',
    )
  })
})

/** A fake for both tools' project lookups: Phoenix's single project and
 * Langfuse's list of the keys' projects. */
function stubProjectLookups() {
  const fetchMock = vi.fn(async (url: string) => {
    if (url.includes('/v1/projects/')) return Response.json({ data: { id: 'UHJvamVjdDoy', name: 'ottotester' } })
    if (url.includes('/api/public/projects')) return Response.json({ data: [{ id: 'lf-proj-1', name: 'ottotester' }] })
    return new Response('not found', { status: 404 })
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

describe('traceLinkFor', () => {
  it('links a run to the tool that got its trace, by project id', async () => {
    stubProjectLookups()
    setTracingEnv({ TRACING_TOOL: 'phoenix', ...PHOENIX_ENV })
    expect(await traceLinkFor(TRACE_ID, 'phoenix')).toEqual({
      label: 'Phoenix',
      url: `http://phoenix.browser:6006/projects/UHJvamVjdDoy/traces/${TRACE_ID}`,
    })
  })

  it('keeps a Phoenix run on Phoenix after the switch to Langfuse, while its settings remain', async () => {
    stubProjectLookups()
    setTracingEnv({ TRACING_TOOL: 'langfuse', ...LANGFUSE_ENV, ...PHOENIX_ENV })
    expect((await traceLinkFor(TRACE_ID, 'phoenix'))?.label).toBe('Phoenix')
    expect((await traceLinkFor(TRACE_ID, 'langfuse'))?.url).toBe(
      `http://langfuse.test:3000/project/lf-proj-1/traces/${TRACE_ID}`,
    )
  })

  it('shows no link once that tool\'s required settings are gone', async () => {
    stubProjectLookups()
    setTracingEnv({ TRACING_TOOL: 'langfuse', ...LANGFUSE_ENV, PHOENIX_PUBLIC_URL: PHOENIX_ENV.PHOENIX_PUBLIC_URL })
    expect(await traceLinkFor(TRACE_ID, 'phoenix')).toBeNull()
  })

  it('links an older run with no saved tool to the tool that is on', async () => {
    stubProjectLookups()
    setTracingEnv({ TRACING_TOOL: 'langfuse', ...LANGFUSE_ENV })
    expect((await traceLinkFor(TRACE_ID, undefined))?.label).toBe('Langfuse')
  })

  it('shows no link for an older run when no tool is on', async () => {
    stubProjectLookups()
    setTracingEnv({ TRACING_TOOL: 'off', ...PHOENIX_ENV })
    expect(await traceLinkFor(TRACE_ID, undefined)).toBeNull()
  })

  it('shows no link for a run with no trace, or a saved tool that no longer exists', async () => {
    stubProjectLookups()
    setTracingEnv({ TRACING_TOOL: 'phoenix', ...PHOENIX_ENV })
    expect(await traceLinkFor(undefined, 'phoenix')).toBeNull()
    expect(await traceLinkFor(TRACE_ID, 'zipkin')).toBeNull()
  })

  it('shows no Phoenix link when Phoenix has no link address', async () => {
    stubProjectLookups()
    setTracingEnv({ TRACING_TOOL: 'phoenix', PHOENIX_ENDPOINT: PHOENIX_ENV.PHOENIX_ENDPOINT })
    expect(await traceLinkFor(TRACE_ID, 'phoenix')).toBeNull()
  })
})
