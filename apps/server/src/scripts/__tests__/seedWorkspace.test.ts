/**
 * `seedWorkspace` — workspace resolution and call failure.
 *
 * The seeder is an API client now, so what is worth testing without a
 * server is the two things it decides on its own: which workspace to seed
 * into, and what it does when a call is refused.
 *
 * **Why workspace resolution earns a test.** The script this replaced
 * defaulted to a workspace id from one machine, and `run-matrix.mjs`
 * carries a guard refusing to sweep without an explicit `--workspace`
 * because the comment there says it plainly: seeding into the wrong
 * workspace is silent, and only discovered once the runs are done and the
 * results are not where they should be. So "several workspaces" has to be
 * a refusal rather than a guess, and "none" has to say what to do.
 *
 * **Why the refusal case earns one.** The whole argument for going through
 * the API is that a caller without permission is told so by the permission
 * system. If a refused call were swallowed, this would be harder to
 * diagnose than the direct-write version it replaced, not easier.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { resolveWorkspace, call } from '@server/scripts/seedWorkspace.js'

const originalFetch = globalThis.fetch

/** Answer the next fetch with this status and body. */
function respond(status: number, body: unknown): void {
  globalThis.fetch = vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  })) as unknown as typeof fetch
}

beforeEach(() => {
  process.env.OTTO_TOKEN = 'test-token'
  process.env.OTTO_API = 'http://api.test'
})

afterEach(() => {
  globalThis.fetch = originalFetch
  delete process.env.OTTO_TOKEN
  delete process.env.OTTO_API
})

describe('resolveWorkspace', () => {
  it('uses the one workspace when there is exactly one', async () => {
    respond(200, [{ _id: 'ws-1', name: 'Personal' }])

    expect(await resolveWorkspace(undefined)).toBe('ws-1')
  })

  it('takes an explicit id without asking the server', async () => {
    // No fetch is stubbed: reaching the network here would throw, which is
    // the assertion — an explicit id short-circuits the lookup.
    globalThis.fetch = vi.fn(async () => {
      throw new Error('should not have called the API')
    }) as unknown as typeof fetch

    expect(await resolveWorkspace('ws-explicit')).toBe('ws-explicit')
  })

  it('says to sign up when the account has no workspace', async () => {
    respond(200, [])

    await expect(resolveWorkspace(undefined)).rejects.toThrow(/sign up in the app first/i)
  })

  it('refuses to guess between several, and names them', async () => {
    respond(200, [
      { _id: 'ws-1', name: 'Personal' },
      { _id: 'ws-2', name: 'Team' },
    ])

    const err = await resolveWorkspace(undefined).catch((e: Error) => e)

    expect(String(err)).toMatch(/--workspace/)
    // The ids are in the message: a refusal the caller cannot act on is
    // barely better than a wrong guess.
    expect(String(err)).toContain('ws-1')
    expect(String(err)).toContain('ws-2')
  })
})

describe('call', () => {
  it('surfaces the server refusal rather than swallowing it', async () => {
    respond(403, { error: "Workspace role 'member' cannot perform 'applications.write'" })

    const err = await call('POST', '/api/workspaces/ws-1/applications', {}).catch((e: Error) => e)

    expect(String(err)).toContain('403')
    expect(String(err)).toContain('applications.write')
  })

  it('sends the token as a bearer credential', async () => {
    respond(200, { _id: 'app-1' })

    await call('POST', '/api/workspaces/ws-1/applications', { name: 'x' })

    const [, init] = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!
    expect((init as RequestInit & { headers: Record<string, string> }).headers.authorization)
      .toBe('Bearer test-token')
  })
})

describe('it stays an API client', () => {
  it('imports nothing from the engine', async () => {
    // The reason the seeder was rewritten. `seedOrangeHrmPilot.ts`
    // imported the Mongoose models and wrote directly, which is why the
    // harness had to run it inside the backend container. A single
    // `@server/db` import here would put that back and nothing else
    // would notice (ADR 0034).
    const { readFile } = await import('node:fs/promises')
    const path = await import('node:path')
    const src = await readFile(
      path.resolve(import.meta.dirname, '../seedWorkspace.ts'),
      'utf8',
    )

    const engineImports = [...src.matchAll(/from\s+'([^']+)'/g)]
      .map(m => m[1]!)
      .filter(spec => /@server\/(db|domain|application|infrastructure)/.test(spec))

    expect(engineImports, 'the seeder must reach the engine over HTTP only').toEqual([])
  })

  it('calls only workspace-scoped paths', async () => {
    // Every route in this app is mounted under /api/workspaces/:id. An
    // unscoped path would be a second tenancy surface, and writing one from
    // memory is how this issue was drafted wrong the first time.
    const { readFile } = await import('node:fs/promises')
    const path = await import('node:path')
    const src = await readFile(
      path.resolve(import.meta.dirname, '../seedWorkspace.ts'),
      'utf8',
    )

    // Any quote style. Matching only backticks would let a plain
    // '/api/applications' through, which is the same way a guard passes while
    // enforcing nothing.
    const unscoped = [...src.matchAll(/['"`]\/api\/([a-z-]+)/g)]
      .map(m => m[1]!)
      .filter(seg => seg !== 'workspaces')

    expect(unscoped, 'use /api/workspaces/:workspaceId/...').toEqual([])
  })

  it('would catch an unscoped path written as a plain string', () => {
    // The guard above reads a file, so it can only fail on what is there.
    // This pins the pattern itself against the shape it nearly missed.
    const planted = "await call('POST', '/api/applications', {})"

    const hits = [...planted.matchAll(/['"`]\/api\/([a-z-]+)/g)]
      .map(m => m[1]!)
      .filter(seg => seg !== 'workspaces')

    expect(hits).toEqual(['applications'])
  })
})
