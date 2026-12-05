/**
 * Cascade tests for `runTemplateRepository`.
 *
 * Two cascade hooks are exercised here:
 *
 *   `cascadeVariantDelete(variantId)`
 *     Soft-orphan ALL RunTemplates bound to a variant:
 *     `wasOrphaned = true`, `variantId = null`. Mirrors the
 *     candidateTests pattern. Never hard-deletes — the UI can surface
 *     "originally from <deleted variant>" via `wasOrphaned`.
 *
 *   `cascadeApplicationDelete(applicationId)`
 *     Hard-delete generation + resume RunTemplates matching an
 *     `applicationId`. Replay templates are NOT deleted by this
 *     cascade (they may already be orphaned from a prior variant
 *     delete; application delete does not cascade onto them).
 *
 * Mock shape mirrors `domain/teams/__tests__/cascade.test.ts` —
 * mocked Mongoose query methods on the base `RunTemplate` model so
 * we can verify filter + update/delete arguments without a Mongo
 * connection. The `RunTemplate.schema.path(...)` tests in the sibling
 * `__tests__/` under `db/models/` exercise real Mongoose schema
 * construction (no mock needed there because `new Model(...)` doesn't
 * touch the DB).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const updateMany = vi.fn<(...a: unknown[]) => unknown>()
const deleteMany = vi.fn<(...a: unknown[]) => unknown>()

vi.mock('@server/db/models/RunTemplate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/db/models/RunTemplate.js')>()
  return {
    ...actual,
    RunTemplate: {
      ...actual.RunTemplate,
      updateMany: (...args: unknown[]) => updateMany(...args),
      deleteMany: (...args: unknown[]) => deleteMany(...args),
    },
  }
})

const { cascadeVariantDelete, cascadeApplicationDelete } =
  await import('@server/domain/runTemplates/runTemplateRepository.js')

beforeEach(() => {
  updateMany.mockReset()
  deleteMany.mockReset()
})

// ── cascadeVariantDelete ────────────────────────────────────────

describe('cascadeVariantDelete', () => {
  it('calls updateMany with the correct soft-orphan filter and mutation', async () => {
    updateMany.mockResolvedValueOnce({ modifiedCount: 3 })
    const count = await cascadeVariantDelete('v-123')

    expect(updateMany).toHaveBeenCalledOnce()
    const [filter, mutation] = updateMany.mock.calls[0] as [
      Record<string, unknown>,
      Record<string, unknown>,
    ]
    expect(filter).toEqual({ variantId: 'v-123' })
    expect((mutation as Record<string, Record<string, unknown>>).$set).toMatchObject({
      variantId: null,
      wasOrphaned: true,
    })
    expect((mutation as Record<string, Record<string, unknown>>).$set.updatedAt).toBeInstanceOf(Date)
    expect(count).toBe(3)
  })

  it('returns 0 when no templates are bound to the variant', async () => {
    updateMany.mockResolvedValueOnce({ modifiedCount: 0 })
    const count = await cascadeVariantDelete('v-empty')
    expect(count).toBe(0)
  })

  it('does NOT call deleteMany (soft-orphan — never hard-delete on variant delete)', async () => {
    updateMany.mockResolvedValueOnce({ modifiedCount: 1 })
    await cascadeVariantDelete('v-1')
    expect(deleteMany).not.toHaveBeenCalled()
  })

  it('stamps wasOrphaned: true and nulls variantId so replay templates survive as orphans', async () => {
    updateMany.mockResolvedValueOnce({ modifiedCount: 2 })
    await cascadeVariantDelete('v-2')
    const [, mutation] = updateMany.mock.calls[0] as [
      Record<string, unknown>,
      Record<string, Record<string, unknown>>,
    ]
    expect(mutation.$set.wasOrphaned).toBe(true)
    expect(mutation.$set.variantId).toBeNull()
  })

  it('is idempotent in filter shape — variant filter targets exactly the given variantId', async () => {
    updateMany.mockResolvedValueOnce({ modifiedCount: 0 })
    await cascadeVariantDelete('v-specific')
    const [filter] = updateMany.mock.calls[0] as [Record<string, unknown>]
    // Only variantId in the filter — not kind, not workspaceId. The
    // cascade is intentionally cross-kind (all three kinds share
    // variantId on the base schema).
    expect(Object.keys(filter)).toEqual(['variantId'])
    expect(filter.variantId).toBe('v-specific')
  })
})

// ── cascadeApplicationDelete ────────────────────────────────────

describe('cascadeApplicationDelete', () => {
  it('calls deleteMany with the correct applicationId + kind filter', async () => {
    deleteMany.mockResolvedValueOnce({ deletedCount: 5 })
    const count = await cascadeApplicationDelete('app-456')

    expect(deleteMany).toHaveBeenCalledOnce()
    const [filter] = deleteMany.mock.calls[0] as [Record<string, unknown>]
    expect(filter.applicationId).toBe('app-456')
    expect((filter.kind as Record<string, unknown>).$in).toContain('generation')
    expect((filter.kind as Record<string, unknown>).$in).toContain('resume')
    expect(count).toBe(5)
  })

  it('returns 0 when no matching templates exist', async () => {
    deleteMany.mockResolvedValueOnce({ deletedCount: 0 })
    const count = await cascadeApplicationDelete('app-empty')
    expect(count).toBe(0)
  })

  it('does NOT cascade replay templates on application delete', async () => {
    // Replay templates are bound via variantId, not applicationId
    // directly. They may already be orphaned from a prior variant
    // delete. Application delete MUST NOT hard-delete replay templates.
    deleteMany.mockResolvedValueOnce({ deletedCount: 2 })
    await cascadeApplicationDelete('app-1')
    const [filter] = deleteMany.mock.calls[0] as [Record<string, unknown>]
    const kinds = (filter.kind as Record<string, unknown[]>).$in
    expect(kinds).not.toContain('replay')
  })

  it('does NOT call updateMany (hard-delete — generation/resume have no orphan-survive semantics)', async () => {
    deleteMany.mockResolvedValueOnce({ deletedCount: 0 })
    await cascadeApplicationDelete('app-2')
    expect(updateMany).not.toHaveBeenCalled()
  })
})
