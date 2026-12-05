/**
 * Repository-level coverage for the structured-field update
 * paths. The route-level tests
 * (`routes/__tests__/hints.5c2.test.ts`) mock this layer out;
 * these tests verify the actual update construction.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@server/db/models/Hint.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/db/models/Hint.js')>()
  return {
    ...actual,
    Hint: { updateOne: vi.fn() },
  }
})

import { updateHintStructuredFields } from '@server/domain/hints/hintRepository.js'
import { Hint } from '@server/db/models/Hint.js'

beforeEach(() => {
  vi.mocked(Hint.updateOne).mockReset()
})

describe('updateHintStructuredFields', () => {
  it('emits $set for plain string values', async () => {
    vi.mocked(Hint.updateOne).mockResolvedValueOnce({} as any)
    await updateHintStructuredFields('h-1', {
      entity: 'order',
      state: 'paid',
      hintKind: 'state-precondition',
      proposalStatus: 'active',
    })
    const call = vi.mocked(Hint.updateOne).mock.calls[0]
    expect(call?.[0]).toEqual({ _id: 'h-1' })
    expect(call?.[1]).toEqual({
      $set: {
        entity: 'order',
        state: 'paid',
        hintKind: 'state-precondition',
        proposalStatus: 'active',
      },
    })
  })

  it('emits $unset when explicit nulls are passed (operator clear)', async () => {
    vi.mocked(Hint.updateOne).mockResolvedValueOnce({} as any)
    await updateHintStructuredFields('h-1', {
      entity: null,
      state: null,
      fingerprint: null,
    })
    const call = vi.mocked(Hint.updateOne).mock.calls[0]
    expect(call?.[1]).toEqual({
      $unset: { entity: '', state: '', fingerprint: '' },
    })
  })

  it('mixes $set and $unset when the input has both', async () => {
    vi.mocked(Hint.updateOne).mockResolvedValueOnce({} as any)
    await updateHintStructuredFields('h-1', {
      entity: 'order',
      state: 'paid',
      fingerprint: null, // clear
    })
    const call = vi.mocked(Hint.updateOne).mock.calls[0]
    expect(call?.[1]).toMatchObject({
      $set: { entity: 'order', state: 'paid' },
      $unset: { fingerprint: '' },
    })
  })

  it('skips undefined fields entirely (no $set, no $unset for them)', async () => {
    vi.mocked(Hint.updateOne).mockResolvedValueOnce({} as any)
    await updateHintStructuredFields('h-1', {
      entity: 'order',
      // state omitted
      // hintKind omitted
    })
    const call = vi.mocked(Hint.updateOne).mock.calls[0]
    expect(call?.[1]).toEqual({ $set: { entity: 'order' } })
  })

  it('is a no-op (no Mongo call) when all fields are undefined', async () => {
    await updateHintStructuredFields('h-1', {})
    expect(Hint.updateOne).not.toHaveBeenCalled()
  })

  it('does NOT modify confirmation/effectiveness counts', async () => {
    vi.mocked(Hint.updateOne).mockResolvedValueOnce({} as any)
    await updateHintStructuredFields('h-1', {
      hintKind: 'fresh-data-needed',
      proposalStatus: 'dismissed',
    })
    const call = vi.mocked(Hint.updateOne).mock.calls[0]
    const update = call?.[1] as Record<string, unknown>
    const setBlock = update.$set as Record<string, unknown>
    // Confirmation/effectiveness counts must NOT appear — that
    // would conflate operator-tag edits with the supersedeHint
    // reset semantics.
    expect(setBlock.confirmationCount).toBeUndefined()
    expect(setBlock.effectiveCount).toBeUndefined()
    expect(setBlock.lastConfirmedAt).toBeUndefined()
    expect(setBlock.lastConfirmedByRunId).toBeUndefined()
  })
})
