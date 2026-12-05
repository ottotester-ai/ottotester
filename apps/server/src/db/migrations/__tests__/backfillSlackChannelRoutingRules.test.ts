/**
 * Boot migration: backfill Slack channel routing rule rows AND
 * collapse legacy split rows into the new `runTypes`-array shape.
 *
 * Mocks the Mongo driver + Mongoose models so the migration can be
 * exercised end-to-end without a live DB. The branches worth pinning:
 *
 *   - Idempotency: re-runs are no-ops once a channel has at least one
 *     routing rule row.
 *   - Empty `eventSubscriptions` produces rows with an empty events
 *     Map (the channel exists but is silent until the customer
 *     toggles).
 *   - Workspaces with zero (app, variant) pairs produce zero rows.
 *   - Lossless: a channel with the legacy map propagates to ONE row
 *     per (app, variant), carrying `runTypes: ['discovery', 'replay']`
 *     and the events Map verbatim.
 *   - Collapse: a Slice-4 split pair (one row with
 *     `runType: 'discovery'`, one with `runType: 'replay'`) becomes
 *     ONE row with `runTypes: ['discovery', 'replay']` and an
 *     OR-unioned events Map. The original rows are deleted.
 *   - Collapse uses lexicographically-lowest `_id` as the winner so
 *     re-runs are deterministic.
 *   - A legacy row with NO runType field becomes `runTypes:
 *     ['discovery', 'replay']` (the conservative default that
 *     preserves the Slice-2 dispatcher's "events route regardless of
 *     run type" behavior).
 *   - Orphan-index drop: the migration calls
 *     `slackchannelroutingrules.dropIndex('integrationId_1_…_runType_1')`
 *     and treats an `IndexNotFound`-style error as a no-op.
 *   - The collapse pass is a no-op once the collection is in the
 *     steady-state shape (no rows match the legacy-shape query).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const integrationState = vi.hoisted(() => ({
  find: vi.fn(),
}))

const ruleState = vi.hoisted(() => ({
  countDocuments: vi.fn(),
  insertMany: vi.fn(),
}))

const variantsCollectionState = vi.hoisted(() => ({
  find: vi.fn(),
}))

const routingRulesCollectionState = vi.hoisted(() => ({
  find: vi.fn(),
  deleteOne: vi.fn(),
  updateOne: vi.fn(),
  dropIndex: vi.fn(),
}))

const dbState = vi.hoisted(() => ({
  collection: vi.fn(),
}))

vi.mock('mongoose', () => ({
  default: {
    connection: {
      get db() {
        return dbState
      },
    },
  },
}))

vi.mock('@server/db/models/SlackIntegration.js', () => ({
  SlackIntegration: {
    find: integrationState.find,
  },
}))

vi.mock('@server/db/models/SlackChannelRoutingRule.js', () => ({
  SlackChannelRoutingRule: {
    countDocuments: ruleState.countDocuments,
    insertMany: ruleState.insertMany,
  },
}))

import { backfillSlackChannelRoutingRules } from '../backfillSlackChannelRoutingRules.js'

beforeEach(() => {
  integrationState.find.mockReset()
  ruleState.countDocuments.mockReset()
  ruleState.insertMany.mockReset()
  variantsCollectionState.find.mockReset()
  routingRulesCollectionState.find.mockReset()
  routingRulesCollectionState.deleteOne.mockReset()
  routingRulesCollectionState.updateOne.mockReset()
  routingRulesCollectionState.dropIndex.mockReset()
  dbState.collection.mockReset()
  dbState.collection.mockImplementation((name: string) => {
    if (name === 'variants') {
      return {
        find: variantsCollectionState.find,
      }
    }
    if (name === 'slackchannelroutingrules') {
      return {
        find: routingRulesCollectionState.find,
        deleteOne: routingRulesCollectionState.deleteOne,
        updateOne: routingRulesCollectionState.updateOne,
        dropIndex: routingRulesCollectionState.dropIndex,
      }
    }
    return { find: vi.fn() }
  })
  // Default: no legacy rows (the collapse pass is a no-op). Individual
  // tests override.
  routingRulesCollectionState.find.mockReturnValue({
    toArray: () => Promise.resolve([]),
  })
  routingRulesCollectionState.deleteOne.mockResolvedValue({ deletedCount: 1 })
  routingRulesCollectionState.updateOne.mockResolvedValue({
    matchedCount: 1,
    modifiedCount: 1,
  })
  // Default: orphan index drop succeeds (the index exists on the
  // dev DB). Individual tests override with a not-found error.
  routingRulesCollectionState.dropIndex.mockResolvedValue({ ok: 1 })
})

describe('backfillSlackChannelRoutingRules', () => {
  it('no-ops on a fresh install — zero channels, zero rows', async () => {
    integrationState.find.mockReturnValueOnce({
      lean: () => Promise.resolve([]),
    })
    const r = await backfillSlackChannelRoutingRules()
    expect(r.channelsChecked).toBe(0)
    expect(r.rowsCreated).toBe(0)
    expect(r.channelsBackfilled).toBe(0)
    expect(r.legacyGroupsMerged).toBe(0)
    expect(r.legacyRowsDeleted).toBe(0)
    expect(ruleState.insertMany).not.toHaveBeenCalled()
  })

  it('drops the orphan 4-tuple unique index by name on every boot', async () => {
    integrationState.find.mockReturnValueOnce({
      lean: () => Promise.resolve([]),
    })
    const r = await backfillSlackChannelRoutingRules()
    expect(routingRulesCollectionState.dropIndex).toHaveBeenCalledWith(
      'integrationId_1_applicationId_1_variantId_1_runType_1',
    )
    expect(r.orphanIndexDropped).toBe(true)
  })

  it('treats an IndexNotFound error from dropIndex as a no-op (idempotent re-run after the drop)', async () => {
    // Drive any of the not-found signals the driver might surface —
    // the migration's defensive matcher covers `code: 27`,
    // `codeName: 'IndexNotFound'`, AND the message-string fallback.
    routingRulesCollectionState.dropIndex.mockRejectedValueOnce(
      Object.assign(new Error('index not found with name [foo]'), {
        code: 27,
        codeName: 'IndexNotFound',
      }),
    )
    integrationState.find.mockReturnValueOnce({
      lean: () => Promise.resolve([]),
    })
    const r = await backfillSlackChannelRoutingRules()
    expect(r.orphanIndexDropped).toBe(false)
    // The migration still completed: no throw.
  })

  it('skips channels that already have at least one routing rule row (idempotency)', async () => {
    integrationState.find.mockReturnValueOnce({
      lean: () =>
        Promise.resolve([
          {
            _id: 'int-1',
            workspaceId: 'ws-1',
            eventSubscriptions: { 'run.failed': true },
          },
        ]),
    })
    ruleState.countDocuments.mockResolvedValueOnce(3) // already populated
    const r = await backfillSlackChannelRoutingRules()
    expect(r.channelsBackfilled).toBe(0)
    expect(r.channelsSkipped).toBe(1)
    expect(r.rowsCreated).toBe(0)
    expect(ruleState.insertMany).not.toHaveBeenCalled()
  })

  it('produces zero rows for a channel in a workspace with no (app, variant) pairs', async () => {
    integrationState.find.mockReturnValueOnce({
      lean: () =>
        Promise.resolve([
          {
            _id: 'int-1',
            workspaceId: 'ws-1',
            eventSubscriptions: { 'run.failed': true },
          },
        ]),
    })
    ruleState.countDocuments.mockResolvedValueOnce(0)
    variantsCollectionState.find.mockReturnValueOnce({
      toArray: () => Promise.resolve([]),
    })
    const r = await backfillSlackChannelRoutingRules()
    expect(r.channelsBackfilled).toBe(0)
    expect(r.rowsCreated).toBe(0)
    expect(ruleState.insertMany).not.toHaveBeenCalled()
  })

  it('creates ONE row per (app, variant) carrying runTypes [discovery, replay] and the channel events Map', async () => {
    integrationState.find.mockReturnValueOnce({
      lean: () =>
        Promise.resolve([
          {
            _id: 'int-1',
            workspaceId: 'ws-1',
            eventSubscriptions: { 'run.failed': true, 'run.completed': false },
          },
        ]),
    })
    ruleState.countDocuments.mockResolvedValueOnce(0)
    variantsCollectionState.find.mockReturnValueOnce({
      toArray: () =>
        Promise.resolve([
          { _id: 'v-1', applicationId: 'a-1' },
          { _id: 'v-2', applicationId: 'a-1' },
          { _id: 'v-3', applicationId: 'a-2' },
        ]),
    })
    ruleState.insertMany.mockResolvedValueOnce([{}, {}, {}])
    const r = await backfillSlackChannelRoutingRules()
    expect(r.channelsBackfilled).toBe(1)
    expect(r.rowsCreated).toBe(3)
    const docs = ruleState.insertMany.mock.calls[0]?.[0] as Array<{
      applicationId: string
      variantId: string
      runTypes: Array<'discovery' | 'replay'>
      events: Record<string, boolean>
    }>
    expect(docs).toHaveLength(3)
    for (const d of docs) {
      expect(d.events).toEqual({ 'run.failed': true, 'run.completed': false })
      expect(new Set(d.runTypes)).toEqual(new Set(['discovery', 'replay']))
    }
    const pairKeys = new Set(
      docs.map((d) => `${d.applicationId}::${d.variantId}`),
    )
    expect(pairKeys).toEqual(new Set(['a-1::v-1', 'a-1::v-2', 'a-2::v-3']))
  })

  it('handles channels with an empty events Map (channel exists but is silent)', async () => {
    integrationState.find.mockReturnValueOnce({
      lean: () =>
        Promise.resolve([
          {
            _id: 'int-1',
            workspaceId: 'ws-1',
            eventSubscriptions: {},
          },
        ]),
    })
    ruleState.countDocuments.mockResolvedValueOnce(0)
    variantsCollectionState.find.mockReturnValueOnce({
      toArray: () =>
        Promise.resolve([{ _id: 'v-1', applicationId: 'a-1' }]),
    })
    ruleState.insertMany.mockResolvedValueOnce([{}])
    const r = await backfillSlackChannelRoutingRules()
    expect(r.rowsCreated).toBe(1)
    const docs = ruleState.insertMany.mock.calls[0]?.[0] as Array<{
      events: Record<string, boolean>
      runTypes: Array<'discovery' | 'replay'>
    }>
    expect(docs[0]?.events).toEqual({})
    expect(new Set(docs[0]?.runTypes ?? [])).toEqual(
      new Set(['discovery', 'replay']),
    )
  })

  it('collapses a Slice-4 split pair into ONE row with runTypes union + events OR-union; the legacy duplicates are deleted', async () => {
    // No Slack integrations to backfill (so the Slice 2.5 pass is a
    // no-op); the collapse pass is the focus.
    integrationState.find.mockReturnValueOnce({
      lean: () => Promise.resolve([]),
    })
    // Two legacy rows for the same (channel, app, variant): one
    // discovery (`'a-rule'`), one replay (`'b-rule'`). The legacy
    // shape has `runType` scalar present.
    routingRulesCollectionState.find.mockReturnValue({
      toArray: () =>
        Promise.resolve([
          {
            _id: 'a-rule',
            workspaceId: 'ws-1',
            integrationId: 'int-1',
            applicationId: 'app-1',
            variantId: 'var-1',
            runType: 'discovery',
            events: { 'run.failed': true, 'run.completed': false },
          },
          {
            _id: 'b-rule',
            workspaceId: 'ws-1',
            integrationId: 'int-1',
            applicationId: 'app-1',
            variantId: 'var-1',
            runType: 'replay',
            events: { 'run.regressed': true, 'run.completed': false },
          },
        ]),
    })

    const r = await backfillSlackChannelRoutingRules()

    expect(r.legacyGroupsMerged).toBe(1)
    expect(r.legacyRowsDeleted).toBe(1)
    // The winner is the lexicographically-lowest `_id` — 'a-rule'.
    expect(routingRulesCollectionState.updateOne).toHaveBeenCalledTimes(1)
    const [winnerFilter, winnerUpdate] =
      routingRulesCollectionState.updateOne.mock.calls[0] ?? []
    expect(winnerFilter).toEqual({ _id: 'a-rule' })
    expect(winnerUpdate.$set.runTypes).toBeDefined()
    expect(new Set(winnerUpdate.$set.runTypes)).toEqual(
      new Set(['discovery', 'replay']),
    )
    // events OR-union: 'run.failed' was true on a-rule, 'run.regressed'
    // was true on b-rule, 'run.completed' was false on both ⇒ result
    // has both ON keys and the OFF preserved.
    expect(winnerUpdate.$set.events).toEqual({
      'run.failed': true,
      'run.completed': false,
      'run.regressed': true,
    })
    // The legacy scalar is unset on the winner.
    expect(winnerUpdate.$unset).toEqual({ runType: '' })
    // The loser is deleted.
    expect(routingRulesCollectionState.deleteOne).toHaveBeenCalledWith({
      _id: 'b-rule',
    })
  })

  it('the events OR-union treats one row’s ON as definitive — a false on the other row does not override', async () => {
    // Edge case: one row has 'run.failed': true, the other has the
    // same key as false. The merged row must have it true (OR-union).
    integrationState.find.mockReturnValueOnce({
      lean: () => Promise.resolve([]),
    })
    routingRulesCollectionState.find.mockReturnValue({
      toArray: () =>
        Promise.resolve([
          {
            _id: 'a',
            workspaceId: 'ws-1',
            integrationId: 'int-1',
            applicationId: 'app-1',
            variantId: 'var-1',
            runType: 'discovery',
            events: { 'run.failed': true },
          },
          {
            _id: 'b',
            workspaceId: 'ws-1',
            integrationId: 'int-1',
            applicationId: 'app-1',
            variantId: 'var-1',
            runType: 'replay',
            events: { 'run.failed': false },
          },
        ]),
    })

    await backfillSlackChannelRoutingRules()

    const [, winnerUpdate] =
      routingRulesCollectionState.updateOne.mock.calls[0] ?? []
    expect(winnerUpdate.$set.events).toEqual({ 'run.failed': true })
  })

  it('a legacy row with NO runType field becomes runTypes [discovery, replay] (the conservative default)', async () => {
    integrationState.find.mockReturnValueOnce({
      lean: () => Promise.resolve([]),
    })
    routingRulesCollectionState.find.mockReturnValue({
      toArray: () =>
        Promise.resolve([
          {
            _id: 'legacy-1',
            workspaceId: 'ws-1',
            integrationId: 'int-1',
            applicationId: 'app-1',
            variantId: 'var-1',
            events: { 'run.failed': true },
            // runType deliberately absent — the older shape.
          },
        ]),
    })

    const r = await backfillSlackChannelRoutingRules()

    expect(r.legacyGroupsMerged).toBe(1)
    expect(r.legacyRowsDeleted).toBe(0)
    const [, winnerUpdate] =
      routingRulesCollectionState.updateOne.mock.calls[0] ?? []
    expect(new Set(winnerUpdate.$set.runTypes)).toEqual(
      new Set(['discovery', 'replay']),
    )
  })

  it('collapse pass is a no-op once the collection is in the steady-state shape (no legacy rows to find)', async () => {
    // The find query returns no rows — already-collapsed collections
    // do not match `runType: { $exists: true }` OR `runTypes: { $exists: false }`.
    integrationState.find.mockReturnValueOnce({
      lean: () => Promise.resolve([]),
    })
    routingRulesCollectionState.find.mockReturnValue({
      toArray: () => Promise.resolve([]),
    })

    const r = await backfillSlackChannelRoutingRules()

    expect(r.legacyGroupsMerged).toBe(0)
    expect(r.legacyRowsDeleted).toBe(0)
    expect(routingRulesCollectionState.updateOne).not.toHaveBeenCalled()
    expect(routingRulesCollectionState.deleteOne).not.toHaveBeenCalled()
    expect(ruleState.insertMany).not.toHaveBeenCalled()
  })

  it('events normalization survives a Map shape (legacy hydrated doc round-trips as a plain object)', async () => {
    integrationState.find.mockReturnValueOnce({
      lean: () => Promise.resolve([]),
    })
    routingRulesCollectionState.find.mockReturnValue({
      toArray: () =>
        Promise.resolve([
          {
            _id: 'legacy-map',
            workspaceId: 'ws-1',
            integrationId: 'int-1',
            applicationId: 'app-1',
            variantId: 'var-1',
            runType: 'discovery',
            events: new Map([['run.failed', true]]),
          },
        ]),
    })

    await backfillSlackChannelRoutingRules()

    const [, winnerUpdate] =
      routingRulesCollectionState.updateOne.mock.calls[0] ?? []
    expect(winnerUpdate.$set.events).toEqual({ 'run.failed': true })
  })
})
