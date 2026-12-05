/**
 * The release version check, against a real database.
 *
 * Real Mongo rather than a mock because the safety of a rollback rests on
 * the conditional writes: a commit must apply only while the pending mark
 * still names the running release. A mocked model would accept any filter.
 * Skips when the local test Mongo is not running, like the other
 * integration tests.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppSettings, APP_SETTINGS_SINGLETON_ID } from '../models/AppSettings.js'
import {
  checkVersionAtStartup,
  commitRunningVersion,
  compareReleases,
  DataTooNewError,
  parseRelease,
  scheduleVersionCommit,
} from '../versionGuard.js'
import { OLDEST_COMPATIBLE_VERSION } from '../migrations/oldestCompatibleVersion.js'

describe('parseRelease', () => {
  it.each([
    ['v1.2.3', 'v1.2.3'],
    [' v0.10.0 ', null],
    ['v0.10.0', 'v0.10.0'],
    [undefined, null],
    ['', null],
    ['v0.4.0-7-g1a2b3c4', null],
    ['v0.4.0-dirty', null],
    ['v1.2.3-rc.1', null],
    ['1.2.3', null],
    ['v01.2.3', null],
    ['build.123', null],
    ['dev', null],
  ])('%j reads as %j', (raw, expected) => {
    expect(parseRelease(raw as string | undefined)).toBe(expected)
  })
})

describe('compareReleases', () => {
  it('orders by number, not by text', () => {
    expect(compareReleases('v0.10.0', 'v0.9.9')).toBeGreaterThan(0)
    expect(compareReleases('v1.1.6', 'v1.2.0')).toBeLessThan(0)
    expect(compareReleases('v2.0.0', 'v2.0.0')).toBe(0)
  })
})

it('the oldest compatible version is an exact release', () => {
  expect(parseRelease(OLDEST_COMPATIBLE_VERSION)).toBe(OLDEST_COMPATIBLE_VERSION)
})

const TEST_DB = 'ottotester-version-guard-test'
let mongoUp = false

beforeAll(async () => {
  try {
    await mongoose.connect(`mongodb://localhost:27018/${TEST_DB}`, { serverSelectionTimeoutMS: 1500 })
    mongoUp = true
  } catch {
    try { await mongoose.disconnect() } catch { /* ignore */ }
  }
})

afterAll(async () => {
  if (mongoUp) {
    await mongoose.connection.dropDatabase()
    await mongoose.disconnect()
  }
})

beforeEach(async () => {
  if (mongoUp) await AppSettings.deleteMany({})
})

async function record() {
  const doc = await AppSettings.findById(APP_SETTINGS_SINGLETON_ID).lean()
  return { committed: doc?.committedVersion, pending: doc?.pendingVersion }
}

describe('checkVersionAtStartup and commits', () => {
  it('a build that is not a release is never blocked and never recorded', async (ctx) => {
    if (!mongoUp) return ctx.skip()
    await AppSettings.create({ _id: APP_SETTINGS_SINGLETON_ID, committedVersion: 'v9.0.0' })
    expect(await checkVersionAtStartup(null)).toEqual({ kind: 'not-a-release' })
    expect(await commitRunningVersion(null)).toBe('not-a-release')
    expect(await record()).toEqual({ committed: 'v9.0.0', pending: undefined })
  })

  it('an older release refuses to start, and changes nothing', async (ctx) => {
    if (!mongoUp) return ctx.skip()
    await AppSettings.create({ _id: APP_SETTINGS_SINGLETON_ID, committedVersion: 'v1.2.0', pendingVersion: 'v1.3.0' })
    const err = await checkVersionAtStartup('v1.1.9').catch((e) => e)
    expect(err).toBeInstanceOf(DataTooNewError)
    expect(err.message).toContain('Run v1.2.0 or later')
    expect(await record()).toEqual({ committed: 'v1.2.0', pending: 'v1.3.0' })
  })

  it('a newer release stays pending until the helper confirms it', async (ctx) => {
    if (!mongoUp) return ctx.skip()
    await AppSettings.create({ _id: APP_SETTINGS_SINGLETON_ID, committedVersion: 'v1.0.0' })
    expect(await checkVersionAtStartup('v1.1.0')).toEqual({ kind: 'pending', version: 'v1.1.0' })
    expect(await record()).toEqual({ committed: 'v1.0.0', pending: 'v1.1.0' })

    expect(await commitRunningVersion('v1.1.0')).toBe('committed')
    expect(await record()).toEqual({ committed: 'v1.1.0', pending: undefined })
    expect(await commitRunningVersion('v1.1.0')).toBe('already-committed')
  })

  it('reads the running release from BUILD_VERSION, and never mistakes a missing stored version for it', async (ctx) => {
    // The defect this holds: a reader with a default parameter, given the
    // stored version `undefined`, fell back to BUILD_VERSION, so an
    // unconfirmed database read as already confirmed by the running
    // release. It only shows with BUILD_VERSION set, as in a real image.
    if (!mongoUp) return ctx.skip()
    const saved = process.env.BUILD_VERSION
    process.env.BUILD_VERSION = 'v3.0.0'
    try {
      expect(await checkVersionAtStartup()).toEqual({ kind: 'pending', version: 'v3.0.0' })
      expect(await record()).toEqual({ committed: undefined, pending: 'v3.0.0' })
      expect(await commitRunningVersion()).toBe('committed')
      expect(await record()).toEqual({ committed: 'v3.0.0', pending: undefined })
    } finally {
      if (saved === undefined) delete process.env.BUILD_VERSION
      else process.env.BUILD_VERSION = saved
    }
  })

  it('a first release on an unversioned database goes pending, then commits', async (ctx) => {
    if (!mongoUp) return ctx.skip()
    expect(await checkVersionAtStartup('v1.0.0')).toEqual({ kind: 'pending', version: 'v1.0.0' })
    expect(await commitRunningVersion('v1.0.0')).toBe('committed')
    expect(await checkVersionAtStartup('v1.0.0')).toEqual({ kind: 'committed', version: 'v1.0.0' })
  })

  it('A→B→A: the rollback clears B, and nothing ever commits B while A runs', async (ctx) => {
    if (!mongoUp) return ctx.skip()
    vi.useFakeTimers()
    try {
      await AppSettings.create({ _id: APP_SETTINGS_SINGLETON_ID, committedVersion: 'v1.0.0' })

      // B starts and goes pending; its own confirm timer is set.
      await checkVersionAtStartup('v1.1.0')
      // The update fails, and the helper rolls back to A before B confirms.
      expect(await checkVersionAtStartup('v1.0.0')).toEqual({ kind: 'committed', version: 'v1.0.0' })
      expect(await record()).toEqual({ committed: 'v1.0.0', pending: undefined })

      // A's helper confirm, and A's own timer, must not commit B.
      expect(await commitRunningVersion('v1.0.0')).toBe('already-committed')
      const logs: string[] = []
      scheduleVersionCommit('v1.0.0', 1000, (m) => logs.push(m))
      await vi.advanceTimersByTimeAsync(1000)
      // Nor does a late commit command from B's side, after the rollback.
      expect(await commitRunningVersion('v1.1.0')).toBe('not-pending')
      expect(await record()).toEqual({ committed: 'v1.0.0', pending: undefined })

      // A restarts again: still fine, still committed as A.
      expect(await checkVersionAtStartup('v1.0.0')).toEqual({ kind: 'committed', version: 'v1.0.0' })
      expect(logs).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('with no helper, the release confirms itself after its uptime delay', async (ctx) => {
    if (!mongoUp) return ctx.skip()
    vi.useFakeTimers()
    try {
      await checkVersionAtStartup('v2.0.0')
      const logs: string[] = []
      scheduleVersionCommit('v2.0.0', 15 * 60 * 1000, (m) => logs.push(m))

      await vi.advanceTimersByTimeAsync(14 * 60 * 1000)
      expect(await record()).toEqual({ committed: undefined, pending: 'v2.0.0' })

      await vi.advanceTimersByTimeAsync(60 * 1000)
      // The log line is written just after the commit lands, so wait for
      // both; checking the log once the record changes raced on CI.
      await vi.waitFor(async () => {
        expect(await record()).toEqual({ committed: 'v2.0.0', pending: undefined })
        expect(logs).toEqual(['[version] v2.0.0 confirmed after 15 minutes up.'])
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('a build that is not a release schedules nothing', () => {
    expect(scheduleVersionCommit(null)).toBeNull()
  })
})
