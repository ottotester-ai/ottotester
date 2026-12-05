/**
 * Pin the strict-allowlist behavior of `cleanupTestDatabases` so a
 * future PR that loosens the protection set or reintroduces a
 * regex/test-pattern fallback fails loud.
 *
 * The lessons being preserved:
 *
 *   - `ottotester` (dev DB) and `ottotester_bi` (BI DB) are protected.
 *     Dropping either is the loss of production-shape data and must
 *     never happen as a side-effect of a cleanup pass. Removing them
 *     from `PROTECTED_DATABASES` is a destructive change that needs
 *     a migration plan, not a "drive-by simplification."
 *
 *   - The semantics are strict-allowlist, not regex-match. Any
 *     database name not in the protected set is fair game — including
 *     names that look nothing like a test database. That is the
 *     behavior an earlier post-mortem locked in (the prior regex
 *     would have left an unmatched orphan in place forever).
 */
import { describe, it, expect, vi } from 'vitest'

// Mock mongoose.mongo.MongoClient so the function-level cases can run
// without a live Mongo. The state object is created via vi.hoisted so
// the vi.mock factory can reach it.
const mongoMocks = vi.hoisted(() => {
  const state = {
    databases: [] as string[],
    dropped: [] as string[],
    connectThrows: null as Error | null,
  }
  return {
    state,
    // `new MongoClient(...)` is called inside cleanupTestDatabases,
    // so the mock implementation must be a `function` (constructable)
    // not an arrow function. (vitest warns about exactly this.)
    MongoClient: vi.fn(function MongoClient() {
      return {
        connect: async () => {
          if (state.connectThrows) throw state.connectThrows
        },
        close: async () => undefined,
        db: (name: string) => ({
          admin: () => ({
            listDatabases: async () => ({
              databases: state.databases.map(n => ({ name: n })),
            }),
          }),
          dropDatabase: async () => {
            state.dropped.push(name)
            return true
          },
        }),
      }
    }),
  }
})

vi.mock('mongoose', async () => {
  const actual = await vi.importActual<typeof import('mongoose')>('mongoose')
  return {
    ...actual,
    default: {
      ...actual.default,
      mongo: { ...actual.default.mongo, MongoClient: mongoMocks.MongoClient },
    },
  }
})

import { PROTECTED_DATABASES, cleanupTestDatabases } from '../cleanupTestDbs.js'

function seed(databases: string[]): void {
  mongoMocks.state.databases = databases
  mongoMocks.state.dropped = []
  mongoMocks.state.connectThrows = null
}

describe('cleanupTestDbs — PROTECTED_DATABASES contract', () => {
  it('protects the canonical ottotester dev database', () => {
    expect(PROTECTED_DATABASES.has('ottotester')).toBe(true)
  })

  it('protects the ottotester_bi BI database', () => {
    expect(PROTECTED_DATABASES.has('ottotester_bi')).toBe(true)
  })

  it('protects the three Mongo built-ins so cleanup never breaks the server', () => {
    expect(PROTECTED_DATABASES.has('admin')).toBe(true)
    expect(PROTECTED_DATABASES.has('config')).toBe(true)
    expect(PROTECTED_DATABASES.has('local')).toBe(true)
  })

  it('does NOT protect names that merely look ottotester-ish', () => {
    // Strict-allowlist means a brand-new database that wasn't added
    // to PROTECTED_DATABASES in the same PR is fair game — including
    // names that look like canonical ones (e.g. a future
    // `ottotester_analytics`). This is the strict-allowlist contract.
    expect(PROTECTED_DATABASES.has('ottotester_analytics')).toBe(false)
    expect(PROTECTED_DATABASES.has('ottotester-staging')).toBe(false)
    expect(PROTECTED_DATABASES.has('ottotester_backup_2026')).toBe(false)
  })

  it('does NOT protect a randomly-named third-party database — strict allowlist semantics', () => {
    expect(PROTECTED_DATABASES.has('acme_corp_prod')).toBe(false)
    expect(PROTECTED_DATABASES.has('some_other_app')).toBe(false)
  })
})

describe('cleanupTestDatabases — behavior', () => {
  // The contract Copilot called out: a regression that reintroduced
  // regex-based selection could leave PROTECTED_DATABASES untouched
  // and still misbehave. These cases exercise the function itself
  // against a mocked Mongo so a future selection change fails loud.

  it('with apply:true, drops every non-protected database and leaves protected ones alone', async () => {
    seed([
      'admin', 'config', 'local',
      'ottotester', 'ottotester_bi',
      'ottotester-api-key-test',
      'ottotester_test_authmode_18540',
      'some-other-rogue-db',
    ])
    const result = await cleanupTestDatabases({ apply: true, target: 'mongodb://fake' })
    expect(result.connectError).toBeUndefined()
    // Protected names appear in `skipped`, never `dropped`.
    for (const protectedName of ['admin', 'config', 'local', 'ottotester', 'ottotester_bi']) {
      expect(result.skipped).toContain(protectedName)
      expect(result.dropped).not.toContain(protectedName)
      expect(mongoMocks.state.dropped).not.toContain(protectedName)
    }
    // Every non-protected name is in `dropped` — including the random
    // third-party one, proving the strict allowlist (not regex).
    for (const droppedName of [
      'ottotester-api-key-test',
      'ottotester_test_authmode_18540',
      'some-other-rogue-db',
    ]) {
      expect(result.dropped).toContain(droppedName)
      expect(mongoMocks.state.dropped).toContain(droppedName)
    }
  })

  it('with apply:false, surfaces what WOULD be dropped without touching anything', async () => {
    seed(['ottotester', 'ottotester-api-key-test'])
    const result = await cleanupTestDatabases({ apply: false, target: 'mongodb://fake' })
    expect(result.matched).toEqual(['ottotester-api-key-test'])
    expect(result.dropped).toEqual([])
    expect(mongoMocks.state.dropped).toEqual([])
  })

  it('returns connectError when the target Mongo is unreachable — does NOT fail the test run', async () => {
    seed([])
    mongoMocks.state.connectThrows = new Error('ECONNREFUSED 127.0.0.1:27018')
    const result = await cleanupTestDatabases({ apply: true, target: 'mongodb://unreachable' })
    expect(result.connectError).toContain('ECONNREFUSED')
    expect(result.dropped).toEqual([])
    expect(result.matched).toEqual([])
  })
})
