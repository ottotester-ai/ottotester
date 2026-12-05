/**
 * softCap unit tests.
 *
 * The serving routes call `softCapDecision(stat)` before piping bytes;
 * the route returns 410 Gone when `blocked` is true. These tests pin
 * the boundary behavior: the cap fires past the cutoff, the
 * defensive fall-through when `lastModified` is missing, the
 * one-week margin, and the floor that keeps the cap > 0 when an
 * operator picks `maxAgeDays = 7`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const hoisted = vi.hoisted(() => ({
  resolveMaxAgeDays: vi.fn(() => 90 as number),
}))

vi.mock('@server/db/models/AppSettings.js', () => ({
  resolveRunArtifactMaxAgeDays: () => hoisted.resolveMaxAgeDays(),
}))

import {
  SOFT_CAP_MARGIN_DAYS,
  softCapDecision,
} from '../softCap.js'

const MS_PER_DAY = 24 * 60 * 60 * 1000

beforeEach(() => {
  vi.clearAllMocks()
  hoisted.resolveMaxAgeDays.mockReturnValue(90)
})
afterEach(() => {
  vi.useRealTimers()
})

describe('softCapDecision', () => {
  it('blocks an object older than maxAgeDays - SOFT_CAP_MARGIN_DAYS', () => {
    // maxAgeDays = 90 → softCap = 83. Object 100 days old is past.
    const stat = {
      exists: true,
      lastModified: new Date(Date.now() - 100 * MS_PER_DAY),
    }
    const r = softCapDecision(stat)
    expect(r.blocked).toBe(true)
    expect(r.softCapDays).toBe(83)
    expect(r.ageDays).toBe(100)
  })

  it('does not block an object within the soft cap', () => {
    // 60 days old, softCap = 83 — well within.
    const stat = {
      exists: true,
      lastModified: new Date(Date.now() - 60 * MS_PER_DAY),
    }
    const r = softCapDecision(stat)
    expect(r.blocked).toBe(false)
    expect(r.softCapDays).toBe(83)
    expect(r.ageDays).toBe(60)
  })

  it('does not block an object exactly at the soft cap (cap is strict >)', () => {
    // 83 days old, softCap = 83. `> 83` is false, so not blocked.
    const stat = {
      exists: true,
      lastModified: new Date(Date.now() - 83 * MS_PER_DAY),
    }
    expect(softCapDecision(stat).blocked).toBe(false)
  })

  it('does not block when lastModified is missing (defensive fall-through)', () => {
    // A surprising-but-possible state from older S3 objects. Falling
    // through to "serve" avoids falsely capping artifacts we cannot
    // date.
    const stat = { exists: true }
    const r = softCapDecision(stat)
    expect(r.blocked).toBe(false)
    expect(r.softCapDays).toBe(83)
    expect(r.ageDays).toBeUndefined()
  })

  it('exposes a softCapDays of (maxAgeDays - margin) at typical settings', () => {
    hoisted.resolveMaxAgeDays.mockReturnValue(30)
    const stat = { exists: true, lastModified: new Date() }
    expect(softCapDecision(stat).softCapDays).toBe(30 - SOFT_CAP_MARGIN_DAYS)
  })

  it('floors softCapDays at 1 when maxAgeDays <= margin', () => {
    // maxAgeDays = 7, margin = 7 → cap would mathematically be 0 or
    // negative. Floor to 1 so the cap is meaningful (and a 2-day-old
    // object is not blocked by a cap of 0).
    hoisted.resolveMaxAgeDays.mockReturnValue(7)
    const stat = {
      exists: true,
      lastModified: new Date(Date.now() - 2 * MS_PER_DAY),
    }
    const r = softCapDecision(stat)
    expect(r.softCapDays).toBe(1)
    expect(r.blocked).toBe(true) // 2 days > 1 day cap
  })

  it('does not block when lastModified is in the future (clock skew defensive)', () => {
    const stat = {
      exists: true,
      lastModified: new Date(Date.now() + 60 * 60 * 1000),
    }
    expect(softCapDecision(stat).blocked).toBe(false)
  })
})
