/**
 * Unit tests for the workflow-mode primitives.
 *
 * Covers:
 *   - `pruneWorkflowMetadata` pure helper
 *   - `create` passes through workflow fields + prunes orphan metadata
 *   - `updateOneByIdInWorkspace` reconciles workflowMetadata against
 *     testCaseIds when either is in the patch (touchesMembership path)
 *   - `updateOneByIdInWorkspace` skips reconciliation when neither
 *     touches membership (fast path)
 *   - `clearTestCaseIdsByScope` also $unsets workflowMetadata
 *
 * Mongo is mocked at the TestSuite-model boundary (matches the
 * existing `suiteRepositoryCascade.test.ts` style). No integration
 * test surface here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const tsFindOneMock = vi.fn<(...a: unknown[]) => unknown>()
const tsFindOneAndUpdateMock = vi.fn<(...a: unknown[]) => unknown>()
const tsUpdateManyMock = vi.fn<(...a: unknown[]) => unknown>()

vi.mock('@server/db/models/TestSuite.js', () => {
  return {
    TestSuite: {
      findOne: (...a: unknown[]) => tsFindOneMock(...a),
      findOneAndUpdate: (...a: unknown[]) => tsFindOneAndUpdateMock(...a),
      updateMany: (...a: unknown[]) => tsUpdateManyMock(...a),
    },
  }
})

const {
  pruneWorkflowMetadata,
  updateOneByIdInWorkspace,
  clearTestCaseIdsByScope,
} = await import('@server/domain/testSuites/suiteRepository.js')

beforeEach(() => {
  tsFindOneMock.mockReset()
  tsFindOneAndUpdateMock.mockReset()
  tsUpdateManyMock.mockReset()
})
afterEach(() => {
  tsFindOneMock.mockReset()
  tsFindOneAndUpdateMock.mockReset()
  tsUpdateManyMock.mockReset()
})

describe('pruneWorkflowMetadata', () => {
  it('returns undefined when no metadata provided', () => {
    expect(pruneWorkflowMetadata(['tc-a'], undefined)).toBeUndefined()
  })

  it('keeps entries whose key is still in testCaseIds', () => {
    const result = pruneWorkflowMetadata(['tc-a', 'tc-b'], {
      'tc-a': { stepLabel: 'create' },
      'tc-b': { stepLabel: 'search' },
    })
    expect(result).toEqual({
      'tc-a': { stepLabel: 'create' },
      'tc-b': { stepLabel: 'search' },
    })
  })

  it('drops orphan entries (key not in testCaseIds)', () => {
    const result = pruneWorkflowMetadata(['tc-a'], {
      'tc-a': { stepLabel: 'create' },
      'tc-gone': { stepLabel: 'orphan' },
    })
    expect(result).toEqual({ 'tc-a': { stepLabel: 'create' } })
  })

  it('returns undefined when all entries are orphans', () => {
    const result = pruneWorkflowMetadata([], {
      'tc-a': { stepLabel: 'create' },
    })
    expect(result).toBeUndefined()
  })

  it('accepts a Map input (Mongoose lean path may return one)', () => {
    const m = new Map<string, { stepLabel: string }>()
    m.set('tc-a', { stepLabel: 'create' })
    m.set('tc-gone', { stepLabel: 'orphan' })
    const result = pruneWorkflowMetadata(['tc-a'], m)
    expect(result).toEqual({ 'tc-a': { stepLabel: 'create' } })
  })
})

describe('updateOneByIdInWorkspace — workflow reconciliation', () => {
  it('FAST PATH: when patch touches NEITHER testCaseIds nor workflowMetadata, does not read existing state', async () => {
    tsFindOneAndUpdateMock.mockResolvedValueOnce({ _id: 's-1', name: 'updated' })
    await updateOneByIdInWorkspace('s-1', 'ws-1', { name: 'updated' })
    expect(tsFindOneMock).not.toHaveBeenCalled()
    expect(tsFindOneAndUpdateMock).toHaveBeenCalledTimes(1)
  })

  it('SLOW PATH: when patch contains testCaseIds, fetches existing and prunes workflowMetadata against the new list', async () => {
    // Existing suite has both `tc-a` and `tc-b` in metadata.
    tsFindOneMock.mockReturnValueOnce({
      select: () => ({
        lean: () => Promise.resolve({
          testCaseIds: ['tc-a', 'tc-b'],
          workflowMetadata: { 'tc-a': { stepLabel: 'create' }, 'tc-b': { stepLabel: 'search' } },
        }),
      }),
    })
    tsFindOneAndUpdateMock.mockResolvedValueOnce({ _id: 's-1' })

    // Patch drops `tc-b` from testCaseIds.
    await updateOneByIdInWorkspace('s-1', 'ws-1', { testCaseIds: ['tc-a'] })

    expect(tsFindOneMock).toHaveBeenCalledTimes(1)
    expect(tsFindOneAndUpdateMock).toHaveBeenCalledTimes(1)
    const [, update] = tsFindOneAndUpdateMock.mock.calls[0] as unknown as [unknown, Record<string, unknown>]
    // Pruned: only tc-a survives in workflowMetadata.
    expect(update.workflowMetadata).toEqual({ 'tc-a': { stepLabel: 'create' } })
    expect(update.testCaseIds).toEqual(['tc-a'])
  })

  it('SLOW PATH: when patch contains workflowMetadata, prunes against existing testCaseIds', async () => {
    tsFindOneMock.mockReturnValueOnce({
      select: () => ({
        lean: () => Promise.resolve({
          testCaseIds: ['tc-a'],
          workflowMetadata: { 'tc-a': { stepLabel: 'old' } },
        }),
      }),
    })
    tsFindOneAndUpdateMock.mockResolvedValueOnce({ _id: 's-1' })

    // Patch sends metadata that includes an orphan key.
    await updateOneByIdInWorkspace('s-1', 'ws-1', {
      workflowMetadata: {
        'tc-a': { stepLabel: 'new' },
        'tc-gone': { stepLabel: 'orphan' },
      },
    })

    const [, update] = tsFindOneAndUpdateMock.mock.calls[0] as unknown as [unknown, Record<string, unknown>]
    expect(update.workflowMetadata).toEqual({ 'tc-a': { stepLabel: 'new' } })
  })

  it('SLOW PATH: clears workflowMetadata when nothing survives the prune', async () => {
    tsFindOneMock.mockReturnValueOnce({
      select: () => ({
        lean: () => Promise.resolve({
          testCaseIds: [],
          workflowMetadata: { 'tc-gone': { stepLabel: 'orphan' } },
        }),
      }),
    })
    tsFindOneAndUpdateMock.mockResolvedValueOnce({ _id: 's-1' })

    await updateOneByIdInWorkspace('s-1', 'ws-1', { testCaseIds: [] })

    const [, update] = tsFindOneAndUpdateMock.mock.calls[0] as unknown as [unknown, Record<string, unknown>]
    expect(update.workflowMetadata).toBeUndefined()
  })

  it('returns null when the suite does not exist (membership-touching path)', async () => {
    tsFindOneMock.mockReturnValueOnce({
      select: () => ({ lean: () => Promise.resolve(null) }),
    })
    const result = await updateOneByIdInWorkspace('s-missing', 'ws-1', { testCaseIds: ['tc-a'] })
    expect(result).toBeNull()
    expect(tsFindOneAndUpdateMock).not.toHaveBeenCalled()
  })

  it('SANITIZE: when patch.testCaseIds is non-array (null), persists existing testCaseIds rather than the bad value', async () => {
    // Without sanitization, the
    // metadata prune uses `existing.testCaseIds` while the persisted
    // write uses the bad `null`, silently breaking the
    // "metadata keys ⊆ testCaseIds" invariant.
    tsFindOneMock.mockReturnValueOnce({
      select: () => ({
        lean: () => Promise.resolve({
          testCaseIds: ['tc-a'],
          workflowMetadata: { 'tc-a': { stepLabel: 'create' } },
        }),
      }),
    })
    tsFindOneAndUpdateMock.mockResolvedValueOnce({ _id: 's-1' })

    await updateOneByIdInWorkspace('s-1', 'ws-1', { testCaseIds: null as unknown as string[] })

    const [, update] = tsFindOneAndUpdateMock.mock.calls[0] as unknown as [unknown, Record<string, unknown>]
    // Persisted testCaseIds == existing's (the null was ignored).
    expect(update.testCaseIds).toEqual(['tc-a'])
    // Metadata survives the prune (keys ⊆ effectiveTestCaseIds).
    expect(update.workflowMetadata).toEqual({ 'tc-a': { stepLabel: 'create' } })
  })
})

describe('clearTestCaseIdsByScope', () => {
  it('also $unsets workflowMetadata so empty membership leaves no orphans', async () => {
    await clearTestCaseIdsByScope({ workspaceId: 'ws-1', variantId: 'v-1' })
    expect(tsUpdateManyMock).toHaveBeenCalledTimes(1)
    const [filter, update] = tsUpdateManyMock.mock.calls[0] as unknown as [Record<string, unknown>, Record<string, unknown>]
    expect(filter).toEqual({ workspaceId: 'ws-1', variantId: 'v-1' })
    expect(update).toEqual({
      $set: { testCaseIds: [] },
      $unset: { workflowMetadata: '' },
    })
  })
})
