/**
 * Write-back precedence for a discovered sign-in entry, against REAL
 * Mongoose.
 *
 * Mocked models cannot exercise this: the precedence lives in the update's own
 * query document — an `$elemMatch` that the credential still exists, plus an
 * `$expr` that the slot is ours to write — and in `arrayFilters`. A mock would
 * happily "write" whatever the test asked for and prove nothing about the
 * guard. That is not hypothetical: the guard was previously a single
 * `$elemMatch` with dotted `steps.0.*` paths, which matched even when a value
 * was present, so the "never overwrite" rule was unenforced for as long as
 * only a mocked test covered it.
 *
 * The rules under test:
 *   - empty slot            -> written, stamped `'discovered'`
 *   - previously discovered -> overwritten (we own it)
 *   - operator-typed        -> never overwritten
 *   - unknown source        -> never overwritten (absence is not proof we
 *                              wrote it, and guessing wrong destroys a
 *                              customer's deliberate configuration)
 *   - refused AND different -> recorded as a suggestion, so the
 *                              operator can be shown a working address
 *                              instead of being left with a broken one
 *   - refused AND identical -> nothing to suggest
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'
import { TestData } from '@server/db/models/TestData.js'
import { persistDiscoveredCredentialLoginUrl } from '@server/domain/credentials/credentialsRepository.js'

const TEST_DB = 'ottotester-discovered-loginurl-integration'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500 })
    return true
  } catch {
    try { await mongoose.disconnect() } catch { /* ignore */ }
    return false
  }
}
const mongoReachable = await probeMongo()
if (!mongoReachable) {
  // eslint-disable-next-line no-console
  console.warn(`[persistDiscoveredLoginUrl.integration] Mongo not reachable at ${TEST_URI} — skipping`)
}

const VARIANT = 'v-1914'
const FOUND = 'https://app.example.gov/api/auth/login'

async function seed(step: Record<string, unknown>): Promise<void> {
  await TestData.deleteMany({ _id: VARIANT })
  // The variant, in the logins' workspace: a login record counts only in
  // its variant's own workspace.
  await mongoose.connection.db!.collection('variants').updateOne(
    { _id: VARIANT as never },
    { $set: { workspaceId: 'ws-1' } },
    { upsert: true },
  )
  await TestData.create({
    _id: VARIANT,
    workspaceId: 'ws-1',
    credentials: [{ id: 'cred-1', role: 'grantee', label: 'Grantee', steps: [{ name: 'step-1', method: 'basic', ...step }] }],
  })
}

async function readStep(): Promise<Record<string, unknown>> {
  const doc = await TestData.findById(VARIANT).lean<{ credentials: { steps: Record<string, unknown>[] }[] }>()
  return doc!.credentials[0].steps[0]
}

describe.skipIf(!mongoReachable)('persistDiscoveredCredentialLoginUrl — precedence', () => {
  beforeAll(async () => { await mongoose.connection.db!.dropDatabase() })
  afterAll(async () => { try { await mongoose.disconnect() } catch { /* ignore */ } })
  beforeEach(async () => { await TestData.deleteMany({}) })

  it('writes into an empty slot and stamps it as discovered', async () => {
    await seed({})
    expect(await persistDiscoveredCredentialLoginUrl(VARIANT, 'grantee', FOUND)).toBe('written')
    const step = await readStep()
    expect(step.loginUrl).toBe(FOUND)
    expect(step.loginUrlSource).toBe('discovered')
  })

  it('overwrites a value it wrote itself', async () => {
    await seed({ loginUrl: 'https://app.example.gov/old', loginUrlSource: 'discovered' })
    expect(await persistDiscoveredCredentialLoginUrl(VARIANT, 'grantee', FOUND)).toBe('written')
    expect((await readStep()).loginUrl).toBe(FOUND)
  })

  it('never overwrites an operator-typed value, and suggests instead', async () => {
    await seed({ loginUrl: 'https://app.example.gov/typed', loginUrlSource: 'operator' })
    expect(await persistDiscoveredCredentialLoginUrl(VARIANT, 'grantee', FOUND)).toBe('suggested')
    const step = await readStep()
    expect(step.loginUrl).toBe('https://app.example.gov/typed')
    expect(step.suggestedLoginUrl).toBe(FOUND)
    expect(step.suggestedLoginUrlAt).toBeInstanceOf(Date)
  })

  it('never overwrites a value with no recorded source, and suggests instead', async () => {
    // The real failing case: an address nobody can prove was deliberate,
    // which is nonetheless left in charge — so the suggestion is the only
    // way the operator learns a working address exists.
    await seed({ loginUrl: 'https://app.example.gov/' })
    expect(await persistDiscoveredCredentialLoginUrl(VARIANT, 'grantee', FOUND)).toBe('suggested')
    const step = await readStep()
    expect(step.loginUrl).toBe('https://app.example.gov/')
    expect(step.suggestedLoginUrl).toBe(FOUND)
  })

  it('has nothing to suggest when the saved value already matches', async () => {
    await seed({ loginUrl: FOUND, loginUrlSource: 'operator' })
    expect(await persistDiscoveredCredentialLoginUrl(VARIANT, 'grantee', FOUND)).toBe('skipped-operator')
    expect((await readStep()).suggestedLoginUrl).toBeUndefined()
  })

  it('reports when there is no credential for the role', async () => {
    await seed({})
    expect(await persistDiscoveredCredentialLoginUrl(VARIANT, 'nobody', FOUND)).toBe('skipped-no-credential')
  })

  it('reports no credential when the credential list is emptied', async () => {
    // Honest scope: this exercises the read short-circuit, not the race it is
    // adjacent to. The genuine hazard — the credential vanishing BETWEEN the
    // read and the write — cannot be staged from here without mocking the
    // driver, and is covered structurally instead: the update filter requires
    // the credential element to exist, so a vanished credential matches
    // nothing rather than matching the document and no-op-writing while
    // `matchedCount` reports success.
    await seed({})
    await TestData.updateOne({ _id: VARIANT }, { $set: { credentials: [] } })
    expect(await persistDiscoveredCredentialLoginUrl(VARIANT, 'grantee', FOUND)).toBe('skipped-no-credential')
  })
})
