/**
 * The first account on an install with no global admin becomes one.
 *
 * **Why real Mongo and the real auth factory.** The rule rides on Better
 * Auth's user-create hook, and its single-winner guarantee is a unique
 * `_id` in the grants collection. A mock can neither run the library's
 * hook nor refuse a duplicate write, so a mocked version would pass even
 * if two people could both become the first admin.
 *
 * Mirrors the sibling harness: skip when Mongo (dev port 27018) is
 * unreachable; an isolated database is dropped around the run.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { createBetterAuth } from '@server/infrastructure/auth/betterAuth.js'
import {
  reconcileSuperadminFlags,
  runSuperadminGrantSeed,
} from '@server/infrastructure/auth/superadminBootstrap.js'
import {
  FIRST_ACCOUNT_GRANTOR,
  FIRST_ACCOUNT_GRANT_ID,
  SuperadminGrantAlreadyExistsError,
  createGrant,
  isSuperadminUser,
  listAllGrants,
} from '@server/domain/superadminGrants/index.js'
import { hasAnyAccount } from '@server/infrastructure/auth/userRepository.js'

const TEST_DB = 'ottotester-first-global-admin-integration'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

const ENV_KEYS = [
  'BETTER_AUTH_SECRET',
  'BETTER_AUTH_URL',
  'DISABLE_EMAIL_VERIFICATION',
  'NODE_ENV',
  'CORS_ORIGINS',
  'INITIAL_SUPERADMINS',
] as const
const originalEnv: Record<string, string | undefined> = {}

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500 })
    return true
  } catch {
    try {
      await mongoose.disconnect()
    } catch {
      /* ignore */
    }
    return false
  }
}

const mongoReachable = await probeMongo()
if (!mongoReachable) {
  // eslint-disable-next-line no-console
  console.warn(`[firstGlobalAdmin.integration] Mongo not reachable at ${TEST_URI} — skipping`)
}

type Auth = ReturnType<typeof createBetterAuth>
/** Wired the way the entrypoint wires it. */
let auth: Auth
/** No hook: makes accounts the way an install from before this rule did. */
let plainAuth: Auth

beforeAll(async () => {
  if (!mongoReachable) return
  for (const k of ENV_KEYS) originalEnv[k] = process.env[k]
  process.env.BETTER_AUTH_SECRET = Buffer.alloc(32, 'x').toString('base64')
  process.env.BETTER_AUTH_URL = 'http://localhost:0'
  process.env.DISABLE_EMAIL_VERIFICATION = 'true'
  process.env.NODE_ENV = 'development'
  process.env.CORS_ORIGINS = 'http://localhost:8090'
  await mongoose.connection.db!.dropDatabase()
  auth = createBetterAuth({
    afterUserCreated: async () => {
      await runSuperadminGrantSeed()
    },
  })
  plainAuth = createBetterAuth()
})

beforeEach(async () => {
  if (!mongoReachable) return
  delete process.env.INITIAL_SUPERADMINS
  const db = mongoose.connection.db!
  for (const name of ['users', 'accounts', 'sessions', 'superadminGrants', 'auditEvents']) {
    await db.collection(name).deleteMany({})
  }
})

afterAll(async () => {
  if (mongoReachable) {
    await mongoose.connection.db!.dropDatabase()
    await mongoose.disconnect()
  }
  for (const k of ENV_KEYS) {
    if (originalEnv[k] === undefined) delete process.env[k]
    else process.env[k] = originalEnv[k]
  }
})

async function signUp(a: Auth, email: string): Promise<string> {
  const r = await a.api.signUpEmail({
    body: { email, password: 'correct-horse-battery-staple-9', name: email.split('@')[0]! },
  })
  return r.user.id
}

/** What the app reads to show the Admin menu. */
async function isMarked(email: string): Promise<boolean> {
  const row = await mongoose.connection.db!.collection('users').findOne({ email })
  return (row as { isSuperadmin?: boolean } | null)?.isSuperadmin === true
}

describe.skipIf(!mongoReachable)('the first account becomes the global admin', () => {
  it('makes the first account a global admin at sign-up, and not the second', async () => {
    const first = await signUp(auth, 'first@example.com')
    const second = await signUp(auth, 'second@example.com')

    expect(await isSuperadminUser(first)).toBe(true)
    expect(await isMarked('first@example.com')).toBe(true)
    expect(await isSuperadminUser(second)).toBe(false)
    expect(await isMarked('second@example.com')).toBe(false)
  })

  it("shows the new admin on the account's own session, with no restart", async () => {
    const { headers } = await auth.api.signUpEmail({
      body: { email: 'first@example.com', password: 'correct-horse-battery-staple-9', name: 'first' },
      returnHeaders: true,
    })
    const cookie = headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')

    // The same read `requireSession` does for `/api/me`, which drives the
    // Admin menu. The admin routes check the grant, asserted above.
    const session = await auth.api.getSession({ headers: new Headers({ cookie }) })
    expect((session?.user as { isSuperadmin?: boolean } | undefined)?.isSuperadmin).toBe(true)
  })

  it('records the grant in the audit log, naming the rule', async () => {
    const first = await signUp(auth, 'first@example.com')

    const rows = await mongoose.connection.db!.collection('auditEvents')
      .find({ action: 'superadmin.grant_created' }).toArray()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      actorUserId: FIRST_ACCOUNT_GRANTOR,
      targetId: first,
      result: 'success',
      meta: { granteeEmail: 'first@example.com', reason: 'first-account' },
    })
    expect((await listAllGrants())[0]?.grantedBy).toBe(FIRST_ACCOUNT_GRANTOR)
  })

  it('lets exactly one of two accounts made at the same moment win', async () => {
    const ids = await Promise.all([
      signUp(auth, 'race-a@example.com'),
      signUp(auth, 'race-b@example.com'),
    ])
    // Two servers deciding at once are the same race as two sign-ups.
    await Promise.all([runSuperadminGrantSeed(), runSuperadminGrantSeed()])

    const grants = await listAllGrants()
    expect(grants).toHaveLength(1)
    expect(ids).toContain(grants[0]!.userId)
    const marked = await Promise.all([isMarked('race-a@example.com'), isMarked('race-b@example.com')])
    expect(marked.filter(Boolean)).toHaveLength(1)

    // Writers that saw different earliest accounts can't both win: the
    // automatic grant's fixed id is refused for anyone else.
    const loser = ids.find((id) => id !== grants[0]!.userId)!
    await expect(createGrant({
      _id: FIRST_ACCOUNT_GRANT_ID, userId: loser, grantedBy: FIRST_ACCOUNT_GRANTOR,
    })).rejects.toBeInstanceOf(SuperadminGrantAlreadyExistsError)
    expect(grants[0]!._id).toBe(FIRST_ACCOUNT_GRANT_ID)
  })

  it('fixes an install stranded with accounts and no global admin on its next start', async () => {
    const earliest = await signUp(plainAuth, 'early@example.com')
    await signUp(plainAuth, 'late@example.com')
    expect(await listAllGrants()).toHaveLength(0)

    const r = await runSuperadminGrantSeed()

    expect(r.firstAccount).toBe('early@example.com')
    expect(await isSuperadminUser(earliest)).toBe(true)
    expect(await isMarked('late@example.com')).toBe(false)
  })

  it('lets INITIAL_SUPERADMINS replace the rule, and grants a listed account at sign-up', async () => {
    process.env.INITIAL_SUPERADMINS = 'owner@example.com'
    const stranger = await signUp(auth, 'stranger@example.com')
    expect(await isSuperadminUser(stranger)).toBe(false)

    const owner = await signUp(auth, 'owner@example.com')

    expect(await isSuperadminUser(owner)).toBe(true)
    expect(await isMarked('owner@example.com')).toBe(true)
    expect(await isSuperadminUser(stranger)).toBe(false)
  })

  it('marks an account that holds a grant but was never marked', async () => {
    const id = await signUp(plainAuth, 'half-done@example.com')
    await createGrant({ userId: id, grantedBy: FIRST_ACCOUNT_GRANTOR })
    expect(await isMarked('half-done@example.com')).toBe(false)

    expect(await reconcileSuperadminFlags()).toBe(1)
    expect(await isMarked('half-done@example.com')).toBe(true)
    expect(await reconcileSuperadminFlags()).toBe(0)
  })
})

// The fact the signed-out screens read to open a new install on Create
// account. Real accounts made by Better Auth, so the check reads the same
// collection the library writes.
describe.skipIf(!mongoReachable)('hasAnyAccount', () => {
  it('is false on an install with no accounts, and true once one signs up', async () => {
    expect(await hasAnyAccount()).toBe(false)
    await signUp(auth, 'first@example.com')
    expect(await hasAnyAccount()).toBe(true)
  })
})
