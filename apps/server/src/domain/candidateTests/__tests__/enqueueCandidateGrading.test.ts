/**
 * What `enqueueCandidateGrading` actually writes onto the row.
 *
 * The hop after the one `gradingEnqueue.test.ts` covers. That file
 * asserts what the application layer hands to this repository; this one
 * asserts what the repository hands to the model. A field can be dropped
 * at either, and both drops are silent: the row saves, the job runs, and
 * the score rows come out missing a link or a cost.
 *
 * Exercises the real enqueue chain (typed helper → the generic outbox
 * repo's `enqueue`) against a mocked Mongoose model, in the same shape as
 * `enqueueTriggeredBy.test.ts` next door.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

/** The generic outbox `enqueue` calls `model.create(doc)` then
 * `doc.toObject()`, so the spy echoes back exactly what it was handed. */
const createSpy = vi.fn(async (doc: Record<string, unknown>) => ({
  toObject: () => doc,
}))

vi.mock('@server/db/models/CandidateGradingOutbox.js', () => ({
  CandidateGradingOutbox: { create: createSpy },
}))

const { enqueueCandidateGrading } = await import('../candidateGradingOutboxRepository.js')

const PAYLOAD = { filename: 'spec.pdf', candidateIds: ['cand-1'] }

beforeEach(() => {
  createSpy.mockClear()
})

describe('enqueueCandidateGrading', () => {
  it('writes the proposal id, scope and payload onto the row', async () => {
    await enqueueCandidateGrading({
      workspaceId: 'ws-1',
      applicationId: 'app-1',
      proposalId: 'proposal-9',
      referenceDocId: 'doc-1',
      triggeredByUserId: 'user_Ab3-9',
      payload: PAYLOAD,
    })

    const doc = createSpy.mock.calls[0]?.[0] as Record<string, unknown>
    expect(doc.transport).toBe('candidate-grading')
    expect(doc.workspaceId).toBe('ws-1')
    expect(doc.applicationId).toBe('app-1')
    // The proposing row's id, which is both this channel's dedup key and
    // the key every score row pairs on.
    expect(doc.proposalId).toBe('proposal-9')
    expect(doc.referenceDocId).toBe('doc-1')
    expect(doc.triggeredByUserId).toBe('user_Ab3-9')
    // Opaque here by design, but it still has to arrive intact.
    expect(doc.payload).toEqual(PAYLOAD)
  })

  it('leaves the optional keys off entirely when absent', async () => {
    // An imported issue has no document, and backfill-triggered work has
    // no user. Writing either as an explicit undefined would put a
    // meaningless key on the row and make `system` attribution ambiguous.
    await enqueueCandidateGrading({
      workspaceId: 'ws-1',
      applicationId: 'app-1',
      proposalId: 'proposal-9',
      payload: PAYLOAD,
    })

    const doc = createSpy.mock.calls[0]?.[0] as Record<string, unknown>
    expect(doc).not.toHaveProperty('referenceDocId')
    expect(doc).not.toHaveProperty('triggeredByUserId')
  })
})
