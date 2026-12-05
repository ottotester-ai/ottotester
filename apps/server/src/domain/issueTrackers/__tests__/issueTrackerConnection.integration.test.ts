/**
 * Integration test for the `IssueTrackerConnection` schema + repository.
 * Exercises REAL Mongoose so the schema-level
 * guarantees actually fire — Mongoose validators/indexes/setters don't
 * run against a mock:
 *   - the secret is encrypted at rest (never persisted as plaintext),
 *   - the decrypt seam round-trips it,
 *   - `(workspaceId, provider)` is unique,
 *   - reads are workspace-scoped,
 *   - the repo write path re-encrypts on update.
 *
 * Mirrors the phase5/phase8/provision harness: set a test `MASTER_KEY`,
 * probe Mongo on the dev port (27018), skip cleanly if unreachable,
 * isolated DB dropped around the run.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  IssueTrackerConnection,
  decryptIssueTrackerConnectionSecret,
} from '@server/db/models/IssueTrackerConnection.js'
import * as repo from '@server/domain/issueTrackers/index.js'

// Encryption needs a 32-byte key. Don't clobber one another integration
// file already set — the crypto module caches the key on first use, so
// any valid key gives a consistent encrypt/decrypt round-trip here.
if (!process.env.MASTER_KEY) {
  process.env.MASTER_KEY = Buffer.alloc(32, 'k').toString('base64')
}

const TEST_DB = 'ottotester-issue-tracker-connection-integration'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

let reachable = false
try {
  await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500 })
  reachable = true
} catch {
  try {
    await mongoose.disconnect()
  } catch {
    /* ignore */
  }
  // eslint-disable-next-line no-console
  console.warn(`[issueTrackerConnection.integration] Mongo not reachable at ${TEST_URI} — skipping`)
}

const WS = 'ws-itc-1'
const PROVIDER_CFG = { baseUrl: 'https://acme.atlassian.net', email: 'ci@acme.com' }
const TOKEN = 'super-secret-jira-token-123'

const d = reachable ? describe : describe.skip

d('IssueTrackerConnection (integration)', () => {
  beforeAll(async () => {
    // Ensure the unique compound index exists before the uniqueness test.
    await IssueTrackerConnection.syncIndexes()
  })

  afterAll(async () => {
    await mongoose.connection.dropDatabase().catch(() => {})
    await mongoose.disconnect().catch(() => {})
  })

  it('creates, encrypts the secret at rest, and round-trips it via the decrypt seam', async () => {
    const created = await repo.create({
      workspaceId: WS,
      provider: 'jira',
      secret: TOKEN,
      providerConfig: PROVIDER_CFG,
    })

    // Read the RAW stored value — no getter decrypts it.
    const raw = await IssueTrackerConnection.findById(created._id).lean<{ secret: string; providerConfig: unknown }>()
    expect(raw).not.toBeNull()
    expect(raw!.secret.startsWith('enc:v1:')).toBe(true) // encrypted envelope
    expect(raw!.secret).not.toContain(TOKEN) // plaintext never persisted
    expect(raw!.providerConfig).toEqual(PROVIDER_CFG) // non-secret config is plain

    // The sanctioned decrypt seam returns the original plaintext.
    expect(decryptIssueTrackerConnectionSecret(raw!.secret)).toBe(TOKEN)
  })

  it('enforces one connection per (workspace, provider)', async () => {
    await expect(
      repo.create({ workspaceId: WS, provider: 'jira', secret: 'another', providerConfig: PROVIDER_CFG }),
    ).rejects.toThrow(/duplicate key|E11000/i)
  })

  it('scopes reads to the workspace', async () => {
    const found = await repo.findOneByWorkspaceAndProvider(WS, 'jira')
    expect(found).not.toBeNull()
    // Same id, wrong workspace → not found.
    expect(await repo.findOneByIdInWorkspace(found!._id, 'some-other-workspace')).toBeNull()
    // Right workspace → found.
    expect(await repo.findOneByIdInWorkspace(found!._id, WS)).not.toBeNull()
  })

  it('re-encrypts on update (repo write path fires the setter)', async () => {
    const conn = await repo.findOneByWorkspaceAndProvider(WS, 'jira')
    const updated = await repo.updateOneByIdInWorkspace(conn!._id, WS, { secret: 'rotated-token-456' })
    expect(updated).not.toBeNull()
    const raw = await IssueTrackerConnection.findById(conn!._id).lean<{ secret: string }>()
    expect(raw!.secret.startsWith('enc:v1:')).toBe(true)
    expect(decryptIssueTrackerConnectionSecret(raw!.secret)).toBe('rotated-token-456')
  })

  it('stamps lastValidatedAt and hard-deletes scoped to the workspace', async () => {
    const conn = await repo.findOneByWorkspaceAndProvider(WS, 'jira')
    const when = new Date('2026-07-22T12:00:00.000Z')
    await repo.stampValidated(conn!._id, WS, when)
    const after = await repo.findOneByIdInWorkspace(conn!._id, WS)
    expect(after!.lastValidatedAt?.toISOString()).toBe(when.toISOString())

    // Wrong workspace can't delete; right workspace can; second delete is a no-op.
    expect(await repo.deleteOneByIdInWorkspace(conn!._id, 'other-ws')).toBe(false)
    expect(await repo.deleteOneByIdInWorkspace(conn!._id, WS)).toBe(true)
    expect(await repo.deleteOneByIdInWorkspace(conn!._id, WS)).toBe(false)
  })

  it('saves a personal-token connection encrypted, then moving it to the app install deletes the token', async () => {
    const created = await repo.create({
      workspaceId: WS,
      provider: 'github',
      secret: 'ghp_personal_token',
      providerConfig: { account: 'mlee' },
      signIn: 'token',
    })
    const raw = await IssueTrackerConnection.findById(created._id).lean<{ secret: string; signIn: string }>()
    expect(raw!.signIn).toBe('token')
    expect(raw!.secret.startsWith('enc:v1:')).toBe(true)
    expect(raw!.secret).not.toContain('ghp_personal_token')
    const view = repo.toRedactedView(created)
    expect(view).toMatchObject({ signIn: 'token', hasSecret: true, providerConfig: { account: 'mlee' } })
    expect(JSON.stringify(view)).not.toContain('ghp_personal_token')

    const moved = await repo.updateOneByIdInWorkspace(created._id, WS, {
      signIn: 'app', clearSecret: true, providerConfig: { account: 'acme' },
    })
    expect(moved!._id).toBe(created._id)
    const after = await IssueTrackerConnection.findById(created._id).lean<Record<string, unknown>>()
    expect(after).not.toHaveProperty('secret')
    expect(after).toMatchObject({ signIn: 'app', providerConfig: { account: 'acme' } })
    expect(repo.toRedactedView(moved!)).toMatchObject({ signIn: 'app', hasSecret: false })
  })

  it('a token replacement that lands after a switch to the app install is refused, and the token stays deleted', async () => {
    const ws = 'ws-itc-race'
    const created = await repo.create({ workspaceId: ws, provider: 'github', secret: 'ghp_old', providerConfig: { account: 'mlee' }, signIn: 'token' })
    // A replacement that matches still writes, encrypted.
    await repo.updateOneByIdInWorkspace(created._id, ws, { secret: 'ghp_new', onlyIfSignIn: 'token' })
    const rotated = await IssueTrackerConnection.findById(created._id).lean<{ secret: string }>()
    expect(decryptIssueTrackerConnectionSecret(rotated!.secret)).toBe('ghp_new')
    // Both read the connection as 'token'. The switch writes first...
    await repo.updateOneByIdInWorkspace(created._id, ws, { signIn: 'app', clearSecret: true, providerConfig: { account: 'acme' }, onlyIfSignIn: 'token' })
    // ...then the replacement, which must not put a token back.
    await expect(repo.updateOneByIdInWorkspace(created._id, ws, {
      secret: 'ghp_late', providerConfig: { account: 'mlee' }, onlyIfSignIn: 'token',
    })).rejects.toBeInstanceOf(repo.SignInChangedError)
    // A second switch that read 'token' is refused the same way.
    await expect(repo.updateOneByIdInWorkspace(created._id, ws, { signIn: 'app', clearSecret: true, onlyIfSignIn: 'token' }))
      .rejects.toBeInstanceOf(repo.SignInChangedError)
    const after = await IssueTrackerConnection.findById(created._id).lean<Record<string, unknown>>()
    expect(after).not.toHaveProperty('secret')
    expect(after).toMatchObject({ signIn: 'app', providerConfig: { account: 'acme' } })
    // A connection that is gone is still "not found", not a conflict.
    expect(await repo.updateOneByIdInWorkspace('missing', ws, { secret: 'x', onlyIfSignIn: 'token' })).toBeNull()
  })

  it('a switch that lands between the replacement reading the connection and saving it still wins', async () => {
    const ws = 'ws-itc-race-2'
    const created = await repo.create({ workspaceId: ws, provider: 'github', secret: 'ghp_old', providerConfig: { account: 'mlee' }, signIn: 'token' })
    // The replacement reads the connection (still 'token'); the switch
    // completes right then, before the replacement saves.
    const realFindOne = IssueTrackerConnection.findOne.bind(IssueTrackerConnection)
    const spy = vi.spyOn(IssueTrackerConnection, 'findOne').mockImplementationOnce(((...args: Parameters<typeof realFindOne>) => {
      return realFindOne(...args).then(async (doc) => {
        await IssueTrackerConnection.updateOne({ _id: created._id }, { $set: { signIn: 'app' }, $unset: { secret: 1 } })
        return doc
      })
    }) as never)
    await expect(repo.updateOneByIdInWorkspace(created._id, ws, { secret: 'ghp_late', onlyIfSignIn: 'token' }))
      .rejects.toBeInstanceOf(repo.SignInChangedError)
    spy.mockRestore()
    const after = await IssueTrackerConnection.findById(created._id).lean<Record<string, unknown>>()
    expect(after).not.toHaveProperty('secret')
    expect(after).toMatchObject({ signIn: 'app' })
  })

  it('refuses a sign-in that is neither the app install nor a token', async () => {
    await expect(repo.create({ workspaceId: 'ws-itc-2', provider: 'github', signIn: 'password' as never })).rejects.toThrow()
  })
})
