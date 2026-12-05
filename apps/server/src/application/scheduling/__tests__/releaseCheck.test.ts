/**
 * The daily new-release check.
 *
 * The parts about who has been told run against a real database, because
 * "each admin once per release, even after a restart" rests on the
 * settings record's conditional writes, which a mocked model would accept
 * whatever their filter. GitHub and the bell's storage are stubbed; the
 * real `notifyEvent` runs between them, so its skip list and its
 * per-recipient record are what is tested. Those parts skip when the local
 * test Mongo is not running, like the other integration tests.
 */
import mongoose from 'mongoose'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const { fetchLatestRelease, recipients, prefs, outbox } = vi.hoisted(() => ({
  fetchLatestRelease: vi.fn(),
  recipients: { resolveScopedRecipients: vi.fn<(...a: unknown[]) => Promise<string[]>>() },
  prefs: { resolveForEvent: vi.fn() },
  outbox: { enqueue: vi.fn<(row: { userId: string }) => Promise<unknown>>() },
}))
vi.mock('@server/infrastructure/github/index.js', () => ({ fetchLatestRelease }))
vi.mock('@server/application/notifications/recipients.js', () => recipients)
vi.mock('@server/domain/notifications/notificationPreferenceRepository.js', () => prefs)
vi.mock('@server/domain/notifications/notificationOutboxRepository.js', () => outbox)

import { AppSettings, APP_SETTINGS_SINGLETON_ID } from '@server/db/models/AppSettings.js'
import {
  describeReleaseStatus,
  PUBLIC_REPOSITORY,
  repositoryChosen,
  runReleaseCheck,
} from '../releaseCheck.js'

const REPO = 'example-org/ottotester'
/** Built in two parts so that replacing the placeholder across the repo,
 * as the public export asks, leaves these tests meaning the same thing. */
const PLACEHOLDER = '<' + 'public-org>'
const found = (version: string, publishedAt = '2026-11-02T10:00:00Z') => ({
  kind: 'found',
  release: { version, publishedAt: new Date(publishedAt) },
})

const saved = {
  BUILD_VERSION: process.env.BUILD_VERSION,
  RELEASE_CHECK_ENABLED: process.env.RELEASE_CHECK_ENABLED,
  TELEMETRY_ENABLED: process.env.TELEMETRY_ENABLED,
}

beforeEach(() => {
  process.env.BUILD_VERSION = 'v1.1.10'
  delete process.env.RELEASE_CHECK_ENABLED
  delete process.env.TELEMETRY_ENABLED
  fetchLatestRelease.mockReset()
  recipients.resolveScopedRecipients.mockReset()
  recipients.resolveScopedRecipients.mockResolvedValue(['admin-a', 'admin-b', 'admin-c'])
  prefs.resolveForEvent.mockReset()
  prefs.resolveForEvent.mockResolvedValue({ inApp: true, email: false })
  outbox.enqueue.mockReset()
  outbox.enqueue.mockResolvedValue({ _id: 'row' })
})

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

/** The admins who got a bell notice in the calls so far. */
function told(): string[] {
  return outbox.enqueue.mock.calls.map(([row]) => row.userId)
}

describe('when the check makes no request', () => {
  it.each(['false', 'FALSE', '0', 'no', 'off'])('RELEASE_CHECK_ENABLED=%s turns it off', async (value) => {
    process.env.RELEASE_CHECK_ENABLED = value
    expect(await runReleaseCheck(undefined, { repository: REPO })).toEqual({ status: 'off' })
    expect(fetchLatestRelease).not.toHaveBeenCalled()
  })

  it('the public repository is still the placeholder', async () => {
    expect(await runReleaseCheck(undefined, { repository: `${PLACEHOLDER}/ottotester` })).toEqual({ status: 'not-set-up' })
    expect(fetchLatestRelease).not.toHaveBeenCalled()
  })

  it.each(['v1.1.10-3-gabc1234', 'v1.2.0-rc.1', 'dev', ''])('the build is %j, not an exact release', async (build) => {
    process.env.BUILD_VERSION = build
    expect(await runReleaseCheck(undefined, { repository: REPO })).toEqual({ status: 'not-a-release' })
    expect(fetchLatestRelease).not.toHaveBeenCalled()
  })
})

describe('choosing the public repository', () => {
  it('a real owner/name counts, and the placeholder does not', () => {
    expect(repositoryChosen('example-org/ottotester')).toBe(true)
    expect(repositoryChosen('Example-Org-2/otto.tester_x')).toBe(true)
    expect(repositoryChosen(`${PLACEHOLDER}/ottotester`)).toBe(false)
    expect(repositoryChosen('ottotester')).toBe(false)
    expect(repositoryChosen('a/b/c')).toBe(false)
    expect(repositoryChosen('')).toBe(false)
  })

  it('replacing the placeholder in the source, as the export asks, turns the check on', () => {
    // Do to this file exactly what the export's instruction says: replace
    // the placeholder everywhere with the chosen owner. The only line it
    // touches must be the address, and the address that comes out must
    // count as chosen. A check written against the placeholder's own text
    // would still say "not set up" after this.
    const source = readFileSync(path.join(import.meta.dirname, '../releaseCheck.ts'), 'utf8')
    const touched = source.split(/\r?\n/).filter((line) => line.includes(PLACEHOLDER))
    expect(touched.length).toBeLessThanOrEqual(1)
    const replaced = source.split(PLACEHOLDER).join('example-org')
    const address = /export const PUBLIC_REPOSITORY = '([^']+)'/.exec(replaced)?.[1]
    expect(address).toBeDefined()
    expect(repositoryChosen(address!)).toBe(true)
    // Before the replacement, the shipped default is the placeholder or a
    // chosen address, never anything in between.
    expect(repositoryChosen(PUBLIC_REPOSITORY)).toBe(!PUBLIC_REPOSITORY.includes(PLACEHOLDER))
  })
})

describe('describeReleaseStatus', () => {
  const on = { enabled: true, running: 'v1.1.10', repository: REPO }
  const at = new Date('2026-10-28T14:05:00Z')

  it('a newer release, with its date', () => {
    const s = describeReleaseStatus(
      { latestVersion: 'v1.1.11', latestPublishedAt: new Date('2026-11-02T10:00:00Z'), checkedAt: at, succeededAt: at },
      on,
    )
    expect(s).toEqual({
      state: 'newer',
      running: 'v1.1.10',
      latest: { version: 'v1.1.11', publishedAt: '2026-11-02T10:00:00.000Z' },
      checkedAt: at.toISOString(),
      succeededAt: at.toISOString(),
      error: null,
      jobId: 'releaseCheck',
    })
  })

  it('the same or an older release is current', () => {
    expect(describeReleaseStatus({ latestVersion: 'v1.1.10', checkedAt: at, succeededAt: at }, on).state).toBe('current')
    expect(describeReleaseStatus({ latestVersion: 'v1.1.9', checkedAt: at, succeededAt: at }, on).state).toBe('current')
    expect(describeReleaseStatus({ checkedAt: at, succeededAt: at }, on).state).toBe('current')
  })

  it('never checked, and a failed last check', () => {
    expect(describeReleaseStatus(undefined, on).state).toBe('never-checked')
    const failed = describeReleaseStatus({ checkedAt: at, error: "GitHub didn't answer within 10 seconds." }, on)
    expect(failed.state).toBe('failed')
    expect(failed.error).toBe("GitHub didn't answer within 10 seconds.")
  })

  it('a known newer release still shows after a later check fails, with the failure', () => {
    const lastGood = new Date('2026-10-27T14:05:00Z')
    const s = describeReleaseStatus({ latestVersion: 'v1.1.11', checkedAt: at, succeededAt: lastGood, error: 'x' }, on)
    expect(s.state).toBe('newer')
    expect(s.error).toBe('x')
    expect(s.checkedAt).toBe(at.toISOString())
    expect(s.succeededAt).toBe(lastGood.toISOString())
  })

  it('off, development build and not set up', () => {
    expect(describeReleaseStatus({ latestVersion: 'v1.1.11' }, { ...on, enabled: false }).state).toBe('off')
    expect(describeReleaseStatus({ latestVersion: 'v1.1.11' }, { ...on, running: null }).state).toBe('dev')
    expect(describeReleaseStatus({ latestVersion: 'v1.1.11' }, { ...on, repository: `${PLACEHOLDER}/ottotester` }).state).toBe('not-set-up')
  })
})

const TEST_DB = 'ottotester-release-check-test'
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
  return (await AppSettings.findById(APP_SETTINGS_SINGLETON_ID).lean())?.releaseCheck
}

describe('checking and telling the admins', () => {
  it('a newer release: each global admin gets one notice, and is recorded', async (ctx) => {
    if (!mongoUp) return ctx.skip()
    fetchLatestRelease.mockResolvedValue(found('v1.1.11'))
    const outcome = await runReleaseCheck(undefined, { repository: REPO })
    expect(outcome).toEqual({ status: 'newer', latest: 'v1.1.11', adminsTold: 3 })
    expect(told()).toEqual(['admin-a', 'admin-b', 'admin-c'])
    const row = outbox.enqueue.mock.calls[0]![0] as unknown as Record<string, unknown>
    expect(row).toMatchObject({
      eventType: 'release.available',
      transport: 'inApp',
      payload: { version: 'v1.1.11', running: 'v1.1.10' },
    })
    expect(recipients.resolveScopedRecipients.mock.calls[0]![0]).toEqual({ kind: 'superadmin' })

    const r = await record()
    expect(r?.latestVersion).toBe('v1.1.11')
    expect(r?.latestPublishedAt).toEqual(new Date('2026-11-02T10:00:00Z'))
    expect(r?.announcedVersion).toBe('v1.1.11')
    expect(r?.notifiedUserIds).toEqual(['admin-a', 'admin-b', 'admin-c'])

    // The next day's check tells nobody again.
    outbox.enqueue.mockClear()
    expect(await runReleaseCheck(undefined, { repository: REPO })).toEqual({ status: 'newer', latest: 'v1.1.11', adminsTold: 0 })
    expect(told()).toEqual([])
  })

  it('a stop part-way through tells only the admins left, on the next run', async (ctx) => {
    if (!mongoUp) return ctx.skip()
    fetchLatestRelease.mockResolvedValue(found('v1.1.11'))
    // The first run gets no further than admin-a: admin-b's notice fails,
    // and the run is cut off before admin-c.
    recipients.resolveScopedRecipients.mockResolvedValueOnce(['admin-a', 'admin-b'])
    outbox.enqueue.mockImplementation(async (row) => {
      if (row.userId === 'admin-b') throw new Error('database went away')
      return { _id: 'row' }
    })
    await runReleaseCheck(undefined, { repository: REPO })
    expect((await record())?.notifiedUserIds).toEqual(['admin-a'])

    // After the restart: admin-b and admin-c, never admin-a again.
    outbox.enqueue.mockReset()
    outbox.enqueue.mockResolvedValue({ _id: 'row' })
    await runReleaseCheck(undefined, { repository: REPO })
    expect(told()).toEqual(['admin-b', 'admin-c'])
    expect((await record())?.notifiedUserIds).toEqual(['admin-a', 'admin-b', 'admin-c'])
  })

  it('an admin added later is told on the next check', async (ctx) => {
    if (!mongoUp) return ctx.skip()
    fetchLatestRelease.mockResolvedValue(found('v1.1.11'))
    await runReleaseCheck(undefined, { repository: REPO })
    outbox.enqueue.mockClear()
    recipients.resolveScopedRecipients.mockResolvedValue(['admin-a', 'admin-b', 'admin-c', 'admin-d'])
    await runReleaseCheck(undefined, { repository: REPO })
    expect(told()).toEqual(['admin-d'])
  })

  it('an admin who turned the notice off is not asked again', async (ctx) => {
    if (!mongoUp) return ctx.skip()
    fetchLatestRelease.mockResolvedValue(found('v1.1.11'))
    prefs.resolveForEvent.mockResolvedValue({ inApp: false, email: false })
    await runReleaseCheck(undefined, { repository: REPO })
    expect(told()).toEqual([])
    expect((await record())?.notifiedUserIds).toEqual(['admin-a', 'admin-b', 'admin-c'])
  })

  it('a later release is announced to everyone again', async (ctx) => {
    if (!mongoUp) return ctx.skip()
    fetchLatestRelease.mockResolvedValue(found('v1.1.11'))
    await runReleaseCheck(undefined, { repository: REPO })
    outbox.enqueue.mockClear()
    fetchLatestRelease.mockResolvedValue(found('v1.2.0'))
    await runReleaseCheck(undefined, { repository: REPO })
    expect(told()).toEqual(['admin-a', 'admin-b', 'admin-c'])
    expect((await record())?.announcedVersion).toBe('v1.2.0')
  })

  it('no notice for an older release than one already announced', async (ctx) => {
    if (!mongoUp) return ctx.skip()
    fetchLatestRelease.mockResolvedValue(found('v1.2.0'))
    await runReleaseCheck(undefined, { repository: REPO })
    outbox.enqueue.mockClear()
    // v1.2.0 was withdrawn; v1.1.11 is now the newest listed.
    fetchLatestRelease.mockResolvedValue(found('v1.1.11'))
    await runReleaseCheck(undefined, { repository: REPO })
    expect(told()).toEqual([])
  })

  it.for([
    ['the running release', 'v1.1.10'],
    ['an older release', 'v1.1.9'],
  ] as const)('no notice when the newest is %s', async ([, version], ctx) => {
    if (!mongoUp) return ctx.skip()
    fetchLatestRelease.mockResolvedValue(found(version))
    expect(await runReleaseCheck(undefined, { repository: REPO })).toEqual({ status: 'up-to-date', latest: version })
    expect(told()).toEqual([])
    expect((await record())?.latestVersion).toBe(version)
  })

  it('GitHub failing tells nobody, keeps what was found before, and records why', async (ctx) => {
    if (!mongoUp) return ctx.skip()
    fetchLatestRelease.mockResolvedValue(found('v1.1.10'))
    await runReleaseCheck(undefined, { repository: REPO })
    const firstSuccess = (await record())?.succeededAt

    fetchLatestRelease.mockResolvedValue({ kind: 'failed', reason: "GitHub didn't answer within 10 seconds." })
    expect(await runReleaseCheck(undefined, { repository: REPO })).toEqual({
      status: 'failed',
      reason: "GitHub didn't answer within 10 seconds.",
    })
    expect(told()).toEqual([])
    const r = await record()
    expect(r?.error).toBe("GitHub didn't answer within 10 seconds.")
    expect(r?.latestVersion).toBe('v1.1.10')
    expect(r?.succeededAt).toEqual(firstSuccess)
    expect(r?.checkedAt?.getTime()).toBeGreaterThanOrEqual(firstSuccess!.getTime())

    // The next good check clears the error.
    fetchLatestRelease.mockResolvedValue({ kind: 'none' })
    expect(await runReleaseCheck(undefined, { repository: REPO })).toEqual({ status: 'up-to-date', latest: null })
    const after = await record()
    expect(after?.error).toBeUndefined()
    expect(after?.latestVersion).toBeUndefined()
  })

  it.for([undefined, '', 'true', ' 1 '])('RELEASE_CHECK_ENABLED=%j leaves it on', async (value, ctx) => {
    if (!mongoUp) return ctx.skip()
    if (value === undefined) delete process.env.RELEASE_CHECK_ENABLED
    else process.env.RELEASE_CHECK_ENABLED = value
    fetchLatestRelease.mockResolvedValue(found('v1.1.10'))
    expect((await runReleaseCheck(undefined, { repository: REPO })).status).toBe('up-to-date')
  })

  it('still checks with score sharing turned off', async (ctx) => {
    if (!mongoUp) return ctx.skip()
    process.env.TELEMETRY_ENABLED = 'false'
    fetchLatestRelease.mockResolvedValue(found('v1.1.10'))
    expect((await runReleaseCheck(undefined, { repository: REPO })).status).toBe('up-to-date')
    expect(fetchLatestRelease).toHaveBeenCalledWith(REPO, expect.anything())
  })
})
