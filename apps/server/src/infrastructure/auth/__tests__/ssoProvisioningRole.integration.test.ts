/**
 * A member row can carry one of OUR roles, not just Better Auth's own
 * two (prompted by the 1.6 to 1.7 upgrade).
 *
 * **What can go wrong.** The SSO plugin types its provisioning role as
 * Better Auth's built-in `member | admin`. We hand it `reviewer`, one
 * of the roles the organization plugin registers, through a cast in
 * `betterAuth.ts`. That works only because the value is written
 * straight into the member row without being checked against the
 * built-in pair. If a future version starts validating, every person
 * arriving through their company's identity provider lands with the
 * wrong access, and a cast cannot fail at runtime to tell us.
 *
 * **Why real Mongo and the real factory.** The concern is what gets
 * persisted. A mocked model cannot reject a value, so a mocked version
 * of this test would pass no matter what the library did. This builds
 * the real `createBetterAuth()` instance, so the organization plugin's
 * role set is registered exactly as it is in production, and writes
 * through Better Auth's own adapter rather than through Mongoose.
 *
 * **The write here is the same call the plugin makes.** Its
 * `assignOrganization` does
 * `adapter.create({ model: 'member', data: { organizationId, userId,
 * role, createdAt } })`, and this mirrors that shape so a change to the
 * model's schema, the adapter, or the field handling fails here.
 *
 * **What this does NOT cover, deliberately.** It does not drive a
 * sign-in through the SSO plugin's own provisioning function, so
 * validation added *inside* that function rather than at the
 * persistence layer would still slip past. That needs a mock identity
 * provider and is the remaining half of the work. This covers the half the
 * dependency upgrade actually put at risk, which is whether the stored
 * shape still accepts our role.
 *
 * Mirrors the sibling harness: skip when Mongo (dev port 27018) is
 * unreachable; isolated database dropped around the run.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createBetterAuth } from '@server/infrastructure/auth/betterAuth.js'

const TEST_DB = 'ottotester-sso-provisioning-role-integration'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

/**
 * The role we actually configure for a first-time SSO sign-in. Kept as a
 * literal rather than imported from the auth setup: if someone changes
 * the configured role, this test should fail and make them think about
 * it, not silently follow them to the new value.
 */
const OUR_ROLE = 'reviewer'

/** Better Auth's own default, as a control. */
const THEIR_ROLE = 'member'

const ENV_KEYS = [
  'BETTER_AUTH_SECRET',
  'BETTER_AUTH_URL',
  'DISABLE_EMAIL_VERIFICATION',
  'NODE_ENV',
  'CORS_ORIGINS',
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
  console.warn(`[ssoProvisioningRole.integration] Mongo not reachable at ${TEST_URI} — skipping`)
}

type MemberRow = { id?: string; role?: string; organizationId?: string; userId?: string }
type Adapter = {
  create: (args: { model: string; data: Record<string, unknown> }) => Promise<MemberRow>
  findOne: (args: {
    model: string
    where: { field: string; value: unknown }[]
  }) => Promise<MemberRow | null>
}

let adapter: Adapter

beforeAll(async () => {
  if (!mongoReachable) return

  for (const k of ENV_KEYS) originalEnv[k] = process.env[k]

  // Throwaway secrets for this scope only. Don't read .env — tests are
  // hermetic.
  process.env.BETTER_AUTH_SECRET = Buffer.alloc(32, 'x').toString('base64')
  process.env.BETTER_AUTH_URL = 'http://localhost:0'
  process.env.DISABLE_EMAIL_VERIFICATION = 'true'
  process.env.NODE_ENV = 'development'
  process.env.CORS_ORIGINS = 'http://localhost:8090'

  await mongoose.connection.db!.dropDatabase()

  const auth = createBetterAuth()
  const ctx = (await auth.$context) as unknown as { adapter: Adapter }
  adapter = ctx.adapter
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

async function writeMember(userId: string, role: string): Promise<MemberRow> {
  return adapter.create({
    model: 'member',
    data: {
      organizationId: 'org-acme',
      userId,
      role,
      createdAt: new Date(),
    },
  })
}

describe.skipIf(!mongoReachable)('a member row keeps the role we wrote', () => {
  it(`stores '${OUR_ROLE}' unchanged, rather than coercing it to '${THEIR_ROLE}'`, async () => {
    const created = await writeMember('user-sso-arrival', OUR_ROLE)
    expect(created.role).toBe(OUR_ROLE)

    // Read it back rather than trusting the value the write returned.
    // A library that coerces on read, or a field mapping that quietly
    // drops the column, would pass the first assertion and fail here.
    const readBack = await adapter.findOne({
      model: 'member',
      where: [{ field: 'userId', value: 'user-sso-arrival' }],
    })
    expect(readBack?.role).toBe(OUR_ROLE)
  })

  it(`still stores '${THEIR_ROLE}', so a failure above is about the role and not the write`, async () => {
    const created = await writeMember('user-builtin-role', THEIR_ROLE)
    expect(created.role).toBe(THEIR_ROLE)

    const readBack = await adapter.findOne({
      model: 'member',
      where: [{ field: 'userId', value: 'user-builtin-role' }],
    })
    expect(readBack?.role).toBe(THEIR_ROLE)
  })
})
