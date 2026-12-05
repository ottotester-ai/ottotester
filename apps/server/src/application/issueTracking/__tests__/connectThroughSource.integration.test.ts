/**
 * Connecting the issue trackers that sign in through an app install, the
 * step the GitHub install's return runs, against real Mongo through the real
 * `connect`. GitHub itself is stood in for: the install hands back a sign-in
 * and the tracker accepts it.
 *
 *   - a workspace with no connection gets one, signed in through the App;
 *   - a workspace with a token connection keeps it, untouched;
 *   - an install that can't sign in leaves nothing behind, so the card offers
 *     "Finish connecting";
 *   - running it twice makes one connection.
 *
 * Probe-and-skip on local Mongo (27018); runs in CI.
 */
import mongoose from 'mongoose'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const TEST_DB = 'ottotester-connect-through-source-integration'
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
const reachable = await probeMongo()

const source = vi.hoisted(() => ({ installed: true }))
vi.mock('@server/application/issueTracking/credentialSources.js', async (orig) => {
  const real = await orig<typeof import('@server/application/issueTracking/credentialSources.js')>()
  const { SignInUnavailableError } = await import('@server/infrastructure/issueTracking/inbound.js')
  return {
    ...real,
    credentialsFromSource: async () => {
      if (!source.installed) throw new SignInUnavailableError('not_installed')
      return { token: 'ghs_test', installationId: '42', account: 'acme-co', issuesPermission: 'write' }
    },
  }
})
vi.mock('@server/infrastructure/issueTracking/index.js', async (orig) => {
  const real = await orig<typeof import('@server/infrastructure/issueTracking/index.js')>()
  return {
    ...real,
    getInboundProvider: (provider: string) => ({
      ...real.getInboundProvider(provider),
      validateConnection: async () => ({ ok: true, account: 'acme-co' }),
    }),
  }
})

const { connectThroughSource } = await import('@server/application/issueTracking/index.js')
const { WORKSPACE_GITHUB_APP_SOURCE } = await import('@server/application/issueTracking/credentialSources.js')

afterAll(async () => {
  if (reachable) {
    await mongoose.connection.db!.dropDatabase()
    await mongoose.disconnect()
  }
})

const col = () => mongoose.model('IssueTrackerConnection').collection

describe.skipIf(!reachable)('connectThroughSource', () => {
  beforeEach(async () => {
    source.installed = true
    await col().deleteMany({})
  })

  it('connects GitHub issues through the App for a workspace with none', async () => {
    const out = await connectThroughSource('ws-1', WORKSPACE_GITHUB_APP_SOURCE)
    expect(out).toEqual([{ provider: 'github', outcome: expect.objectContaining({ status: 'created' }) }])
    const saved = await col().findOne({ workspaceId: 'ws-1', provider: 'github' })
    expect(saved).toMatchObject({ signIn: 'app', providerConfig: { account: 'acme-co' } })
    expect(saved?.secret).toBeUndefined()
  })

  it('keeps a token connection as it is', async () => {
    const now = new Date()
    await col().insertOne({ _id: 'tok-1' as never, workspaceId: 'ws-1', provider: 'github', secret: 'enc', providerConfig: { account: 'mlee' }, signIn: 'token', createdAt: now, updatedAt: now })
    const out = await connectThroughSource('ws-1', WORKSPACE_GITHUB_APP_SOURCE)
    expect(out[0]!.outcome).toEqual({ status: 'exists' })
    expect(await col().findOne({ _id: 'tok-1' as never })).toMatchObject({ signIn: 'token', secret: 'enc' })
    expect(await col().countDocuments({ workspaceId: 'ws-1' })).toBe(1)
  })

  it('saves nothing when the install cannot sign in', async () => {
    source.installed = false
    const out = await connectThroughSource('ws-1', WORKSPACE_GITHUB_APP_SOURCE)
    expect(out[0]!.outcome).toMatchObject({ status: 'invalid' })
    expect(await col().countDocuments({ workspaceId: 'ws-1' })).toBe(0)
  })

  it('makes one connection when run twice', async () => {
    await connectThroughSource('ws-1', WORKSPACE_GITHUB_APP_SOURCE)
    const second = await connectThroughSource('ws-1', WORKSPACE_GITHUB_APP_SOURCE)
    expect(second[0]!.outcome).toEqual({ status: 'exists' })
    expect(await col().countDocuments({ workspaceId: 'ws-1' })).toBe(1)
  })

  it('connects nothing for a source no tracker signs in through', async () => {
    expect(await connectThroughSource('ws-1', 'no-such-source')).toEqual([])
  })
})
