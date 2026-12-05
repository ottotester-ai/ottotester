/**
 * slackThreadCursorRepository — tests for the 24h re-thread window
 * + the suiteKey composition.
 *
 * The repository's read seam is `findActive`, which enforces the
 * re-thread window client-side so the dispatcher's
 * "post-as-top-level" decision is deterministic regardless of TTL
 * purge timing. The compose helper tags each source so a future
 * fallback can't collide.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const modelMock = vi.hoisted(() => ({
  findOne: vi.fn(),
  updateOne: vi.fn(),
}))

vi.mock('@server/db/models/SlackThreadCursor.js', () => ({
  SlackThreadCursor: modelMock,
  SLACK_THREAD_WINDOW_MS: 24 * 60 * 60 * 1_000,
}))

import * as repo from '../slackThreadCursorRepository.js'

beforeEach(() => {
  modelMock.findOne.mockReset()
  modelMock.updateOne.mockReset()
})

describe('composeSuiteKey', () => {
  it('prefers suiteId over runOrigin', () => {
    expect(repo.composeSuiteKey({ suiteId: 'S1', runOrigin: 'O1' })).toBe('suite:S1')
  })
  it('falls back to runOrigin when suiteId is absent', () => {
    expect(repo.composeSuiteKey({ runOrigin: 'O1' })).toBe('origin:O1')
  })
  it('returns null when neither key is supplied', () => {
    expect(repo.composeSuiteKey({})).toBeNull()
  })
  it('tags each source so identical strings under different sources do not collide', () => {
    const fromSuite = repo.composeSuiteKey({ suiteId: 'shared' })
    const fromOrigin = repo.composeSuiteKey({ runOrigin: 'shared' })
    expect(fromSuite).not.toBe(fromOrigin)
  })
})

describe('findActive', () => {
  const key = {
    workspaceId: 'ws-1',
    integrationId: 'int-1',
    applicationId: 'app-1',
    variantId: 'var-1',
    suiteKey: 'suite:S1',
  }

  it('returns the cursor when within the re-thread window', async () => {
    const now = new Date('2026-05-31T12:00:00Z')
    modelMock.findOne.mockResolvedValueOnce({
      lastTs: '1700000000.000',
      lastEventAt: new Date(now.getTime() - 60 * 60 * 1000), // 1 hour ago
    })
    const cursor = await repo.findActive(key, now)
    expect(cursor).not.toBeNull()
    expect(cursor?.lastTs).toBe('1700000000.000')
  })

  it('returns null when the cursor is older than 24 hours (stale)', async () => {
    const now = new Date('2026-05-31T12:00:00Z')
    modelMock.findOne.mockResolvedValueOnce({
      lastTs: '1700000000.000',
      lastEventAt: new Date(now.getTime() - 25 * 60 * 60 * 1000), // 25 hours ago
    })
    const cursor = await repo.findActive(key, now)
    expect(cursor).toBeNull()
  })

  it('returns null when no cursor exists', async () => {
    modelMock.findOne.mockResolvedValueOnce(null)
    const cursor = await repo.findActive(key, new Date())
    expect(cursor).toBeNull()
  })
})

describe('recordPost', () => {
  it('upserts with the new ts + lastEventAt set to now', async () => {
    modelMock.updateOne.mockResolvedValueOnce({ matchedCount: 1 })
    const now = new Date('2026-05-31T12:00:00Z')
    await repo.recordPost(
      {
        workspaceId: 'ws-1',
        integrationId: 'int-1',
        applicationId: 'app-1',
        variantId: 'var-1',
        suiteKey: 'suite:S1',
      },
      '1700000123.000',
      now,
    )
    const [filter, update, opts] = modelMock.updateOne.mock.calls[0]
    expect(filter).toEqual({
      workspaceId: 'ws-1',
      integrationId: 'int-1',
      applicationId: 'app-1',
      variantId: 'var-1',
      suiteKey: 'suite:S1',
    })
    expect(update).toEqual({
      $set: { lastTs: '1700000123.000', lastEventAt: now },
    })
    expect(opts).toEqual({ upsert: true })
  })
})
