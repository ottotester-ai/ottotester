/**
 * `useManualRunTemplates` hands out only the selected variant's settings.
 *
 * Every Create, Resume and Run button reads its settings from here. If the
 * previous variant's settings were still handed out after a switch, a
 * button pressed before the new ones arrived would start a run with them.
 * So right after a switch every kind reads as absent, and an answer that
 * comes back after the variant changed again is dropped.
 */
import { renderHook, waitFor, act } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'

const listForVariant = vi.hoisted(() => vi.fn())
vi.mock('@/lib/api', () => ({ runTemplatesAPI: { listForVariant } }))

const { useManualRunTemplates } = await import('../useManualRunTemplates')

const resumeFor = (variantId: string) => ({ id: `res-${variantId}`, kind: 'resume', isDefault: true, variantId })

/** An answer per variant that arrives only when the test says so. */
function answersLater() {
  const waiting = new Map<string, (rows: unknown[]) => void>()
  listForVariant.mockImplementation((variantId: string) =>
    new Promise(resolve => { waiting.set(variantId, resolve) }))
  return (variantId: string) => waiting.get(variantId)!([resumeFor(variantId)])
}

beforeEach(() => {
  listForVariant.mockReset().mockImplementation(async (variantId: string) => [resumeFor(variantId)])
})

describe('useManualRunTemplates', () => {
  it("returns the selected variant's settings, per kind", async () => {
    const { result } = renderHook(() => useManualRunTemplates('v-1'))
    await waitFor(() => expect(result.current.byKind.resume?.id).toBe('res-v-1'))
    expect(listForVariant).toHaveBeenCalledWith('v-1', 'manual')
  })

  it("hands out nothing for a new variant until its own settings arrive", async () => {
    const answer = answersLater()
    const { result, rerender } = renderHook(({ v }) => useManualRunTemplates(v), { initialProps: { v: 'v-1' } })
    await act(async () => answer('v-1'))
    expect(result.current.byKind.resume?.id).toBe('res-v-1')

    rerender({ v: 'v-2' })
    // The previous variant's settings are not handed out in the gap.
    expect(result.current.byKind.resume).toBeUndefined()

    await act(async () => answer('v-2'))
    expect(result.current.byKind.resume?.id).toBe('res-v-2')
  })

  it('drops an answer for a variant that is no longer selected', async () => {
    const answer = answersLater()
    const { result, rerender } = renderHook(({ v }) => useManualRunTemplates(v), { initialProps: { v: 'v-1' } })
    rerender({ v: 'v-2' })
    await act(async () => answer('v-2'))
    expect(result.current.byKind.resume?.id).toBe('res-v-2')

    // v-1's answer arrives late; it must not replace v-2's.
    await act(async () => answer('v-1'))
    expect(result.current.byKind.resume?.id).toBe('res-v-2')
  })

  it('hands out nothing with no variant selected', () => {
    const { result } = renderHook(() => useManualRunTemplates(null))
    expect(result.current.byKind).toEqual({})
    expect(listForVariant).not.toHaveBeenCalled()
  })
})
