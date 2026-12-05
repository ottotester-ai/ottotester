/**
 * Tests that `enqueueCandidateProposal` persists `triggeredByUserId`
 * onto the outbox row it creates — and only when a user is
 * present.
 *
 * The proposer is outbox-dispatched, so the triggering user has to ride
 * ON the row from enqueue time to reach the transport's out-of-run spend
 * accounting. This exercises the REAL enqueue chain (the typed
 * `enqueueCandidateProposal` helper → the generic outbox repo's
 * `enqueue`) against a mocked Mongoose model, asserting the field the
 * model is asked to `create`:
 *
 *   - provided  → the row carries `triggeredByUserId` (upload / re-propose)
 *   - absent    → the row has NO `triggeredByUserId` key (boot-backfill /
 *                 legacy), so the spend accounting buckets its spend under
 *                 `system`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

/** Fake the Mongoose model: the generic outbox `enqueue` calls
 * `model.create(doc)` then `doc.toObject()`, so the spy returns a
 * `toObject`-able echo of exactly what it was handed. */
const createSpy = vi.fn(async (doc: Record<string, unknown>) => ({
  toObject: () => doc,
}))

vi.mock('@server/db/models/CandidateProposalOutbox.js', () => ({
  CandidateProposalOutbox: { create: createSpy },
}))

const { enqueueCandidateProposal } = await import(
  '../candidateProposalOutboxRepository.js'
)

beforeEach(() => {
  createSpy.mockClear()
})

describe('enqueueCandidateProposal — triggeredByUserId', () => {
  it('stamps triggeredByUserId on the row when a user triggered the proposal', async () => {
    await enqueueCandidateProposal({
      workspaceId: 'ws-1',
      applicationId: 'app-1',
      referenceDocId: 'doc-1',
      triggeredByUserId: 'user_Ab3-9',
    })

    expect(createSpy).toHaveBeenCalledTimes(1)
    const created = createSpy.mock.calls[0]![0]
    expect(created.triggeredByUserId).toBe('user_Ab3-9')
    // The channel identity still rides alongside — additive, not a swap.
    expect(created.applicationId).toBe('app-1')
    expect(created.referenceDocId).toBe('doc-1')
  })

  it('omits triggeredByUserId for a backfill/legacy enqueue (no user)', async () => {
    await enqueueCandidateProposal({
      workspaceId: 'ws-1',
      applicationId: 'app-1',
      referenceDocId: 'doc-1',
    })

    const created = createSpy.mock.calls[0]![0]
    // Genuine absence, not `triggeredByUserId: undefined` — the row must
    // not carry a null-ish key that the spend accounting could mistake for
    // an attribution.
    expect('triggeredByUserId' in created).toBe(false)
  })
})
