/**
 * An AI SDK call's trace, end to end, as a tracing tool receives it.
 *
 * Starts the real tracing pipeline (`initOtel`: the OpenTelemetry SDK, the
 * redaction processor, the OpenInference processor, the export switch and
 * the OTLP exporter, plus the AI SDK's telemetry registration) with Phoenix
 * pointed at a stand-in receiver on this machine. Then one model call runs
 * through the gate inside a run span, and the receiver's OTLP bodies are
 * decoded and read:
 *
 *   - an LLM span arrives, marked `openinference.span.kind = LLM`, with the
 *     call's token counts and the run id;
 *   - it sits in the run's trace, under the run span;
 *   - a registered secret in the prompt and the answer arrives masked;
 *   - 100 spans ending at once all arrive, though the receiver answers
 *     slowly.
 *
 * Only the model is a stand-in. Everything from the gate to the socket is
 * real, so a package upgrade that drops the AI SDK's spans, breaks the
 * OpenInference mapping or skips redaction fails here.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import { trace, context } from '@opentelemetry/api'
import { MockLanguageModelV4, finish, v4Usage } from '@server/infrastructure/llm/__tests__/_mockModel.js'

// A value registered for masking, built here so the file holds no
// key-shaped text for the repository's secret scan to flag.
const SECRET = ['masked', 'bearer', String(process.pid), String(Date.now())].join('-')

// ── A minimal OTLP protobuf reader ──────────────────────────────────
// Enough of the wire format to read spans: field number, wire type,
// varints and length-delimited fields. Field numbers are OTLP's
// (opentelemetry/proto/trace/v1/trace.proto, common/v1/common.proto).

type Field = { no: number; wire: number; varint?: bigint; bytes?: Buffer }

function fields(buf: Buffer): Field[] {
  const out: Field[] = []
  let i = 0
  const varint = (): bigint => {
    let shift = 0n
    let v = 0n
    for (;;) {
      const b = buf[i++]
      v |= BigInt(b & 0x7f) << shift
      if ((b & 0x80) === 0) return v
      shift += 7n
    }
  }
  while (i < buf.length) {
    const key = Number(varint())
    const no = key >> 3
    const wire = key & 7
    if (wire === 0) out.push({ no, wire, varint: varint() })
    else if (wire === 2) {
      const len = Number(varint())
      out.push({ no, wire, bytes: buf.subarray(i, i + len) })
      i += len
    } else if (wire === 1) { out.push({ no, wire, bytes: buf.subarray(i, i + 8) }); i += 8 }
    else if (wire === 5) { out.push({ no, wire, bytes: buf.subarray(i, i + 4) }); i += 4 }
    else throw new Error(`unknown wire type ${wire}`)
  }
  return out
}
const sub = (f: Field[], no: number) => f.filter((x) => x.no === no && x.bytes).map((x) => fields(x.bytes!))

interface DecodedSpan { name: string; traceId: string; spanId: string; parentSpanId: string; attributes: Record<string, string | number | boolean> }

function anyValue(f: Field[]): string | number | boolean {
  for (const x of f) {
    if (x.no === 1 && x.bytes) return x.bytes.toString('utf8')
    if (x.no === 2 && x.varint !== undefined) return x.varint !== 0n
    if (x.no === 3 && x.varint !== undefined) return Number(x.varint)
    if (x.no === 4 && x.bytes) return x.bytes.readDoubleLE(0)
  }
  return ''
}

function spansOf(body: Buffer): DecodedSpan[] {
  const spans: DecodedSpan[] = []
  for (const rs of sub(fields(body), 1)) {
    for (const ss of sub(rs, 2)) {
      for (const sp of sub(ss, 2)) {
        const one = (no: number) => sp.find((x) => x.no === no)?.bytes
        const attributes: DecodedSpan['attributes'] = {}
        for (const kv of sub(sp, 9)) {
          const key = kv.find((x) => x.no === 1)?.bytes?.toString('utf8') ?? ''
          attributes[key] = anyValue(sub(kv, 2)[0] ?? [])
        }
        spans.push({
          name: one(5)?.toString('utf8') ?? '',
          traceId: one(1)?.toString('hex') ?? '',
          spanId: one(2)?.toString('hex') ?? '',
          parentSpanId: one(4)?.toString('hex') ?? '',
          attributes,
        })
      }
    }
  }
  return spans
}

// ── The stand-in receiver ───────────────────────────────────────────

const bodies: Buffer[] = []
let server: http.Server
/** How long the receiver waits before it answers a send. */
let answerDelayMs = 0

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      if (req.method === 'POST' && req.url?.endsWith('/v1/traces')) {
        bodies.push(Buffer.concat(chunks))
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/x-protobuf' })
          res.end()
        }, answerDelayMs)
        return
      }
      // The start-up connection check.
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [] }))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  vi.stubEnv('TRACING_TOOL', 'phoenix')
  vi.stubEnv('PHOENIX_ENDPOINT', `http://127.0.0.1:${(server.address() as AddressInfo).port}`)
})

afterAll(async () => {
  vi.unstubAllEnvs()
  await new Promise<void>((r) => server.close(() => r()))
})

describe('an AI SDK call, traced to the tracing tool', () => {
  it('arrives as an LLM span with its token counts and run, under the run span, with secrets masked', async () => {
    const { initOtel, flushOtelSDK } = await import('../otelInit.js')
    const { registerActiveBearers } = await import('../redaction.js')
    const { callLlm } = await import('@server/infrastructure/llm/index.js')
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await initOtel()
    const release = registerActiveBearers([SECRET])

    const model = new MockLanguageModelV4({
      modelId: 'stand-in-model',
      doGenerate: async () => ({
        content: [{ type: 'text', text: `The key is ${SECRET}.` }],
        finishReason: finish('stop'),
        usage: v4Usage(1234, 56, { cacheRead: 1000 }),
        warnings: [],
      }),
    })

    const tracer = trace.getTracer('test')
    let runTraceId = ''
    let runSpanId = ''
    await tracer.startActiveSpan('test-run', { attributes: { 'openinference.span.kind': 'CHAIN' } }, async (runSpan) => {
      runTraceId = runSpan.spanContext().traceId
      runSpanId = runSpan.spanContext().spanId
      await context.with(trace.setSpan(context.active(), runSpan), () => callLlm({
        billing: { orgId: 'org-test' },
        model,
        agent: 'agent:test',
        traceId: 'run-trace-1',
        systemPrompt: 'Answer briefly.',
        userPrompt: `Use ${SECRET} to sign in.`,
      }))
      runSpan.end()
    })
    await flushOtelSDK()
    release()
    await vi.waitFor(() => {
      if (!spansOf(Buffer.concat(bodies)).some((s) => s.attributes['openinference.span.kind'] === 'LLM')) throw new Error('no LLM span yet')
    }, { timeout: 10_000 })

    const spans = bodies.flatMap(spansOf)
    const llm = spans.find((s) => s.attributes['openinference.span.kind'] === 'LLM')!
    expect(llm.attributes['llm.token_count.prompt']).toBe(1234)
    expect(llm.attributes['llm.token_count.completion']).toBe(56)

    // In the run's trace, and under the run span: walk the parents up.
    expect(llm.traceId).toBe(runTraceId)
    const byId = new Map(spans.map((s) => [s.spanId, s]))
    let up: DecodedSpan | undefined = llm
    const chain: string[] = []
    while (up && up.parentSpanId) { chain.push(up.parentSpanId); up = byId.get(up.parentSpanId) }
    expect(chain).toContain(runSpanId)

    // The call's own top span (the AI SDK's agent span, which the LLM span
    // sits under) carries the run id as metadata, under its full name.
    const callSpan = spans.find((s) => s.attributes['openinference.span.kind'] === 'AGENT')!
    expect(chain).toContain(callSpan.spanId)
    expect(callSpan.attributes['metadata.ottotester.run.id']).toBe('run-trace-1')
    // Named after its call site, so the trace list reads by agent.
    expect(callSpan.name).toBe('invoke_agent agent:test')

    // The secret was in the prompt and the answer; it never arrives.
    const everything = JSON.stringify(spans)
    expect(everything).toContain('Answer briefly.')
    expect(everything).not.toContain(SECRET)
  }, 30_000)

  it('loses no span when many end at once and the tool answers slowly', async () => {
    // The OTLP exporter refuses a send while 30 of its own are waiting
    // for an answer. Sent one per span, 100 spans ending together against
    // a slow receiver lost 70 of them, each with a warning.
    const { initOtel, flushOtelSDK } = await import('../otelInit.js')
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await initOtel()
    answerDelayMs = 300
    try {
      const tracer = trace.getTracer('test')
      const ended = Array.from({ length: 100 }, (_, i) =>
        tracer.startSpan(`burst-${i}`, { attributes: { 'openinference.span.kind': 'TOOL' } }))
      for (const span of ended) span.end()
      await flushOtelSDK()

      const arrived = new Set(bodies.flatMap(spansOf).map((s) => s.name).filter((n) => n.startsWith('burst-')))
      expect(arrived.size).toBe(100)
      expect(warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('did not take a trace'))).toEqual([])
    } finally {
      answerDelayMs = 0
    }
  }, 30_000)
})
