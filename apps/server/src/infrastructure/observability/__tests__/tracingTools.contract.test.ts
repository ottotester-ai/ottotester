/**
 * The tracing tool contract: every adapter in `TRACING_TOOLS` goes
 * through the same checks, so a new tool cannot skip a part.
 *
 * Each adapter is pointed at one fake HTTP server on this machine and
 * must:
 *   - describe every setting with a label and help line, with at least
 *     one required setting;
 *   - build where traces go on that server, with a sign-in header made
 *     from its secret settings;
 *   - post the auditor's scores to the server, or say scores are not
 *     supported;
 *   - build a trace link holding the trace id, or say it has none;
 *   - pass its connection test against the server, and answer a refused
 *     key or a missing server with the fixed results, worded by
 *     `connectionMessage`;
 *   - say where to look for its test trace.
 *
 * The fake answers every lookup with an id in both shapes tools use (a
 * single project and a list of them), so it knows no tool's address
 * layout. Each adapter's own test file covers its exact addresses and
 * bodies; this one covers that the parts exist and work.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

import { TRACING_TOOLS, TRACING_OFF, connectionMessage } from '../tracingTools.js'
import type { ScoreInput, ToolSettingValues, TracingToolAdapter } from '../provider.js'
import { __resetPhoenixProjectIdsForTesting } from '../phoenix.js'
import { __resetLangfuseProjectIdsForTesting } from '../langfuse.js'

interface Received {
  method: string
  url: string
  body: string
}

let server: http.Server
let origin = ''
let refuse = false
const received: Received[] = []

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      received.push({ method: req.method ?? '', url: req.url ?? '', body })
      if (refuse) {
        res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"message":"unauthorized"}')
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      // A request with a query string (a paged list) gets a real list.
      // Any other gets an id both as a single project (`data.id`) and as
      // the first of a list (`data[0].id`). No tool's paths are assumed.
      const one = { id: 'proj-1', name: 'contract' }
      res.end(JSON.stringify(req.url?.includes('?') ? { data: [one] } : { data: { ...one, 0: one } }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

afterEach(() => {
  refuse = false
  received.length = 0
  __resetPhoenixProjectIdsForTesting()
  __resetLangfuseProjectIdsForTesting()
})

/** A value for every setting: the fake server for addresses, a made-up
 * string for the rest. */
function sampleValues(tool: TracingToolAdapter, secretSuffix = ''): ToolSettingValues {
  const values: Record<string, string> = {}
  for (const s of tool.settings) {
    values[s.name] = s.url ? origin : `value-of-${s.name.toLowerCase()}${s.secret ? secretSuffix : ''}`
  }
  return values
}

const TRACE_ID = '0af7651916cd43dd8448eb211c80319c'
const RUN = { runId: 'contract-run', traceId: TRACE_ID, rootSpanId: 'b7ad6b7169203331' }
const SCORES: ScoreInput[] = [
  { runId: 'contract-run', name: 'auditor.generator.login.tqi', value: 81, comment: 'clear steps' },
  { runId: 'contract-run', name: 'auditor.generator.login.flakeResistance', value: 3 },
]

describe('the adapter list', () => {
  it('names each tool once, by a lowercase id that is not the off value', () => {
    const ids = TRACING_TOOLS.map((t) => t.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const id of ids) {
      expect(id).toMatch(/^[a-z][a-z0-9-]*$/)
      expect(id).not.toBe(TRACING_OFF)
    }
  })
})

describe.each(TRACING_TOOLS.map((t) => [t.label, t] as const))('%s adapter', (_label, tool) => {
  it('describes every setting for an operator, with at least one required', () => {
    expect(tool.label.trim()).not.toBe('')
    expect(tool.settings.length).toBeGreaterThan(0)
    expect(tool.settings.some((s) => s.required)).toBe(true)
    for (const s of tool.settings) {
      expect(s.name).toMatch(/^[A-Z][A-Z0-9_]*$/)
      expect(s.label.trim()).not.toBe('')
      expect(s.help.trim()).not.toBe('')
    }
  })

  it('sends traces to its address, signed in with its secret settings', () => {
    const values = sampleValues(tool)
    const dest = tool.destination(values)
    expect(dest.url.startsWith(`${origin}/`)).toBe(true)
    if (tool.settings.some((s) => s.secret)) {
      // The sign-in header changes when the secrets do: it is built from them.
      const other = tool.destination(sampleValues(tool, '-changed'))
      expect(JSON.stringify(other.headers)).not.toBe(JSON.stringify(dest.headers))
    }
  })

  it('posts every score, or says scores are not supported', async () => {
    if (tool.recordScores === 'not supported') return
    const outcome = await tool.recordScores(sampleValues(tool), RUN, SCORES)
    expect(outcome.failed).toBe(0)
    const posted = received.filter((r) => r.method === 'POST').map((r) => r.body).join('\n')
    for (const s of SCORES) expect(posted).toContain(s.name)
  })

  it('counts refused score posts, and says why in words', async () => {
    if (tool.recordScores === 'not supported') return
    refuse = true
    const outcome = await tool.recordScores(sampleValues(tool), RUN, SCORES)
    expect(outcome.failed).toBe(SCORES.length)
    expect(outcome.lastError).toMatch(/\w+/)
  })

  it('builds a trace link holding the trace id, or says it has none', async () => {
    if (tool.traceUrl === 'none') return
    const url = await tool.traceUrl(sampleValues(tool), TRACE_ID)
    expect(url).not.toBeNull()
    expect(url).toMatch(/^https?:\/\//)
    expect(url).toContain(TRACE_ID)
  })

  it('passes its connection test against a server that takes its settings', async () => {
    const values = sampleValues(tool)
    const result = await tool.testConnection(values)
    expect(result).toEqual({ ok: true })
    expect(connectionMessage(tool, values, result)).toBe(`Connected to ${tool.label}.`)
  })

  it('answers a refused key with the fixed result, and its message names the tool', async () => {
    refuse = true
    const values = sampleValues(tool)
    const result = await tool.testConnection(values)
    expect(result).toEqual({ ok: false, problem: 'refused' })
    expect(connectionMessage(tool, values, result)).toBe(tool.refusedMessage)
    expect(tool.refusedMessage).toContain(tool.label)
    expect(tool.refusedMessage).toMatch(/refused/)
  })

  it('says it cannot reach a tool that is not there', async () => {
    const values: Record<string, string> = { ...sampleValues(tool) }
    for (const s of tool.settings) if (s.url) values[s.name] = 'http://127.0.0.1:9'
    const result = await tool.testConnection(values)
    expect(result).toEqual({ ok: false, problem: 'unreachable' })
    expect(connectionMessage(tool, values, result)).toMatch(new RegExp(`^Couldn't reach ${tool.label} at http://127\\.0\\.0\\.1:9\\.`))
  })

  it('says where to look for its test trace', () => {
    expect(tool.testTraceHint(sampleValues(tool))).toMatch(new RegExp(`^Open ${tool.label} `))
  })

  it('marks each setting as at most one kind of value, and headers as secret', () => {
    for (const s of tool.settings) {
      expect(s.url && s.headers).toBe(false)
      if (s.headers) expect(s.secret).toBe(true)
    }
  })
})
