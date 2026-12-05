/**
 * Real-Mongoose integration test for the case-insensitive role join:
 * the FULL chain the bug broke.
 *
 * The planner (an LLM) regenerates the role string rather than copying it,
 * so it emits `applicant` for a saved `Applicant`. Before the fix, the
 * authoring lookups compared case-sensitively and the join silently missed:
 * the sign-in resolver refused and the test → fixture dependency was
 * dropped, even though the runtime login would have worked. This drives the
 * real models + repositories + the runtime fill handler against a real Mongo
 * and asserts every acceptance invariant:
 *
 *   1. credential display `Applicant` is found by `applicant` / `APPLICANT`
 *      / ` Applicant ` (findCredentialByRole),
 *   2. fixture display `Applicant` is found by `applicant` and the display
 *      casing is preserved (findFixturePlanByRole),
 *   3. a test tagged `applicant` persists a dependency on that fixture,
 *   4. the runtime fill path resolves the same credential case-insensitively
 *      (no further normalization change), and
 *   5. app-layer dedup keeps a single AUTH fixture per role across case
 *      variants, and a state fixture may share that role without collision —
 *      the role lookup still returns the sign-in fixture.
 *
 * Skip-when-unreachable: probe Mongo at the dev port (27018) at file load;
 * CI brings the container up, host-side runs without Mongo skip cleanly.
 * Mirrors the sibling migration integration tests.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// caseRepository pulls in the git canonical-sync + models index; neither is
// exercised by the lookups under test, so stub them (mirrors the mocked
// fixture-upsert sibling). TestCase/TestData models stay REAL (imported
// directly from their own modules).
vi.mock('@server/db/models/index.js', () => ({ Application: {} }))
vi.mock('@server/infrastructure/git/appRepo.js', () => ({
  removeCanonicalFromMain: vi.fn(),
  upsertCanonicalOnMain: vi.fn(),
}))

const TEST_DB = 'ottotester-role-ci-join-integration-test'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500, autoIndex: false })
    return true
  } catch {
    try { await mongoose.disconnect() } catch { /* ignore */ }
    return false
  }
}

const mongoReachable = await probeMongo()

const WS = 'ws-1'
const APP = 'app-1'
const PLAN = 'plan-1'
const VARIANT = 'variant-1'

// Lazily bound after connect (model registration happens post-connect).
let TestCase: typeof import('@server/db/models/TestCase.js').TestCase
let TestData: typeof import('@server/db/models/TestData.js').TestData
let testCaseRepo: typeof import('../caseRepository.js').testCaseRepo
let findCredentialByRole: typeof import('@server/domain/credentials/credentialsRepository.js').findCredentialByRole
let fillLoginStep: typeof import('@server/infrastructure/auth/fillLoginStep.js').fillLoginStep

beforeAll(async () => {
  if (!mongoReachable) return
  await mongoose.connection.db!.dropDatabase()
  ;({ TestCase } = await import('@server/db/models/TestCase.js'))
  ;({ TestData } = await import('@server/db/models/TestData.js'))
  ;({ testCaseRepo } = await import('../caseRepository.js'))
  ;({ findCredentialByRole } = await import('@server/domain/credentials/credentialsRepository.js'))
  ;({ fillLoginStep } = await import('@server/infrastructure/auth/fillLoginStep.js'))
  // Build the schema indexes (incl. the case-insensitive role index
  // and the unique state-fixture index) so the reads run against the real
  // index/collation setup the app uses.
  await TestCase.createIndexes()
})

afterAll(async () => {
  if (mongoReachable) {
    await mongoose.connection.db!.dropDatabase()
    await mongoose.disconnect()
  }
})

beforeEach(async () => {
  if (!mongoReachable) return
  await TestCase.deleteMany({})
  await TestData.deleteMany({})
  // The variant, in the logins' workspace: a login record counts only in
  // its variant's own workspace.
  await mongoose.connection.db!.collection('variants').deleteMany({})
  await mongoose.connection.db!.collection('variants').insertOne({ _id: VARIANT as never, workspaceId: WS })
})

/** Seed a variant credential with the given DISPLAY role. */
async function seedCredential(displayRole: string): Promise<void> {
  await TestData.create({
    _id: VARIANT,
    workspaceId: WS,
    credentials: [
      {
        id: 'cred-1',
        role: displayRole,
        steps: [{ name: 'default', method: 'basic', username: 'user1', password: 'pass1' }],
      },
    ],
  })
}

/** Seed a fixture plan with the given DISPLAY role. */
async function seedFixturePlan(displayRole: string) {
  return testCaseRepo.create({
    workspaceId: WS,
    planId: PLAN,
    applicationId: APP,
    variantId: VARIANT,
    name: `Login as ${displayRole}`,
    role: displayRole,
    type: 'fixture',
    file: 'tests/_fixtures/applicant.setup.ts',
  })
}

describe.skipIf(!mongoReachable)('case-insensitive role join', () => {
  it('finds a `Applicant` credential when the reference is lower/upper/spaced', async () => {
    await seedCredential('Applicant')
    for (const ref of ['applicant', 'APPLICANT', ' Applicant ']) {
      const cred = await findCredentialByRole(VARIANT, ref)
      expect(cred, `reference ${JSON.stringify(ref)}`).not.toBeNull()
      // Display casing preserved — never rewritten to lowercase.
      expect(cred!.roles).toEqual(['Applicant'])
    }
  })

  it('finds a `Applicant` fixture plan when the planner emits `applicant`', async () => {
    const fx = await seedFixturePlan('Applicant')
    const found = await testCaseRepo.findFixturePlanByRole(VARIANT, 'applicant')
    expect(found).not.toBeNull()
    expect(found!._id).toBe(fx._id)
    expect(found!.role).toBe('Applicant') // display casing preserved
    // surrounding whitespace + case together still resolve
    const spaced = await testCaseRepo.findFixturePlanByRole(VARIANT, '  APPLICANT  ')
    expect(spaced!._id).toBe(fx._id)
  })

  it('persists a test → fixture dependency when the tag differs in case', async () => {
    const fx = await seedFixturePlan('Applicant')
    // Planner path: look the fixture up by the regenerated lowercase tag,
    // then wire the dependency.
    const resolved = await testCaseRepo.findFixturePlanByRole(VARIANT, 'applicant')
    const dependent = await testCaseRepo.create({
      workspaceId: WS,
      planId: PLAN,
      applicationId: APP,
      variantId: VARIANT,
      name: 'Applicant can submit an application',
      role: 'Applicant',
      type: 'test',
      dependencies: [resolved!._id],
      file: 'tests/applicant/submit.spec.ts',
    })
    const reread = await testCaseRepo.findById(dependent._id)
    expect(reread!.dependencies).toContain(fx._id)
  })

  it('runtime fill resolves the credential case-insensitively (no extra normalization)', async () => {
    await seedCredential('Applicant')
    const mcp = {
      callTool: vi.fn(async () => ({
        isError: false,
        content: '### Result\n{"url":"https://app/home","title":"Home","startUrl":"https://app/login"}',
      })),
    }
    const res = await fillLoginStep({
      // Type-only PlaywrightMcpClient — the stub supplies just callTool.
      mcp: mcp as unknown as Parameters<typeof fillLoginStep>[0]['mcp'],
      variantId: VARIANT,
      role: 'applicant', // planner-cased reference vs stored `Applicant`
      selectors: { username: '#u', password: '#p' },
      // The read the sign-in tools pass in.
      findLogin: findCredentialByRole,
    })
    expect(res.error).toBeUndefined()
    expect(res.ok).toBe(true)
  })

  it('keeps ONE auth fixture per role across case variants (app-layer dedup)', async () => {
    const fx = await seedFixturePlan('Applicant')
    // The upsert path is the enforcement point: a second capture under the
    // planner's lowercase spelling must UPDATE the existing `Applicant`
    // fixture, never create a second row.
    const upserted = await testCaseRepo.upsertFixturePlanByRole({
      workspaceId: WS,
      planId: PLAN,
      applicationId: APP,
      variantId: VARIANT,
      name: 'Login as applicant',
      role: 'applicant',
      type: 'fixture',
      file: 'tests/_fixtures/applicant.setup.ts',
    })
    expect(upserted._id).toBe(fx._id)
    const authFixtures = await TestCase.countDocuments({
      variantId: VARIANT,
      type: 'fixture',
      stateId: { $exists: false },
    })
    expect(authFixtures).toBe(1)
  })

  it('lets a STATE fixture share a role with the sign-in fixture', async () => {
    // Regression: a state fixture "runs AS" a role (it is identified by
    // stateId, not role), so it legitimately coexists with the sign-in
    // fixture for the same role. An earlier partial-UNIQUE role index
    // collided the two — it failed to build on a real DB that had both.
    const auth = await seedFixturePlan('Admin')
    const state = await testCaseRepo.create({
      workspaceId: WS,
      planId: PLAN,
      applicationId: APP,
      variantId: VARIANT,
      name: 'State fixture: a leave request is pending approval',
      role: 'Admin', // runs as Admin
      stateId: 'leave:pending',
      type: 'fixture',
      file: 'tests/_fixtures/leave-pending.spec.ts',
    })
    expect(state._id).not.toBe(auth._id)
    // The role lookup must return the SIGN-IN fixture, never the state one.
    const found = await testCaseRepo.findFixturePlanByRole(VARIANT, 'admin')
    expect(found!._id).toBe(auth._id)
    expect(found!.stateId).toBeUndefined()
  })

  it('leaves an exact case-match setup untouched (regression guard)', async () => {
    const fx = await seedFixturePlan('Admin')
    const found = await testCaseRepo.findFixturePlanByRole(VARIANT, 'Admin')
    expect(found!._id).toBe(fx._id)
    expect(found!.role).toBe('Admin')
  })
})
