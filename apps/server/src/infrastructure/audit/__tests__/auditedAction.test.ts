/**
 * auditedAction — behavioral unit tests.
 *
 * The repo is mocked at the module boundary so these tests exercise
 * only the helper's branching logic (success vs failure, `captureAfter`
 * threading, audit-write-failure swallowing) without standing up
 * Mongo. The repo's own behavior is covered by `auditRepo.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Hoisted state used by the mocked module. vi.hoisted ensures it's
// constructed before `vi.mock` evaluates its factory.
const state = vi.hoisted(() => ({
  recordCalls: [] as Array<Record<string, unknown>>,
  shouldRecordReject: false,
}))

vi.mock('@server/infrastructure/audit/repo.js', () => ({
  auditRepo: {
    async record(event: Record<string, unknown>) {
      if (state.shouldRecordReject) {
        throw new Error('mock: record failure')
      }
      state.recordCalls.push(event)
      return { ...event, _id: `mock-${state.recordCalls.length}` }
    },
    async query() { return [] },
  },
}))

const { auditedAction } = await import('@server/infrastructure/audit/auditedAction.js')

const baseCtx = {
  action: 'org.member.add',
  actorUserId: 'user-1',
  actorOrgId: 'org-1',
  targetType: 'member',
  targetId: 'm-1',
}

beforeEach(() => {
  state.recordCalls = []
  state.shouldRecordReject = false
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('auditedAction — success path', () => {
  it('runs fn, records success, and returns the value', async () => {
    const result = await auditedAction(baseCtx, async () => 'OK')
    expect(result).toBe('OK')
    expect(state.recordCalls).toHaveLength(1)
    expect(state.recordCalls[0]).toMatchObject({
      ...baseCtx,
      result: 'success',
    })
    expect(state.recordCalls[0].failureReason).toBeUndefined()
  })

  it('captureAfter populates the after snapshot on success', async () => {
    const result = await auditedAction(
      baseCtx,
      async () => ({ id: 'm-1', role: 'admin' }),
      r => ({ memberId: r.id, role: r.role }),
    )
    expect(result).toEqual({ id: 'm-1', role: 'admin' })
    expect(state.recordCalls[0].after).toEqual({ memberId: 'm-1', role: 'admin' })
  })

  it('omits after when captureAfter returns undefined', async () => {
    await auditedAction(
      baseCtx,
      async () => 'OK',
      () => undefined,
    )
    expect(state.recordCalls[0].after).toBeUndefined()
  })

  it('threads the before snapshot through to the recorded event', async () => {
    const before = { role: 'tester' }
    await auditedAction(
      { ...baseCtx, before },
      async () => 'OK',
    )
    expect(state.recordCalls[0].before).toEqual(before)
  })
})

describe('auditedAction — failure path', () => {
  it('records failure with failureReason and re-throws the original error', async () => {
    const err = new Error('boom')
    await expect(
      auditedAction(baseCtx, async () => { throw err }),
    ).rejects.toBe(err)

    expect(state.recordCalls).toHaveLength(1)
    expect(state.recordCalls[0]).toMatchObject({
      ...baseCtx,
      result: 'failure',
      failureReason: 'boom',
    })
    expect(state.recordCalls[0].after).toBeUndefined()
  })

  it('stringifies non-Error throws into failureReason', async () => {
    await expect(
      auditedAction(baseCtx, async () => { throw 'string-thrown' }),
    ).rejects.toBe('string-thrown')
    expect(state.recordCalls[0].failureReason).toBe('string-thrown')
  })

  it('does not call captureAfter on failure', async () => {
    const captureAfter = vi.fn(() => ({ after: 'snap' }))
    await expect(
      auditedAction(baseCtx, async () => { throw new Error('x') }, captureAfter),
    ).rejects.toBeInstanceOf(Error)
    expect(captureAfter).not.toHaveBeenCalled()
  })
})

describe('auditedAction — audit-write failure does not block the wrapped fn', () => {
  it('returns the result even when auditRepo.record rejects on success', async () => {
    state.shouldRecordReject = true
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const result = await auditedAction(baseCtx, async () => 'still-returned')
    expect(result).toBe('still-returned')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toMatch(/\[audit\] failed to record event/)
  })

  it('still re-throws the original fn error when auditRepo.record also rejects on failure', async () => {
    state.shouldRecordReject = true
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const original = new Error('original-failure')
    await expect(
      auditedAction(baseCtx, async () => { throw original }),
    ).rejects.toBe(original)
    expect(warn).toHaveBeenCalledTimes(1)
  })
})
