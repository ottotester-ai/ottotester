/**
 * Carrying a record to the pool, and what each answer means.
 *
 * Two promises live here. A telemetry outage does not
 * fail, slow or alter a run, verified with the receiver refusing
 * connections and with it hanging, which are different failures and are
 * asserted separately below. And a refused record is logged
 * with the reason the receiver gave and never retried unchanged, because
 * a refusal is a disagreement about the shape and the same bytes get the
 * same answer forever.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  TELEMETRY_DRY_RUN_SETTING,
  TELEMETRY_URL_SETTING,
  isDryRun,
  sendProposalRecord,
  sendRunRecord,
  sentLogPath,
  telemetryUrl,
} from '../sender.js'
import type { RunRecord } from '@server/domain/telemetry/runRecord.js'
import { readPass } from '../pass.js'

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

/** A `Response` with the given status and body, without a real server. */
function reply(status: number, body = '', headers: Record<string, string> = {}) {
  return new Response(body, { status, headers })
}

let stateDir: string
let previousStateDir: string | undefined

beforeEach(async () => {
  previousStateDir = process.env.OTTOTESTER_STATE_DIR
  stateDir = await mkdtemp(path.join(tmpdir(), 'otto-telemetry-'))
  process.env.OTTOTESTER_STATE_DIR = stateDir
})

afterEach(async () => {
  if (previousStateDir === undefined) delete process.env.OTTOTESTER_STATE_DIR
  else process.env.OTTOTESTER_STATE_DIR = previousStateDir
  await rm(stateDir, { recursive: true, force: true })
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function sentLog(): Promise<string> {
  return readFile(sentLogPath(), 'utf8').catch(() => '')
}

describe('where records go', () => {
  it('follows the account service address when nothing says otherwise', () => {
    expect(telemetryUrl({})).toBe('https://cloud.ottotester.ai/v1/run-records')
  })

  it('follows an account service address that has a path of its own', () => {
    expect(telemetryUrl({ ACCOUNT_SERVICE_URL: 'http://app:3000/account/' })).toBe(
      'http://app:3000/account/v1/run-records',
    )
  })

  it('lets a self-hoster point it somewhere else', () => {
    expect(telemetryUrl({ [TELEMETRY_URL_SETTING]: 'http://localhost:4000/v1/run-records' }))
      .toBe('http://localhost:4000/v1/run-records')
  })

  it('ignores a blank setting rather than posting to an empty address', () => {
    expect(telemetryUrl({ [TELEMETRY_URL_SETTING]: '   ' })).toBe(
      'https://cloud.ottotester.ai/v1/run-records',
    )
  })

  it('moves an address left on the retired domain to the current one', () => {
    const retired = `https://api.${['ottocloud', 'ai'].join('.')}/v1/run-records`
    expect(telemetryUrl({ [TELEMETRY_URL_SETTING]: retired })).toBe(
      'https://cloud.ottotester.ai/v1/run-records',
    )
  })
})

describe('the receiver accepts it', () => {
  it('reports it sent, on the 202 the receiver actually answers', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(202))
    vi.stubGlobal('fetch', fetchMock)

    expect(await sendRunRecord(record, {})).toEqual({ kind: 'accepted' })

    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('https://cloud.ottotester.ai/v1/run-records')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body)).toEqual(record)
  })

  it('sends no credential, because contributing needs no account', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(202))
    vi.stubGlobal('fetch', fetchMock)
    await sendRunRecord(record, {})
    const headers = fetchMock.mock.calls[0]![1].headers as Record<string, string>
    expect(Object.keys(headers)).toEqual(['Content-Type'])
  })

  it('writes what left to a file an operator can read', async () => {
    // The whole record, not a summary of it: the question
    // somebody actually has is "what did you send about me".
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(202)))
    await sendRunRecord(record, {})

    const line = JSON.parse((await sentLog()).trim())
    expect(line.outcome).toBe('sent 202')
    expect(line.record).toEqual(record)
    expect(typeof line.at).toBe('string')
  })

  it('strips a persistent id a queued record still carries', async () => {
    // The upgrade gap: a row queued by an earlier version holds installId in
    // its stored payload, and the dispatcher sends it unchanged. The send
    // boundary removes it, so the wire and the local log both keep the "no
    // persistent identifier" promise for the backlog too.
    const legacy = { ...record, installId: '5e6f1d3c-0b2a-4c8e-9f1a-2b3c4d5e6f70' } as unknown as RunRecord
    const fetchMock = vi.fn().mockResolvedValue(reply(202))
    vi.stubGlobal('fetch', fetchMock)

    await sendRunRecord(legacy, {})

    const sent = JSON.parse(fetchMock.mock.calls[0]![1].body)
    expect(sent).not.toHaveProperty('installId')
    const line = JSON.parse((await sentLog()).trim())
    expect(line.record).not.toHaveProperty('installId')
  })
})

describe('the receiver refuses it', () => {
  it('keeps the reason the receiver gave, which names the field', async () => {
    // Without this sentence somebody has to guess which field of a
    // closed shape was wrong.
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(reply(400, JSON.stringify({ error: 'appShape.frameworks: not in the set' }))),
    )
    expect(await sendRunRecord(record, {})).toEqual({
      kind: 'refused',
      status: 400,
      reason: 'appShape.frameworks: not in the set',
    })
  })

  it.each([
    [400, 'a shape the receiver will not take'],
    [409, 'a second totals record for a run that already has one'],
    [413, 'a body over the 64 KB the receiver reads'],
  ])('refuses rather than retries on %i, which is %s', async (status) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(status, '{"error":"no"}')))
    const result = await sendRunRecord(record, {})
    expect(result.kind).toBe('refused')
  })

  it('still refuses when the body is not the shape a refusal should be', async () => {
    // A refusal that cannot be parsed is still a refusal. Reading it
    // defensively is what stops a receiver returning an HTML error page
    // from turning a dead row into a retry loop.
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(400, '<html>bad request</html>')))
    const result = await sendRunRecord(record, {})
    expect(result.kind).toBe('refused')
    if (result.kind === 'refused') expect(result.reason).toContain('html')
  })

  it('says so plainly when the refusal carries no reason', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(400, '')))
    const result = await sendRunRecord(record, {})
    if (result.kind === 'refused') expect(result.reason).toBe('no reason given')
  })

  it('logs the refusal, so it is readable without asking us', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(400, '{"error":"scores: too many"}')))
    await sendRunRecord(record, {})
    expect(await sentLog()).toContain('refused 400: scores: too many')
  })
})

describe('the receiver is having trouble', () => {
  it.each([408, 500, 502, 503])('retries a %i, which may differ in a minute', async (status) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(status)))
    expect((await sendRunRecord(record, {})).kind).toBe('retry')
  })

  it('waits as long as a rate limit asks, in seconds', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(429, '', { 'Retry-After': '90' })))
    expect(await sendRunRecord(record, {})).toEqual({
      kind: 'retry',
      reason: '429 rate-limited',
      retryAfterSeconds: 90,
    })
  })

  it('waits as long as a rate limit asks, as a date', async () => {
    const when = new Date(Date.now() + 120_000).toUTCString()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(429, '', { 'Retry-After': when })))
    const result = await sendRunRecord(record, {})
    expect(result.kind).toBe('retry')
    if (result.kind === 'retry') expect(result.retryAfterSeconds).toBeGreaterThan(100)
  })

  it('retries when the connection is refused', async () => {
    // The easy outage: nothing is listening, so it fails at once.
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED')))
    const result = await sendRunRecord(record, {})
    expect(result.kind).toBe('retry')
    if (result.kind === 'retry') expect(result.reason).toContain('ECONNREFUSED')
  })

  it('retries when the receiver takes the connection and never answers', async () => {
    // The outage that hangs a process if nothing bounds it, which is why
    // it is tested separately from a refused connection.
    const timeout = new Error('The operation was aborted due to timeout')
    timeout.name = 'TimeoutError'
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(timeout))
    const result = await sendRunRecord(record, {})
    expect(result.kind).toBe('retry')
    if (result.kind === 'retry') expect(result.reason).toContain('timeout')
  })

  it('actually bounds the call, rather than only handling the error', async () => {
    // The test above proves the mapping. This one proves the signal is
    // attached, which is the part that makes the mapping reachable.
    const fetchMock = vi.fn().mockResolvedValue(reply(202))
    vi.stubGlobal('fetch', fetchMock)
    await sendRunRecord(record, {})
    expect(fetchMock.mock.calls[0]![1].signal).toBeInstanceOf(AbortSignal)
  })

  it('does not log a record it never managed to send', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED')))
    await sendRunRecord(record, {})
    expect(await sentLog()).toBe('')
  })
})

describe('a dry run', () => {
  it('is off unless somebody asks for it', () => {
    expect(isDryRun({})).toBe(false)
    expect(isDryRun({ [TELEMETRY_DRY_RUN_SETTING]: 'false' })).toBe(false)
    expect(isDryRun({ [TELEMETRY_DRY_RUN_SETTING]: 'true' })).toBe(true)
    expect(isDryRun({ [TELEMETRY_DRY_RUN_SETTING]: '1' })).toBe(true)
  })

  it('prints the exact payload and sends nothing', async () => {
    // The bytes, not a description of them, so what is
    // printed is what would have gone.
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    expect(await sendRunRecord(record, { [TELEMETRY_DRY_RUN_SETTING]: 'true' })).toEqual({
      kind: 'dry-run',
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(log.mock.calls[0]![0]).toContain(JSON.stringify(record))
  })

  it('records in the log that it was a dry run, not a send', async () => {
    vi.stubGlobal('fetch', vi.fn())
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await sendRunRecord(record, { [TELEMETRY_DRY_RUN_SETTING]: 'true' })
    expect(await sentLog()).toContain('"outcome":"dry-run"')
  })
})

describe('the log never gets in the way', () => {
  it('sends even when the state directory cannot be written', async () => {
    // A log that cannot be written must not stop a record being sent. A
    // read-only state directory is a deployment choice, not a fault.
    process.env.OTTOTESTER_STATE_DIR = path.join(stateDir, 'a-file-not-a-directory', 'nested')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(202)))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await rm(stateDir, { recursive: true, force: true })

    expect(await sendRunRecord(record, {})).toEqual({ kind: 'accepted' })
  })
})

describe('a proposal record', () => {
  const proposal = {
    recordId: '22222222-3333-4444-8555-666666666666',
    schemaVersion: 1,
    proposalId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
    pass: 'proposer',
    proposedAt: '2026-10-26T10:00:00.000Z',
    model: 'moonshotai/kimi-k2.6',
    modelFloats: false,
    judge: { model: 'anthropic/claude-sonnet-4-5', modelFloats: false, promptVersion: 4 },
    tokens: 9000,
    costCents: null,
    scores: [{ ordinal: 0, intent: 'negative', kept: true, composite: 70, dimensions: { requirementsFidelity: 3, testability: 2 } }],
  } as unknown as Parameters<typeof sendProposalRecord>[0]

  it('goes to the proposal route under the account service', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(202))
    vi.stubGlobal('fetch', fetchMock)

    expect(await sendProposalRecord(proposal, {})).toEqual({ kind: 'accepted' })
    expect(fetchMock.mock.calls[0]![0]).toBe('https://cloud.ottotester.ai/v1/proposal-records')
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual(proposal)
    expect(await sentLog()).toContain(proposal.recordId)
  })

  it('goes to a set TELEMETRY_URL unchanged, the same address run records use', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(202))
    vi.stubGlobal('fetch', fetchMock)
    const env = { [TELEMETRY_URL_SETTING]: 'http://collector.local/ingest' }

    await sendProposalRecord(proposal, env)
    await sendRunRecord(record, env)
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      'http://collector.local/ingest',
      'http://collector.local/ingest',
    ])
  })

  it('is refused with the receiver reason, like a run record', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(400, JSON.stringify({ error: 'scores[0].kept does not belong on a refiner pass' }))))
    expect(await sendProposalRecord(proposal, {})).toEqual({
      kind: 'refused',
      status: 400,
      reason: 'scores[0].kept does not belong on a refiner pass',
    })
  })

  it('is printed and not sent on a dry run', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    expect(await sendProposalRecord(proposal, { [TELEMETRY_DRY_RUN_SETTING]: 'true' })).toEqual({ kind: 'dry-run' })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('the pass an accepting reply carries', () => {
  const pass = 'eyJhbGciOiJIUzI1NiJ9.eyJpc3MiOiJvdHRvY2xvdWQifQ.c2lnbmF0dXJl'

  it('is kept from a 202 reply, for the next recommendations request', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(202, JSON.stringify({ pass }))))
    await sendRunRecord(record, {})
    expect(await readPass()).toBe(pass)
  })

  it('changes nothing when the reply has no body or no pass', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(202, JSON.stringify({ pass }))))
    await sendRunRecord(record, {})
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(202)))
    await sendRunRecord(record, {})
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(202, JSON.stringify({ other: 1 }))))
    await sendRunRecord(record, {})
    expect(await readPass()).toBe(pass)
  })

  it('is not kept when it is not shaped like a pass', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(202, JSON.stringify({ pass: 'not a token' }))))
    await sendRunRecord(record, {})
    expect(await readPass()).toBeNull()
  })
})
