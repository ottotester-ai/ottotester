/**
 * The `MailboxConnection` model and its repository against real Mongoose,
 * so the schema's own rules run: a mock can't fire a setter, a validator
 * or a unique index.
 *   - the password is encrypted at rest and only the decrypt seam reads it,
 *   - one mailbox per workspace,
 *   - reads are scoped to the workspace,
 *   - an update without a password keeps the saved one, and a new one is
 *     encrypted,
 *   - a check's result is written only against the details it used,
 *   - the redacted view never carries the password,
 *   - the model is registered for the workspace cascade.
 *
 * Same harness as the issue tracker connection's test: a test
 * `MASTER_KEY`, Mongo on the dev port, skipped cleanly when unreachable,
 * and its own database dropped afterwards.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MailboxConnection, decryptMailboxSecret } from '@server/db/models/MailboxConnection.js'
import { getWorkspaceScopedModels } from '@server/db/scoped.js'
import * as repo from '@server/domain/mailboxes/index.js'

if (!process.env.MASTER_KEY) {
  process.env.MASTER_KEY = Buffer.alloc(32, 'k').toString('base64')
}

const TEST_DB = 'ottotester-mailbox-connection-integration'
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
  console.warn(`[mailboxConnection.integration] Mongo not reachable at ${TEST_URI} — skipping`)
}

const DETAILS = {
  address: 'casey@acme.com',
  host: 'imap.acme.com',
  port: 993,
  secure: true,
  username: 'casey@acme.com',
}
const PASSWORD = 'app-password-123'

const d = reachable ? describe : describe.skip

d('MailboxConnection (integration)', () => {
  beforeAll(async () => {
    await MailboxConnection.syncIndexes()
  })

  afterAll(async () => {
    await mongoose.connection.dropDatabase().catch(() => {})
    await mongoose.disconnect().catch(() => {})
  })

  it('encrypts the password at rest, and only the decrypt seam reads it back', async () => {
    const created = await repo.create('ws-mb-1', { ...DETAILS, password: PASSWORD }, new Date())
    const raw = await MailboxConnection.collection.findOne({ _id: created._id as never })
    expect(raw?.secret).toMatch(/^enc:v1:/)
    expect(JSON.stringify(raw)).not.toContain(PASSWORD)
    expect(decryptMailboxSecret(raw!.secret as string)).toBe(PASSWORD)
  })

  it('keeps one mailbox per workspace', async () => {
    await repo.create('ws-mb-2', { ...DETAILS, password: PASSWORD }, new Date())
    await expect(repo.create('ws-mb-2', { ...DETAILS, password: 'other' }, new Date())).rejects.toBeInstanceOf(
      repo.MailboxExistsError,
    )
  })

  it('scopes reads and deletes to the workspace', async () => {
    await repo.create('ws-mb-3', { ...DETAILS, password: PASSWORD }, new Date())
    expect(await repo.findByWorkspace('ws-mb-3-other')).toBeNull()
    expect(await repo.deleteByWorkspace('ws-mb-3-other')).toBe(false)
    expect(await repo.findByWorkspace('ws-mb-3')).not.toBeNull()
    expect(await repo.deleteByWorkspace('ws-mb-3')).toBe(true)
    expect(await repo.findByWorkspace('ws-mb-3')).toBeNull()
  })

  /** The saved details as a caller reads them before signing in. */
  const readNow = async (workspaceId: string) => {
    const doc = (await repo.findByWorkspace(workspaceId))!
    return {
      address: doc.address,
      host: doc.host,
      port: doc.port,
      secure: doc.secure,
      username: doc.username,
      secret: doc.secret,
    }
  }

  it('keeps the saved password when an update leaves it out, and encrypts a new one', async () => {
    await repo.create('ws-mb-4', { ...DETAILS, password: PASSWORD }, new Date())
    await repo.replaceDetails('ws-mb-4', { ...DETAILS, port: 143, secure: false }, new Date(), await readNow('ws-mb-4'))
    let saved = await repo.findByWorkspace('ws-mb-4')
    expect(saved?.port).toBe(143)
    expect(decryptMailboxSecret(saved!.secret)).toBe(PASSWORD)

    await repo.replaceDetails('ws-mb-4', { ...DETAILS, password: 'new-password' }, new Date(), await readNow('ws-mb-4'))
    saved = await repo.findByWorkspace('ws-mb-4')
    expect(saved!.secret).toMatch(/^enc:v1:/)
    expect(decryptMailboxSecret(saved!.secret)).toBe('new-password')
  })

  it('records a check only against the details it signed in with, and clears an old failure when one works', async () => {
    await repo.create('ws-mb-5', { ...DETAILS, password: PASSWORD }, new Date('2026-01-01'))
    const before = (await repo.findByWorkspace('ws-mb-5'))!
    const checked = { host: before.host, port: before.port, secure: before.secure, username: before.username, secret: before.secret }

    const failedAt = new Date('2026-01-02')
    const failed = await repo.recordCheck('ws-mb-5', checked, { at: failedAt, error: 'wrong-password' })
    expect(failed?.lastCheckError).toBe('wrong-password')
    expect(failed?.lastCheckedAt?.toISOString()).toBe(failedAt.toISOString())
    expect(failed?.lastValidatedAt?.toISOString()).toBe(new Date('2026-01-01').toISOString())

    const workedAt = new Date('2026-01-03')
    const worked = await repo.recordCheck('ws-mb-5', checked, { at: workedAt })
    expect(worked?.lastCheckError).toBeUndefined()
    expect(worked?.lastValidatedAt?.toISOString()).toBe(workedAt.toISOString())

    // The details changed after the check read them: its result is dropped.
    await repo.replaceDetails('ws-mb-5', { ...DETAILS, password: 'rotated' }, new Date('2026-01-04'), {
      ...checked,
      address: before.address,
    })
    expect(await repo.recordCheck('ws-mb-5', checked, { at: new Date('2026-01-05'), error: 'timeout' })).toBeNull()
    expect((await repo.findByWorkspace('ws-mb-5'))?.lastCheckError).toBeUndefined()
  })

  it('refuses an update whose sign-in read details another admin has since changed', async () => {
    await repo.create('ws-mb-8', { ...DETAILS, password: PASSWORD }, new Date())
    // Admin A reads the details and starts signing in, keeping the password.
    const readByA = await readNow('ws-mb-8')
    // Admin B saves a new password meanwhile.
    await repo.replaceDetails('ws-mb-8', { ...DETAILS, password: 'admin-b-password' }, new Date(), await readNow('ws-mb-8'))
    // A signed in with the old password. Saving now would pair A's details
    // with B's password, which never signed in.
    await expect(
      repo.replaceDetails('ws-mb-8', { ...DETAILS, port: 143 }, new Date(), readByA),
    ).rejects.toBeInstanceOf(repo.MailboxChangedError)
    const saved = (await repo.findByWorkspace('ws-mb-8'))!
    expect(saved.port).toBe(993)
    expect(decryptMailboxSecret(saved.secret)).toBe('admin-b-password')
  })

  it('refuses an update whose sign-in read an address another admin has since changed', async () => {
    await repo.create('ws-mb-9', { ...DETAILS, password: PASSWORD }, new Date())
    const readByA = await readNow('ws-mb-9')
    // Admin B changes only the address meanwhile.
    await repo.replaceDetails('ws-mb-9', { ...DETAILS, address: 'qa@acme.com' }, new Date(), await readNow('ws-mb-9'))
    await expect(
      repo.replaceDetails('ws-mb-9', { ...DETAILS, port: 143 }, new Date(), readByA),
    ).rejects.toBeInstanceOf(repo.MailboxChangedError)
    expect((await repo.findByWorkspace('ws-mb-9'))?.address).toBe('qa@acme.com')
  })

  it('refuses a failure code that is not on the fixed list', async () => {
    const doc = new MailboxConnection({ workspaceId: 'ws-mb-6', ...DETAILS, secret: PASSWORD, lastCheckError: 'Invalid credentials for casey' })
    await expect(doc.validate()).rejects.toThrow(/lastCheckError/)
  })

  it('never puts the password in the redacted view', async () => {
    const created = await repo.create('ws-mb-7', { ...DETAILS, password: PASSWORD }, new Date())
    const view = repo.toRedactedView(created)
    expect(view.hasSecret).toBe(true)
    expect(view).not.toHaveProperty('secret')
    expect(JSON.stringify(view)).not.toContain('enc:v1:')
    expect(JSON.stringify(view)).not.toContain(PASSWORD)
  })

  it('is registered for the workspace cascade', async () => {
    const models = await getWorkspaceScopedModels()
    expect(models.map((m) => m.modelName)).toContain('MailboxConnection')
  })
})
