/**
 * slackChannelRoutingRuleRepository — write-path tests.
 *
 * The model is mocked so the produced queries can be inspected; live
 * Mongo semantics (unique-index 11000, etc.) are covered indirectly by
 * the route tests' duplicate-detection assertion and directly by the
 * sibling `slackChannelRoutingRuleRepository.integration.test.ts`
 * suite that runs against a real Mongo connection.
 *
 * The branches worth pinning are the ones whose contract the route
 * layer relies on:
 *   - `createRow` refuses empty `applicationId` / `variantId` / an
 *     empty or invalid `runTypes` array (the no-defaults seam at the
 *     write boundary, defense-in-depth after the route's validation).
 *   - `bulkCreate` filters out pre-existing pairs and skips them in
 *     the result.
 *   - `bulkCreate` dedupes intra-request duplicates on the pair key
 *     `applicationId::variantId` — `runTypes` is folded into the row,
 *     so two payload entries with the same pair are the same row.
 *   - `findExactRoute` matches on the (workspace, integration, app,
 *     variant) 3-tuple — the caller (dispatcher) checks `runTypes`
 *     post-match.
 *   - `cascadeApplicationDelete` / `cascadeVariantArchive` /
 *     `cascadeIntegrationDelete` produce the right deleteMany filter.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const modelState = vi.hoisted(() => ({
  find: vi.fn(),
  findOne: vi.fn(),
  create: vi.fn(),
  updateOne: vi.fn(),
  deleteOne: vi.fn(),
  deleteMany: vi.fn(),
}))

vi.mock('@server/db/models/SlackChannelRoutingRule.js', () => ({
  SlackChannelRoutingRule: {
    find: modelState.find,
    findOne: modelState.findOne,
    create: modelState.create,
    updateOne: modelState.updateOne,
    deleteOne: modelState.deleteOne,
    deleteMany: modelState.deleteMany,
  },
}))

import * as repo from '../slackChannelRoutingRuleRepository.js'

beforeEach(() => {
  modelState.find.mockReset()
  modelState.findOne.mockReset()
  modelState.create.mockReset()
  modelState.updateOne.mockReset()
  modelState.deleteOne.mockReset()
  modelState.deleteMany.mockReset()
})

describe('createRow', () => {
  it('refuses an empty applicationId — the no-defaults write boundary', async () => {
    await expect(
      repo.createRow({
        workspaceId: 'ws-1',
        integrationId: 'int-1',
        applicationId: '',
        variantId: 'v-1',
        runTypes: ['discovery'],
        events: {},
      }),
    ).rejects.toThrow(/no-defaults/)
    expect(modelState.create).not.toHaveBeenCalled()
  })

  it('refuses an empty variantId — same seam', async () => {
    await expect(
      repo.createRow({
        workspaceId: 'ws-1',
        integrationId: 'int-1',
        applicationId: 'app-1',
        variantId: '',
        runTypes: ['discovery'],
        events: {},
      }),
    ).rejects.toThrow(/no-defaults/)
    expect(modelState.create).not.toHaveBeenCalled()
  })

  it('refuses an empty runTypes array — non-empty invariant at the write boundary', async () => {
    await expect(
      repo.createRow({
        workspaceId: 'ws-1',
        integrationId: 'int-1',
        applicationId: 'app-1',
        variantId: 'v-1',
        runTypes: [],
        events: {},
      }),
    ).rejects.toThrow(/runTypes/)
    expect(modelState.create).not.toHaveBeenCalled()
  })

  it('refuses an invalid runType entry — no "any" sentinel', async () => {
    await expect(
      repo.createRow({
        workspaceId: 'ws-1',
        integrationId: 'int-1',
        applicationId: 'app-1',
        variantId: 'v-1',
        // @ts-expect-error — exercising the runtime guard against a
        // tampered request payload.
        runTypes: ['any'],
        events: {},
      }),
    ).rejects.toThrow(/runTypes/)
    expect(modelState.create).not.toHaveBeenCalled()
  })

  it('persists the row when all required fields are populated (single runType)', async () => {
    modelState.create.mockResolvedValueOnce({ _id: 'rule-1' })
    const out = await repo.createRow({
      workspaceId: 'ws-1',
      integrationId: 'int-1',
      applicationId: 'app-1',
      variantId: 'v-1',
      runTypes: ['discovery'],
      events: { 'run.failed': true },
    })
    expect((out as { _id: string })._id).toBe('rule-1')
    expect(modelState.create).toHaveBeenCalledWith({
      workspaceId: 'ws-1',
      integrationId: 'int-1',
      applicationId: 'app-1',
      variantId: 'v-1',
      runTypes: ['discovery'],
      events: { 'run.failed': true },
    })
  })

  it('persists the row with both runTypes when both are picked', async () => {
    modelState.create.mockResolvedValueOnce({ _id: 'rule-1' })
    await repo.createRow({
      workspaceId: 'ws-1',
      integrationId: 'int-1',
      applicationId: 'app-1',
      variantId: 'v-1',
      runTypes: ['discovery', 'replay'],
      events: {},
    })
    expect(modelState.create).toHaveBeenCalledWith(
      expect.objectContaining({ runTypes: ['discovery', 'replay'] }),
    )
  })

  it('dedupes runTypes that a stale caller passes twice (defensive against UI race)', async () => {
    modelState.create.mockResolvedValueOnce({ _id: 'rule-1' })
    await repo.createRow({
      workspaceId: 'ws-1',
      integrationId: 'int-1',
      applicationId: 'app-1',
      variantId: 'v-1',
      runTypes: ['discovery', 'discovery'],
      events: {},
    })
    expect(modelState.create).toHaveBeenCalledWith(
      expect.objectContaining({ runTypes: ['discovery'] }),
    )
  })
})

describe('findExactRoute', () => {
  it('matches on the (workspace, integration, app, variant) 3-tuple — runTypes is post-match logic', async () => {
    modelState.findOne.mockResolvedValueOnce({ _id: 'rule-1' })
    const out = await repo.findExactRoute(
      'ws-1',
      'int-1',
      'app-1',
      'v-1',
    )
    expect((out as { _id: string })._id).toBe('rule-1')
    expect(modelState.findOne).toHaveBeenCalledWith({
      workspaceId: 'ws-1',
      integrationId: 'int-1',
      applicationId: 'app-1',
      variantId: 'v-1',
    })
  })

  it('returns null when no row matches the pair', async () => {
    modelState.findOne.mockResolvedValueOnce(null)
    const out = await repo.findExactRoute('ws-1', 'int-1', 'app-1', 'v-1')
    expect(out).toBeNull()
  })
})

describe('bulkCreate', () => {
  it('skips pairs that already exist on the channel and creates the rest', async () => {
    modelState.find.mockReturnValueOnce({
      lean: () =>
        Promise.resolve([
          {
            applicationId: 'app-1',
            variantId: 'v-1',
          },
        ]),
    })
    modelState.create.mockImplementation((doc) =>
      Promise.resolve({ ...(doc as Record<string, unknown>), _id: 'auto' }),
    )
    const result = await repo.bulkCreate({
      workspaceId: 'ws-1',
      integrationId: 'int-1',
      pairs: [
        {
          applicationId: 'app-1',
          variantId: 'v-1',
          runTypes: ['discovery'],
        },
        {
          applicationId: 'app-1',
          variantId: 'v-2',
          runTypes: ['discovery', 'replay'],
        },
      ],
      defaultEvents: { 'run.failed': true },
    })
    expect(result.created).toHaveLength(1)
    expect(result.skipped).toEqual([
      { applicationId: 'app-1', variantId: 'v-1' },
    ])
    expect(modelState.create).toHaveBeenCalledTimes(1)
    expect(modelState.create.mock.calls[0]?.[0]).toMatchObject({
      applicationId: 'app-1',
      variantId: 'v-2',
      runTypes: ['discovery', 'replay'],
      events: { 'run.failed': true },
    })
  })

  it('refuses a pair with an empty applicationId — defense-in-depth seam', async () => {
    await expect(
      repo.bulkCreate({
        workspaceId: 'ws-1',
        integrationId: 'int-1',
        pairs: [
          {
            applicationId: '',
            variantId: 'v-1',
            runTypes: ['discovery'],
          },
        ],
        defaultEvents: {},
      }),
    ).rejects.toThrow(/no "any" sentinel/)
    expect(modelState.find).not.toHaveBeenCalled()
    expect(modelState.create).not.toHaveBeenCalled()
  })

  it('refuses a pair with an empty runTypes array', async () => {
    await expect(
      repo.bulkCreate({
        workspaceId: 'ws-1',
        integrationId: 'int-1',
        pairs: [
          {
            applicationId: 'app-1',
            variantId: 'v-1',
            runTypes: [],
          },
        ],
        defaultEvents: {},
      }),
    ).rejects.toThrow(/runTypes/)
    expect(modelState.find).not.toHaveBeenCalled()
    expect(modelState.create).not.toHaveBeenCalled()
  })

  it('returns empty results without issuing queries on an empty pairs array', async () => {
    const result = await repo.bulkCreate({
      workspaceId: 'ws-1',
      integrationId: 'int-1',
      pairs: [],
      defaultEvents: {},
    })
    expect(result.created).toHaveLength(0)
    expect(result.skipped).toHaveLength(0)
    expect(modelState.find).not.toHaveBeenCalled()
    expect(modelState.create).not.toHaveBeenCalled()
  })

  it('dedupes intra-request duplicate pairs — same (app, variant) appearing twice is skipped, not a 500', async () => {
    // No pre-existing pairs on the channel — the duplicate is purely
    // within the request payload. The unique index would otherwise
    // 11000 the second create — surfacing a user-error as a 500.
    modelState.find.mockReturnValueOnce({
      lean: () => Promise.resolve([]),
    })
    modelState.create.mockImplementation((doc) =>
      Promise.resolve({ ...(doc as Record<string, unknown>), _id: 'auto' }),
    )
    const result = await repo.bulkCreate({
      workspaceId: 'ws-1',
      integrationId: 'int-1',
      pairs: [
        { applicationId: 'app-1', variantId: 'v-1', runTypes: ['discovery'] },
        { applicationId: 'app-1', variantId: 'v-1', runTypes: ['replay'] },
        { applicationId: 'app-1', variantId: 'v-2', runTypes: ['discovery'] },
      ],
      defaultEvents: { 'run.failed': true },
    })
    expect(result.created).toHaveLength(2)
    expect(result.skipped).toEqual([
      { applicationId: 'app-1', variantId: 'v-1' },
    ])
    expect(modelState.create).toHaveBeenCalledTimes(2)
  })
})

describe('updateEvents', () => {
  it('writes a $set update keyed on (_id, integrationId, workspaceId)', async () => {
    modelState.updateOne.mockResolvedValueOnce({ matchedCount: 1 })
    const ok = await repo.updateEvents('ws-1', 'int-1', 'rule-1', {
      'run.failed': true,
      'run.completed': false,
    })
    expect(ok).toBe(true)
    const [filter, update] = modelState.updateOne.mock.calls[0] ?? []
    expect(filter).toEqual({
      _id: 'rule-1',
      integrationId: 'int-1',
      workspaceId: 'ws-1',
    })
    expect(update).toEqual({
      $set: { events: { 'run.failed': true, 'run.completed': false } },
    })
  })

  it('returns false when no row matched', async () => {
    modelState.updateOne.mockResolvedValueOnce({ matchedCount: 0 })
    const ok = await repo.updateEvents('ws-1', 'int-1', 'missing', {})
    expect(ok).toBe(false)
  })
})

describe('updateRunTypes', () => {
  it('writes a $set update with runValidators true and dedupes', async () => {
    modelState.updateOne.mockResolvedValueOnce({ matchedCount: 1 })
    const ok = await repo.updateRunTypes('ws-1', 'int-1', 'rule-1', [
      'discovery',
      'discovery',
      'replay',
    ])
    expect(ok).toBe(true)
    const [filter, update, opts] = modelState.updateOne.mock.calls[0] ?? []
    expect(filter).toEqual({
      _id: 'rule-1',
      integrationId: 'int-1',
      workspaceId: 'ws-1',
    })
    expect(update).toEqual({ $set: { runTypes: ['discovery', 'replay'] } })
    expect(opts).toEqual({ runValidators: true })
  })

  it('refuses an empty array — non-empty invariant at the write boundary', async () => {
    await expect(
      repo.updateRunTypes('ws-1', 'int-1', 'rule-1', []),
    ).rejects.toThrow(/runTypes/)
    expect(modelState.updateOne).not.toHaveBeenCalled()
  })
})

describe('cascade helpers', () => {
  it('cascadeApplicationDelete fires deleteMany keyed on applicationId', async () => {
    modelState.deleteMany.mockResolvedValueOnce({ deletedCount: 3 })
    const r = await repo.cascadeApplicationDelete('app-1')
    expect(modelState.deleteMany).toHaveBeenCalledWith({ applicationId: 'app-1' })
    expect(r.deleted).toBe(3)
  })

  it('cascadeVariantArchive fires deleteMany keyed on variantId', async () => {
    modelState.deleteMany.mockResolvedValueOnce({ deletedCount: 2 })
    const r = await repo.cascadeVariantArchive('v-1')
    expect(modelState.deleteMany).toHaveBeenCalledWith({ variantId: 'v-1' })
    expect(r.deleted).toBe(2)
  })

  it('cascadeIntegrationDelete fires deleteMany keyed on integrationId', async () => {
    modelState.deleteMany.mockResolvedValueOnce({ deletedCount: 4 })
    const r = await repo.cascadeIntegrationDelete('int-1')
    expect(modelState.deleteMany).toHaveBeenCalledWith({ integrationId: 'int-1' })
    expect(r.deleted).toBe(4)
  })

  it('cascadeVariantsHardDelete no-ops on empty input without round-tripping', async () => {
    const r = await repo.cascadeVariantsHardDelete([])
    expect(r.deleted).toBe(0)
    expect(modelState.deleteMany).not.toHaveBeenCalled()
  })

  it('cascadeVariantsHardDelete uses $in for the variantId set', async () => {
    modelState.deleteMany.mockResolvedValueOnce({ deletedCount: 5 })
    const r = await repo.cascadeVariantsHardDelete(['v-1', 'v-2'])
    expect(modelState.deleteMany).toHaveBeenCalledWith({
      variantId: { $in: ['v-1', 'v-2'] },
    })
    expect(r.deleted).toBe(5)
  })
})
