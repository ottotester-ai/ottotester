/**
 * A saved login's roles against a real database.
 *
 * The schema gained a `roles` list beside the old single `role`. Mongoose
 * decides what a write keeps and what a read returns, so this stores each
 * shape for real: an old login with one role, a login with no role, and a
 * login saved with a list. Each is read back through the repository the
 * rest of the server uses, and matched by role name.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

// A key for this install, so a password saved under another key fails to
// decrypt the way it does on a real install.
process.env.MASTER_KEY = Buffer.alloc(32, 'k').toString('base64')

const TEST_DB = 'ottotester-credential-roles-integration'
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

const VARIANT = 'variant-roles'
const steps = [{ name: 'default', method: 'basic', username: 'u', password: 'p' }]

let TestData: typeof import('@server/db/models/TestData.js').TestData
let toStoredCredential: typeof import('@server/db/models/TestData.js').toStoredCredential
let normalizeCredential: typeof import('@server/db/models/TestData.js').normalizeCredential
let getCredentials: typeof import('../credentialsRepository.js').getCredentials
let findCredentialByRole: typeof import('../credentialsRepository.js').findCredentialByRole
let getCredentialSecretValues: typeof import('../credentialsRepository.js').getCredentialSecretValues
let getCredentialsEachRead: typeof import('../credentialsRepository.js').getCredentialsEachRead
let repo: typeof import('../credentialsRepository.js')

beforeAll(async () => {
  if (!mongoReachable) return
  await mongoose.connection.db!.dropDatabase()
  ;({ TestData, toStoredCredential, normalizeCredential } = await import('@server/db/models/TestData.js'))
  repo = await import('../credentialsRepository.js')
  ;({ getCredentials, findCredentialByRole, getCredentialSecretValues, getCredentialsEachRead } = repo)
})

afterAll(async () => {
  if (mongoReachable) {
    await mongoose.connection.db!.dropDatabase()
    await mongoose.disconnect()
  }
})

beforeEach(async () => {
  if (!mongoReachable) return
  await TestData.deleteMany({})
  // A variant's logins count only in the variant's own workspace, so the
  // variant exists, in the logins' workspace.
  await mongoose.connection.db!.collection('variants').deleteMany({})
  await mongoose.connection.db!.collection('variants').insertOne({ _id: VARIANT as never, workspaceId: 'ws-1' })
})

describe.skipIf(!mongoReachable)('saved logins and their roles', () => {
  it('reads a login saved before lists, with one role, as a list of one, and finds it by that role', async () => {
    // Written straight to the collection, as an old version left it.
    await TestData.collection.insertOne({
      _id: VARIANT as never,
      workspaceId: 'ws-1',
      credentials: [{ id: 'old', role: 'Applicant', key: 'Applicant', steps }],
    })
    expect((await getCredentials(VARIANT))[0]!.roles).toEqual(['Applicant'])
    expect((await findCredentialByRole(VARIANT, ' applicant '))?.id).toBe('old')
  })

  it('reads a login with no role as having none, and matches nothing', async () => {
    await TestData.collection.insertOne({
      _id: VARIANT as never,
      workspaceId: 'ws-1',
      credentials: [{ id: 'none', steps }],
    })
    expect((await getCredentials(VARIANT))[0]!.roles).toEqual([])
    expect(await findCredentialByRole(VARIANT, 'Applicant')).toBeNull()
  })

  it('stores a list and the first role through the model, and finds the login by any of its roles', async () => {
    const login = normalizeCredential({ id: 'shared', roles: ['Workspace Admin', 'Workspace Member'], key: 'Workspace Admin', steps })
    await TestData.updateOne(
      { _id: VARIANT },
      { $set: { credentials: [toStoredCredential(login)] }, $setOnInsert: { workspaceId: 'ws-1' } },
      { upsert: true },
    )
    const raw = await TestData.collection.findOne({ _id: VARIANT as never })
    expect(raw!.credentials[0]).toMatchObject({ roles: ['Workspace Admin', 'Workspace Member'], role: 'Workspace Admin' })

    expect((await findCredentialByRole(VARIANT, 'workspace admin'))?.id).toBe('shared')
    expect((await findCredentialByRole(VARIANT, 'Workspace Member'))?.id).toBe('shared')
  })

  it('reads a list back the same after an old single role was replaced by a save', async () => {
    await TestData.collection.insertOne({
      _id: VARIANT as never,
      workspaceId: 'ws-1',
      credentials: [{ id: 'old', role: 'Applicant', key: 'Applicant', steps }],
    })
    const [before] = await getCredentials(VARIANT)
    const edited = { ...before!, roles: ['Applicant', 'Reviewer'] }
    await TestData.updateOne({ _id: VARIANT }, { $set: { credentials: [toStoredCredential(edited)] } })
    expect((await getCredentials(VARIANT))[0]!.roles).toEqual(['Applicant', 'Reviewer'])
  })
})

describe.skipIf(!mongoReachable)('the secrets saved sign-ins hold', () => {
  it('reads every password, token, one-time-code secret and client secret back as saved, longest first, and no user name', async () => {
    const login = normalizeCredential({
      id: 'mfa',
      roles: ['Admin'],
      key: 'Admin',
      steps: [
        { name: 'one', method: 'basic', username: 'Admin', password: 'hunter2-saved' },
        { name: 'two', method: 'basic', username: 'Admin', token: 'tok-1234567890', totpSecret: 'JBSWY3DPEHPK3PXP', clientSecret: 'client-secret-value-1' },
      ],
    })
    await TestData.updateOne(
      { _id: VARIANT },
      { $set: { credentials: [toStoredCredential(login)] }, $setOnInsert: { workspaceId: 'ws-1' } },
      { upsert: true },
    )
    expect(await getCredentialSecretValues(VARIANT)).toEqual(['client-secret-value-1', 'JBSWY3DPEHPK3PXP', 'tok-1234567890', 'hunter2-saved'])
  })

  it("reads each login on its own for an export, and names one it can't decrypt", async () => {
    // A password encrypted under some other key: it fails to decrypt here.
    const foreign = 'enc:v1:' + Buffer.alloc(48, 7).toString('base64')
    await TestData.collection.insertOne({
      _id: VARIANT as never,
      workspaceId: 'ws-1',
      credentials: [
        { id: 'good', roles: ['Admin'], key: 'Admin', steps },
        { id: 'bad', label: 'Shopper', roles: ['Shopper'], key: 'Shopper', steps: [{ name: 'default', method: 'basic', username: 'u', password: foreign }] },
      ],
    })
    const { credentials, unreadable } = await getCredentialsEachRead(VARIANT)
    expect(credentials.map(c => c.id)).toEqual(['good'])
    expect(unreadable).toEqual(['Shopper'])
    await expect(getCredentials(VARIANT)).rejects.toThrow('decrypt failed')
    // The logins it could read still give their secrets, while the masking
    // read, which must have every login's, still refuses.
    expect(repo.credentialSecretValues(credentials)).toEqual(['p'])
    await expect(getCredentialSecretValues(VARIANT)).rejects.toThrow('decrypt failed')
  })

  it('reads none for a variant with no saved sign-ins', async () => {
    expect(await getCredentialSecretValues('variant-with-nothing')).toEqual([])
  })
})

describe.skipIf(!mongoReachable)('copying logins as a plan, then an apply', () => {
  const TARGET = 'variant-copy-target'
  const shopper = (id: string, roles: string[]) => ({
    id, roles, role: roles[0], key: roles[0], steps: [{ name: 'default', method: 'basic', username: 'u', password: 'pw-' + id }],
  })

  beforeEach(async () => {
    if (!mongoReachable) return
    await mongoose.connection.db!.collection('variants').insertOne({ _id: TARGET as never, workspaceId: 'ws-1' })
  })

  it('plans without writing, and the apply saves what was planned', async () => {
    const plan = await repo.planLoginCopy({ workspaceId: 'ws-1', targetVariantId: TARGET, sourceLogins: [shopper('l-1', ['Shopper'])] })
    expect(plan.addedIds).toEqual(['l-1'])
    expect(await TestData.findById(TARGET).lean()).toBeNull()

    expect(await repo.applyLoginCopy(plan)).toBe(true)
    expect((await getCredentials(TARGET)).map(c => [c.id, c.roles])).toEqual([['l-1', ['Shopper']]])
  })

  it('refuses to apply when the target\'s logins changed since the plan, writing nothing', async () => {
    await TestData.collection.insertOne({ _id: TARGET as never, workspaceId: 'ws-1', credentials: [shopper('t-1', ['Admin'])] })
    const plan = await repo.planLoginCopy({ workspaceId: 'ws-1', targetVariantId: TARGET, sourceLogins: [shopper('l-1', ['Shopper'])] })
    await TestData.collection.updateOne({ _id: TARGET as never }, { $set: { 'credentials.0.label': 'Edited meanwhile' } })

    expect(await repo.applyLoginCopy(plan)).toBe(false)
    expect((await getCredentials(TARGET)).map(c => c.id)).toEqual(['t-1'])
  })

  it('keeping the target\'s logins, adds a role it lacks as a login of its own, with a new id kept across plans', async () => {
    // The target holds a login with the source login's id, for one of its roles.
    await TestData.collection.insertOne({ _id: TARGET as never, workspaceId: 'ws-1', credentials: [shopper('l-1', ['Shopper'])] })
    const before = await TestData.collection.findOne({ _id: TARGET as never })
    const newIds = new Map<string, string>()
    const input = { workspaceId: 'ws-1', targetVariantId: TARGET, sourceLogins: [shopper('l-1', ['Shopper', 'Buyer'])], keepTargetLogins: true, newIds }

    const plan = await repo.planLoginCopy(input)
    const [added] = plan.addedIds
    expect(added).not.toBe('l-1')
    expect(plan.copies).toEqual([{ id: added, kind: 'added', copiedRoles: ['Buyer'], keptRoles: ['Shopper'] }])
    // Planned again, the login keeps the id already chosen for it.
    expect((await repo.planLoginCopy(input)).addedIds).toEqual([added])

    expect(await repo.applyLoginCopy(plan)).toBe(true)
    const after = await TestData.collection.findOne({ _id: TARGET as never })
    expect(after!.credentials[0]).toEqual(before!.credentials[0])
    expect((await getCredentials(TARGET)).map(c => [c.id, c.roles])).toEqual([['l-1', ['Shopper']], [added, ['Buyer']]])
  })

  it('without keeping, adds the role to the target login with the same id, as an import of Test Data does', async () => {
    await TestData.collection.insertOne({ _id: TARGET as never, workspaceId: 'ws-1', credentials: [shopper('l-1', ['Shopper'])] })
    const plan = await repo.planLoginCopy({ workspaceId: 'ws-1', targetVariantId: TARGET, sourceLogins: [shopper('l-1', ['Shopper', 'Buyer'])] })
    expect(plan.addedIds).toEqual([])
    expect(plan.copies).toEqual([{ id: 'l-1', kind: 'rolesAdded', copiedRoles: ['Buyer'], keptRoles: ['Shopper'] }])
  })

  it('names logins by id without decrypting, and removes them by id', async () => {
    const foreign = 'enc:v1:' + Buffer.alloc(48, 7).toString('base64')
    await TestData.collection.insertOne({
      _id: TARGET as never,
      workspaceId: 'ws-1',
      credentials: [shopper('t-1', ['Admin']), { id: 'l-1', roles: ['Shopper'], key: 'Shopper', steps: [{ name: 'default', method: 'basic', username: 'u', password: foreign }] }],
    })
    expect(await repo.findLoginNamesByIds('ws-1', TARGET, ['l-1', 'gone'])).toEqual([{ id: 'l-1', key: 'Shopper', roles: ['Shopper'] }])

    await repo.removeLogins('ws-1', TARGET, ['l-1'])
    expect((await getCredentials(TARGET)).map(c => c.id)).toEqual(['t-1'])
  })
})
