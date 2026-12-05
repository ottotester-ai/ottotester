/**
 * The sender against real sockets, not a stubbed `fetch`.
 *
 * Two promises here need proof on the wire: that telemetry off sends nothing,
 * and that an outage leaves a run untouched, with the receiver refusing
 * connections and with it hanging. The rest of this
 * module's tests stub `fetch` and return a `Response`, which proves the
 * mapping and nothing about the network. A stubbed rejection cannot tell
 * you whether a real hang is bounded, because the stub is what decided
 * to reject. Codex made that point in review and it was right.
 *
 * So these run real HTTP servers on loopback:
 *   - one that accepts a connection and never answers, to prove the send
 *     gives up on its own rather than hanging a process,
 *   - one that is closed before the call, to prove a refused connection
 *     is an ordinary retry,
 *   - one that counts requests, to prove an install with telemetry off
 *     sends it nothing at all.
 *
 * No mocks anywhere in this file.
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { sendRunRecord } from '../sender.js'
import { collectRunRecords } from '@server/application/telemetry/collect.js'
import type { RunRecord } from '@server/domain/telemetry/runRecord.js'

const record = {
  recordId: '11111111-2222-4333-8444-555555555555',
  schemaVersion: 1,
  ranAt: '2026-09-09T10:00:00.000Z',
  runId: '1a2b3c4d-5e6f-4a8b-9c0d-1e2f3a4b5c6d',
  part: 'totals',
  model: 'z-ai/glm-4.7-flash',
  modelFloats: false,
  agentRole: 'generator',
  judge: { model: 'anthropic/claude-opus-4-6', modelFloats: false, promptVersion: 3 },
  appShape: { frameworks: ['react'], spa: true, authType: 'form', testCountBand: '10-50' },
  scores: [{ composite: 82, dimensions: { behaviorCorrectness: 4 }, flags: { emptyAssertion: 0 } }],
} as unknown as RunRecord

/** Start a server and return its address plus a list of what it saw. */
async function listen(
  handler: (respond: (status: number, body?: string) => void) => void,
): Promise<{ url: string; server: Server; hits: string[] }> {
  const hits: string[] = []
  const server = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`)
    handler((status, body = '') => res.writeHead(status).end(body))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${port}/v1/run-records`, server, hits }
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.closeAllConnections?.()
    server.close(() => resolve())
  })
}

let stateDir: string
let previousStateDir: string | undefined

beforeEach(async () => {
  previousStateDir = process.env.OTTOTESTER_STATE_DIR
  stateDir = await mkdtemp(path.join(tmpdir(), 'otto-telemetry-rt-'))
  process.env.OTTOTESTER_STATE_DIR = stateDir
})

afterEach(async () => {
  if (previousStateDir === undefined) delete process.env.OTTOTESTER_STATE_DIR
  else process.env.OTTOTESTER_STATE_DIR = previousStateDir
  await rm(stateDir, { recursive: true, force: true })
})

describe('a receiver that answers', () => {
  it('sends the record over a real socket and reads the real answer', async () => {
    const { url, server, hits } = await listen((respond) => respond(202))
    try {
      expect(await sendRunRecord(record, { TELEMETRY_URL: url })).toEqual({ kind: 'accepted' })
      expect(hits).toEqual(['POST /v1/run-records'])
    } finally {
      await close(server)
    }
  })

  it('reads a real refusal body and never retries it', async () => {
    const { url, server } = await listen((respond) =>
      respond(400, JSON.stringify({ error: 'appShape.spa: expected boolean' })),
    )
    try {
      expect(await sendRunRecord(record, { TELEMETRY_URL: url })).toEqual({
        kind: 'refused',
        status: 400,
        reason: 'appShape.spa: expected boolean',
      })
    } finally {
      await close(server)
    }
  })
})

describe('a receiver that refuses the connection', () => {
  it('gives up at once and asks to retry', async () => {
    // A closed port, so the kernel refuses. Nothing decided to reject
    // this on the sender's behalf.
    const { url, server } = await listen((respond) => respond(202))
    await close(server)

    const started = Date.now()
    const result = await sendRunRecord(record, { TELEMETRY_URL: url })
    expect(result.kind).toBe('retry')
    // Immediate rather than "eventually": a refused connection must not
    // spend the whole timeout.
    expect(Date.now() - started).toBeLessThan(2_000)
  })
})

describe('a receiver that takes the connection and never answers', () => {
  it('gives up on its own instead of hanging forever', async () => {
    // The failure that hangs a process if nothing bounds it, and the one
    // a stubbed rejection cannot demonstrate. This server accepts and
    // then does nothing at all.
    const { url, server } = await listen(() => {
      /* deliberately never responds */
    })
    try {
      const started = Date.now()
      const result = await sendRunRecord(record, { TELEMETRY_URL: url })
      const elapsed = Date.now() - started

      expect(result.kind).toBe('retry')
      // It came back, and it came back because the bound elapsed rather
      // than because the socket did anything.
      expect(elapsed).toBeGreaterThan(5_000)
      expect(elapsed).toBeLessThan(20_000)
    } finally {
      await close(server)
    }
  }, 30_000)
})

describe('an install with telemetry off', () => {
  it('sends nothing, proven by a receiver that counts what arrives', async () => {
    // Proven by capture. The address is real, reachable and
    // counting; the reason nothing arrives is the setting, not the wire.
    const { url, server, hits } = await listen((respond) => respond(202))
    try {
      const result = await collectRunRecords('1a2b3c4d-5e6f-4a8b-9c0d-1e2f3a4b5c6d', {
        TELEMETRY_ENABLED: 'false',
        TELEMETRY_URL: url,
      })
      expect(result.queued).toBe(0)
      // Give anything that wanted to fire a moment to do so.
      await new Promise((r) => setTimeout(r, 250))
      expect(hits).toEqual([])
    } finally {
      await close(server)
    }
  })
})
