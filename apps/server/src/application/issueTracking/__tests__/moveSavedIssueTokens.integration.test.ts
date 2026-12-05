/**
 * Real-Mongo test for the startup step that moves each app's saved GitHub
 * issue token onto the workspace's GitHub Issues connection. The apps are
 * real documents, read and written through the application repository, so
 * the one-write move and the rerun are checked against Mongo itself.
 * GitHub and the connection service are stood in for: a fake connection
 * per workspace, and a fake repository lookup.
 */
import mongoose from 'mongoose'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const gh = vi.hoisted(() => ({
  connections: new Map<string, string>(),
  rejected: new Set<string>(),
  unreachable: new Set<string>(),
  repos: new Map<string, string>(),
  rateLimitedRepos: new Set<string>(),
  connect: vi.fn(),
}))

vi.mock('@server/application/issueTracking/index.js', () => ({
  connect: gh.connect.mockImplementation(async (ws: string, _p: string, creds: { token: string }) => {
    if (gh.connections.has(ws)) return { status: 'exists' }
    if (gh.rejected.has(creds.token)) return { status: 'invalid', validation: { ok: false, reason: 'invalid_credentials', message: 'no' } }
    if (gh.unreachable.has(creds.token)) return { status: 'invalid', validation: { ok: false, reason: 'unreachable', message: 'down' } }
    gh.connections.set(ws, creds.token)
    return { status: 'created', connection: {} }
  }),
  resolveWorkspaceConnection: async (ws: string) =>
    gh.connections.has(ws) ? { connectionId: `c-${ws}`, provider: 'github', credentials: { token: gh.connections.get(ws)! } } : null,
}))
vi.mock('@server/infrastructure/issueTracking/github.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('@server/infrastructure/issueTracking/github.js')>()
  return {
    ...real,
    repositoryIdByName: async (name: string) => {
      if (gh.rateLimitedRepos.has(name)) throw new real.IssueRateLimitedError(new Date())
      return gh.repos.get(name) ?? null
    },
  }
})

const { moveSavedIssueTokens } = await import('../moveSavedIssueTokens.js')
const { moveSavedIssueToken } = await import('@server/domain/applications/applicationRepository.js')

const TEST_DB = 'ottotester-move-saved-issue-tokens-integration'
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

afterAll(async () => {
  if (reachable) {
    await mongoose.connection.db!.dropDatabase()
    await mongoose.disconnect()
  }
})

const col = () => mongoose.connection.db!.collection('applications')
const app = (id: string, ws: string, minute: number, token: string, repo: string, extra: Record<string, unknown> = {}) => ({
  _id: id as never,
  workspaceId: ws,
  name: id,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)),
  issueTracking: { provider: 'github', token, repo },
  ...extra,
})
const byId = async () => Object.fromEntries((await col().find({}).toArray()).map((d) => [String(d._id), d]))

describe.skipIf(!reachable)('moveSavedIssueTokens', () => {
  let lines: string[]
  const log = (_l: string, m: string) => { lines.push(m) }

  beforeEach(async () => {
    await col().deleteMany({})
    gh.connections.clear(); gh.rejected.clear(); gh.unreachable.clear(); gh.repos.clear(); gh.rateLimitedRepos.clear()
    gh.connect.mockClear()
    lines = []
    gh.repos.set('acme/web', '11').set('acme/api', '22')
  })

  it('does nothing on a database with no saved tokens', async () => {
    await col().insertOne({ _id: 'plain' as never, workspaceId: 'ws', name: 'plain', createdAt: new Date() })
    const res = await moveSavedIssueTokens(log)
    expect(res).toEqual({ appsMoved: 0, appsLeft: 0, workspacesDeferred: 0 })
    expect(gh.connect).not.toHaveBeenCalled()
    expect(lines).toEqual([])
  })

  it("makes a token connection from one app's token and sets its repository id", async () => {
    await col().insertOne(app('a1', 'ws', 1, 'tok-a', 'acme/web'))
    await moveSavedIssueTokens(log)
    expect(gh.connections.get('ws')).toBe('tok-a')
    expect(gh.connect).toHaveBeenCalledWith('ws', 'github', { token: 'tok-a' }, 'token')
    const a1 = (await byId()).a1
    expect(a1.failedTestRepositoryId).toBe('11')
    expect(a1.issueTracking).toBeUndefined()
  })

  it("uses the oldest app's token, moves every app, and lists the apps whose token differed", async () => {
    await col().insertMany([
      app('young', 'ws', 9, 'tok-young', 'acme/api'),
      app('old', 'ws', 1, 'tok-old', 'acme/web'),
    ])
    await moveSavedIssueTokens(log)
    expect(gh.connections.get('ws')).toBe('tok-old')
    const docs = await byId()
    expect(docs.old.failedTestRepositoryId).toBe('11')
    expect(docs.young.failedTestRepositoryId).toBe('22')
    expect(lines.some((l) => l.includes('app young') && l.includes('own saved token was not kept'))).toBe(true)
    expect(lines.some((l) => l.includes('app old') && l.includes('not kept'))).toBe(false)
    expect(lines.join('\n')).not.toMatch(/tok-/)
  })

  it('keeps an existing connection and never makes another', async () => {
    gh.connections.set('ws', 'workspace-token')
    await col().insertOne(app('a1', 'ws', 1, 'tok-a', 'acme/web'))
    await moveSavedIssueTokens(log)
    expect(gh.connect).not.toHaveBeenCalled()
    expect(gh.connections.get('ws')).toBe('workspace-token')
    expect((await byId()).a1.failedTestRepositoryId).toBe('11')
  })

  it("keeps an app's existing pick and only erases its saved token", async () => {
    await col().insertOne(app('a1', 'ws', 1, 'tok-a', 'acme/web', { failedTestRepositoryId: '99' }))
    await moveSavedIssueTokens(log)
    const a1 = (await byId()).a1
    expect(a1.failedTestRepositoryId).toBe('99')
    expect(a1.issueTracking).toBeUndefined()
  })

  it('skips a rejected token: that app is left as it was and the next oldest token is used', async () => {
    gh.rejected.add('tok-bad')
    await col().insertMany([app('bad', 'ws', 1, 'tok-bad', 'acme/web'), app('good', 'ws', 2, 'tok-good', 'acme/api')])
    await moveSavedIssueTokens(log)
    expect(gh.connections.get('ws')).toBe('tok-good')
    const docs = await byId()
    expect(docs.bad.issueTracking).toMatchObject({ token: 'tok-bad' })
    expect(docs.bad.failedTestRepositoryId).toBeUndefined()
    expect(docs.good.failedTestRepositoryId).toBe('22')
    expect(lines.some((l) => l.includes('app bad') && l.includes('rejected'))).toBe(true)
  })

  it('defers a workspace on a temporary failure: no connection, no app changes', async () => {
    gh.unreachable.add('tok-a')
    await col().insertMany([app('a1', 'ws', 1, 'tok-a', 'acme/web'), app('a2', 'ws', 2, 'tok-b', 'acme/api')])
    const res = await moveSavedIssueTokens(log)
    expect(res.workspacesDeferred).toBe(1)
    expect(gh.connections.has('ws')).toBe(false)
    expect(gh.connect).toHaveBeenCalledTimes(1)
    const docs = await byId()
    expect(docs.a1.issueTracking).toBeDefined()
    expect(docs.a2.issueTracking).toBeDefined()
  })

  it("leaves an app whose repository the connection can't see, and a rate limit changes no app", async () => {
    gh.rateLimitedRepos.add('acme/limited')
    await col().insertMany([
      app('seen', 'ws', 1, 'tok', 'acme/web'),
      app('unseen', 'ws', 2, 'tok', 'acme/gone'),
      app('limited', 'ws', 3, 'tok', 'acme/limited'),
    ])
    const res = await moveSavedIssueTokens(log)
    const docs = await byId()
    // The rate limit on the last lookup leaves every app as it was, the one
    // looked up before it included.
    expect(docs.seen.issueTracking).toBeDefined()
    expect(docs.seen.failedTestRepositoryId).toBeUndefined()
    expect(docs.unseen.issueTracking).toBeDefined()
    expect(docs.limited.issueTracking).toBeDefined()
    expect(res.workspacesDeferred).toBe(1)
    expect(res.appsMoved).toBe(0)
    expect(lines.some((l) => l.includes('app unseen') && l.includes("can't see its repository"))).toBe(true)
  })

  it('a rerun finishes what a rate limit deferred, and a third run changes nothing', async () => {
    gh.rateLimitedRepos.add('acme/limited')
    await col().insertMany([app('seen', 'ws', 1, 'tok', 'acme/web'), app('limited', 'ws', 2, 'tok', 'acme/limited')])
    await moveSavedIssueTokens(log)
    // The connection made from the oldest token stays for the rerun.
    expect(gh.connections.get('ws')).toBe('tok')

    gh.rateLimitedRepos.clear()
    gh.repos.set('acme/limited', '33')
    const res = await moveSavedIssueTokens(log)
    const docs = await byId()
    expect(docs.seen.failedTestRepositoryId).toBe('11')
    expect(docs.limited.failedTestRepositoryId).toBe('33')
    expect(res).toEqual({ appsMoved: 2, appsLeft: 0, workspacesDeferred: 0 })
    const movedAt = docs.seen.updatedAt

    const third = await moveSavedIssueTokens(log)
    expect(third).toEqual({ appsMoved: 0, appsLeft: 0, workspacesDeferred: 0 })
    expect((await byId()).seen.updatedAt).toEqual(movedAt)
  })

  it("keeps an app's None (null) and only erases its saved token", async () => {
    await col().insertOne(app('a1', 'ws', 1, 'tok-a', 'acme/web', { failedTestRepositoryId: null }))
    await moveSavedIssueTokens(log)
    const a1 = (await byId()).a1
    expect(a1.failedTestRepositoryId).toBeNull()
    expect(a1.issueTracking).toBeUndefined()
  })

  it('keeps a pick a user saved after the step read the app', async () => {
    await col().insertOne(app('a1', 'ws', 1, 'tok-a', 'acme/web'))
    // The user saves a repository while the step waits on GitHub.
    await col().updateOne({ _id: 'a1' as never }, { $set: { failedTestRepositoryId: '77' } })
    expect(await moveSavedIssueToken('a1', '11')).toBe(true)
    const a1 = (await byId()).a1
    expect(a1.failedTestRepositoryId).toBe('77')
    expect(a1.issueTracking).toBeUndefined()
  })

})
