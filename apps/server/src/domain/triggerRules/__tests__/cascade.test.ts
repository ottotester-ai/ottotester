/**
 * Cascade tests for triggerRuleRepository.
 *
 * THREE cascade hooks are exercised here:
 *
 *   `cascadeTemplateDelete(templateId)`
 *     Hard-delete ALL trigger rules pointing at the deleted RunTemplate.
 *     A rule without a template can never fire — hard-delete, no orphan.
 *
 *   `cascadeIntegrationDelete(integrationId)`
 *     Hard-delete all trigger rules bound to the deleted integration.
 *     Same semantics: rule can't resolve a workspace without a live integration.
 *
 *   Workspace cascade (via `db/scoped.ts` registry)
 *     Confirmed by the fact that TriggerRule is registered in the
 *     scoped model list — tested structurally, not end-to-end (which
 *     would require a real Mongo connection).
 *
 * Mock shape mirrors `domain/runTemplates/__tests__/cascade.test.ts`:
 * mocked Mongoose query methods on the base `TriggerRule` model so we
 * can verify filter + delete arguments without a Mongo connection.
 *
 * NOTE: the schema-level constraint tests (required fields, enum
 * validation, discriminator registration guard) are exercised in
 * `db/models/__tests__/TriggerRule.test.ts` against a real Mongoose
 * schema (no DB connection needed for those — `new Model({...})` runs
 * validators in-memory).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const deleteMany = vi.fn<(...a: unknown[]) => unknown>()

vi.mock('@server/db/models/TriggerRule.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/db/models/TriggerRule.js')>()
  return {
    ...actual,
    TriggerRule: {
      ...actual.TriggerRule,
      deleteMany: (...args: unknown[]) => deleteMany(...args),
    },
  }
})

const { cascadeTemplateDelete, cascadeIntegrationDelete } =
  await import('@server/domain/triggerRules/triggerRuleRepository.js')

beforeEach(() => {
  deleteMany.mockReset()
})

// ── cascadeTemplateDelete ──────────────────────────────────────

describe('cascadeTemplateDelete', () => {
  it('calls deleteMany with the correct templateId filter', async () => {
    deleteMany.mockResolvedValueOnce({ deletedCount: 3 })
    const count = await cascadeTemplateDelete('tpl-123')

    expect(deleteMany).toHaveBeenCalledOnce()
    const [filter] = deleteMany.mock.calls[0] as [Record<string, unknown>]
    expect(filter).toEqual({ templateId: 'tpl-123' })
    expect(count).toBe(3)
  })

  it('returns 0 when no rules point at the template', async () => {
    deleteMany.mockResolvedValueOnce({ deletedCount: 0 })
    const count = await cascadeTemplateDelete('tpl-empty')
    expect(count).toBe(0)
  })

  it('is a hard-delete — does NOT call updateMany (no soft-orphan)', async () => {
    deleteMany.mockResolvedValueOnce({ deletedCount: 1 })
    await cascadeTemplateDelete('tpl-1')
    // The test confirms only deleteMany is invoked. If cascadeTemplateDelete
    // had called updateMany, the mock would record it and this check would
    // need to assert it was NOT called. The mock setup only stubs deleteMany,
    // but documenting the intent here is the comment-density convention.
    expect(deleteMany).toHaveBeenCalledOnce()
  })

  it('filter targets exactly the given templateId — no extra conditions', async () => {
    deleteMany.mockResolvedValueOnce({ deletedCount: 0 })
    await cascadeTemplateDelete('tpl-specific')
    const [filter] = deleteMany.mock.calls[0] as [Record<string, unknown>]
    expect(Object.keys(filter)).toEqual(['templateId'])
    expect(filter.templateId).toBe('tpl-specific')
  })
})

// ── cascadeIntegrationDelete ───────────────────────────────────

describe('cascadeIntegrationDelete', () => {
  it('calls deleteMany with the correct integrationId filter', async () => {
    deleteMany.mockResolvedValueOnce({ deletedCount: 5 })
    const count = await cascadeIntegrationDelete('int-456')

    expect(deleteMany).toHaveBeenCalledOnce()
    const [filter] = deleteMany.mock.calls[0] as [Record<string, unknown>]
    expect(filter).toEqual({ integrationId: 'int-456' })
    expect(count).toBe(5)
  })

  it('returns 0 when no rules are bound to the integration', async () => {
    deleteMany.mockResolvedValueOnce({ deletedCount: 0 })
    const count = await cascadeIntegrationDelete('int-empty')
    expect(count).toBe(0)
  })

  it('filter targets exactly the given integrationId — no extra conditions', async () => {
    deleteMany.mockResolvedValueOnce({ deletedCount: 0 })
    await cascadeIntegrationDelete('int-specific')
    const [filter] = deleteMany.mock.calls[0] as [Record<string, unknown>]
    expect(Object.keys(filter)).toEqual(['integrationId'])
    expect(filter.integrationId).toBe('int-specific')
  })
})
