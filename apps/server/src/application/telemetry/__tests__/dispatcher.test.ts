/**
 * What each answer from the receiver does to the queued row.
 *
 * Criterion 11 is one line of contract with two halves that must not be
 * confused. A refusal is a disagreement about the shape of a record, so
 * retrying sends the same bytes for the same answer forever and the row
 * belongs in the dead letter queue where somebody will see it. An outage
 * is the opposite and the row should wait. Getting this backwards is
 * either a loop nobody notices or data thrown away, so it is asserted
 * per answer rather than per branch.
 */
import { beforeEach, describe, it, expect, vi } from 'vitest'

const sendRunRecord = vi.fn(async () => ({ kind: 'accepted' as const }))
const sendProposalRecord = vi.fn(async () => ({ kind: 'accepted' as const }))
vi.mock('@server/infrastructure/telemetry/sender.js', () => ({
  sendRunRecord: (...a: unknown[]) => sendRunRecord(...(a as [])),
  sendProposalRecord: (...a: unknown[]) => sendProposalRecord(...(a as [])),
}))

const telemetryIdFor = vi.fn(async (kind: string, ownId: string) => `made-for-${kind}-${ownId.length}`)
vi.mock('@server/domain/telemetry/telemetryIdRepository.js', () => ({
  telemetryIdFor: (...a: unknown[]) => telemetryIdFor(...(a as [string, string])),
}))

import { outcomeFor, resolvePollIntervalMs, telemetryTransport, TELEMETRY_POLL_SETTING } from '../dispatcher.js'
import type { TelemetryOutboxRow } from '@server/db/models/TelemetryOutbox.js'

describe('which route a queued row is sent to', () => {
  const row = (over: Partial<TelemetryOutboxRow>) => ({ payload: { recordId: 'r' }, ...over }) as TelemetryOutboxRow

  it('sends a proposal row as a proposal record', async () => {
    await telemetryTransport.dispatch(row({ kind: 'proposal' }))
    expect(sendProposalRecord).toHaveBeenCalledTimes(1)
    expect(sendRunRecord).not.toHaveBeenCalled()
  })

  it('sends a row with no kind as a run record, because it predates proposal records', async () => {
    sendProposalRecord.mockClear()
    await telemetryTransport.dispatch(row({}))
    expect(sendRunRecord).toHaveBeenCalledTimes(1)
    expect(sendProposalRecord).not.toHaveBeenCalled()
  })
})

describe('a row queued by an older version', () => {
  const OWN = '1a2b3c4d-5e6f-4a8b-9c0d-1e2f3a4b5c6d'
  const row = (over: Partial<TelemetryOutboxRow>) => over as TelemetryOutboxRow

  beforeEach(() => {
    sendRunRecord.mockClear()
    sendProposalRecord.mockClear()
    telemetryIdFor.mockClear()
  })

  it('has the run own id exchanged before it is sent', async () => {
    await telemetryTransport.dispatch(row({ runId: OWN, payload: { recordId: 'r', runId: OWN, scores: [] } }))
    expect(telemetryIdFor).toHaveBeenCalledWith('run', OWN)
    const sent = (sendRunRecord.mock.calls as unknown[][])[0]![0] as Record<string, unknown>
    expect(JSON.stringify(sent)).not.toContain(OWN)
    // Everything else is as it was stored.
    expect(sent).toEqual({ recordId: 'r', runId: `made-for-run-${OWN.length}`, scores: [] })
  })

  it('has both passes of a proposal go under one id', async () => {
    for (const pass of ['proposer', 'refiner'] as const) {
      await telemetryTransport.dispatch(row({ kind: 'proposal', proposalId: OWN, pass, payload: { recordId: pass, proposalId: OWN } }))
    }
    const sent = (sendProposalRecord.mock.calls as unknown[][]).map((c) => c[0] as { proposalId: string })
    expect(sent.map((r) => r.proposalId)).toEqual([`made-for-proposal-${OWN.length}`, `made-for-proposal-${OWN.length}`])
    expect(JSON.stringify(sent)).not.toContain(OWN)
  })

  it('leaves a row queued now exactly as it was stored', async () => {
    const payload = { recordId: 'r', runId: 'random-id-made-for-telemetry' }
    await telemetryTransport.dispatch(row({ runId: OWN, payload }))
    expect(telemetryIdFor).not.toHaveBeenCalled()
    expect((sendRunRecord.mock.calls as unknown[][])[0]![0]).toEqual(payload)
  })
})

describe('what the receiver said, and what happens to the row', () => {
  it('settles a record the pool took', () => {
    expect(outcomeFor({ kind: 'accepted' })).toEqual({ kind: 'sent' })
  })

  it('settles a dry run rather than leaving it to print forever', () => {
    // A dry run that put the row back would print the same record on
    // every tick, and the log line already says nothing was sent.
    expect(outcomeFor({ kind: 'dry-run' })).toEqual({ kind: 'sent' })
  })

  it('kills a refused record instead of sending it again', () => {
    expect(outcomeFor({ kind: 'refused', status: 400, reason: 'scores: too many' })).toEqual({
      kind: 'dead',
      reason: 'refused 400: scores: too many',
    })
  })

  it('carries the receiver reason into the row, not just the status', () => {
    // The row is what an operator reads when they ask why nothing is
    // arriving. A bare "400" makes them go and reproduce it.
    const outcome = outcomeFor({ kind: 'refused', status: 400, reason: 'appShape.spa: expected boolean' })
    expect(outcome.kind).toBe('dead')
    if (outcome.kind === 'dead') expect(outcome.reason).toContain('appShape.spa: expected boolean')
  })

  it('retries an outage', () => {
    expect(outcomeFor({ kind: 'retry', reason: 'network: ECONNREFUSED' })).toEqual({
      kind: 'failed',
      reason: 'network: ECONNREFUSED',
    })
  })

  it('waits as long as a rate limit asked, rather than using its own curve', () => {
    expect(outcomeFor({ kind: 'retry', reason: '429 rate-limited', retryAfterSeconds: 90 })).toEqual({
      kind: 'failed',
      reason: '429 rate-limited',
      retryAfterSeconds: 90,
    })
  })

  it('leaves the wait to the channel when the receiver did not say', () => {
    const outcome = outcomeFor({ kind: 'retry', reason: 'receiver returned 503' })
    expect(outcome).not.toHaveProperty('retryAfterSeconds')
  })

  it('never retries anything the receiver refused', () => {
    // Asserted across every refusal the receiver publishes rather than
    // on the one status a single case happens to use.
    for (const status of [400, 409, 413, 404, 422]) {
      expect(outcomeFor({ kind: 'refused', status, reason: 'no' }).kind).toBe('dead')
    }
  })
})

describe('how often the loop looks', () => {
  it('waits a minute by default, which keeps an install inside the published limit', () => {
    // The receiver takes 120 records a minute from one address and the
    // generic loop claims at most 50 in a tick.
    expect(resolvePollIntervalMs({})).toBe(60_000)
  })

  it('takes a setting in seconds', () => {
    expect(resolvePollIntervalMs({ [TELEMETRY_POLL_SETTING]: '5' })).toBe(5_000)
  })

  it('falls back rather than spinning on a value that makes no sense', () => {
    for (const raw of ['0', '-3', 'soon', '']) {
      expect(resolvePollIntervalMs({ [TELEMETRY_POLL_SETTING]: raw })).toBe(60_000)
    }
  })

  it('will not be talked into a tighter loop than a second', () => {
    expect(resolvePollIntervalMs({ [TELEMETRY_POLL_SETTING]: '0.001' })).toBe(1_000)
  })

  it('will not be talked into waiting more than an hour', () => {
    expect(resolvePollIntervalMs({ [TELEMETRY_POLL_SETTING]: '86400' })).toBe(60 * 60 * 1_000)
  })
})
