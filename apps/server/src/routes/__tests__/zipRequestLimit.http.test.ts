/**
 * The zip request limit over HTTP, across both zip flows and two
 * workspaces: an import of tests and an add of existing tests each hold a
 * turn, and a third request waits without its upload being read. A freed
 * turn lets it in, a full wait gets a plain 429, a client that leaves never
 * runs, and a failed request gives its turn back.
 *
 * The routes are real, with their upload middleware. The work behind them
 * (opening the export, reading the suite) is a stand-in that holds until
 * the test lets it finish, and multer is counted, so "read its upload" is
 * observed directly rather than guessed from the stand-in.
 */
import express, { type NextFunction, type Request, type Response } from 'express'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  /** Upload reads started, by the URL of the request. */
  uploadsRead: [] as string[],
  /** The work of each admitted request, waiting for the test to finish it. */
  holding: [] as Array<{ url: string; finish: (fail?: boolean) => void }>,
  ranAfterLeaving: false,
}))

/** Work that holds until the test finishes it. */
function held(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const entry = {
      url,
      finish: (fail?: boolean) => {
        state.holding.splice(state.holding.indexOf(entry), 1)
        if (fail) reject(new Error('a broken zip'))
        else resolve()
      },
    }
    state.holding.push(entry)
  })
}

vi.mock('multer', async (importOriginal) => {
  const real = (await importOriginal<{ default: typeof import('multer') }>()).default
  const counted = ((opts: Parameters<typeof real>[0]) => {
    const made = real(opts)
    return {
      ...made,
      single: (field: string) => (req: Request, res: Response, next: NextFunction) => {
        state.uploadsRead.push(req.originalUrl)
        return made.single(field)(req, res, next)
      },
    }
  }) as unknown as typeof real
  Object.assign(counted, real)
  return { default: counted }
})

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireWorkspacePermission: () => (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'u-1', email: 'casey@example.test', name: 'Casey Morgan', isSuperadmin: false } as never
    ;(req as unknown as { org: { _id: string } }).org = { _id: 'org-1' }
    next()
  },
}))

vi.mock('@server/domain/applications/applicationRepository.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  findOneByIdInWorkspace: async (id: string, workspaceId: string) => ({ _id: id, workspaceId, name: 'Demo Shop' }),
}))
vi.mock('@server/domain/variants/variantRepository.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  findOneByIdInWorkspace: async (id: string) => ({ _id: id, applicationId: 'app-1', name: 'Staging', status: 'development' }),
}))

vi.mock('@server/application/testCopy/importTests.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isPlaywrightTestsZip: async () => false,
  openImport: async (input: { workspaceId: string }) => {
    await held(`import:${input.workspaceId}`)
    return { preview: async () => ({ blocks: [], newTests: [], heldBack: [] }) }
  },
}))

vi.mock('@server/application/candidateProposer/existingTests.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  previewExistingTests: async () => {
    await held('existing')
    return { tests: [] }
  },
}))

vi.mock('@server/infrastructure/git/appRepo.js', () => ({ initOnAppCreate: vi.fn() }))
vi.mock('@server/infrastructure/issueTracking/index.js', () => ({ getProvider: vi.fn() }))

let server: Server
let baseUrl = ''

beforeAll(async () => {
  const { default: testCases } = await import('@server/routes/testCases.js')
  const { default: applications } = await import('@server/routes/applications.js')
  const app = express()
  app.use(express.json())
  const inWorkspace = (req: Request, _res: Response, next: NextFunction) => {
    ;(req as unknown as { workspaceId: string }).workspaceId = String(req.params.wid)
    next()
  }
  app.use('/api/workspaces/:wid/test-cases', inWorkspace, testCases)
  app.use('/api/workspaces/:wid/applications', inWorkspace, applications)
  server = createServer(app)
  await new Promise<void>(resolve => server.listen(0, () => resolve()))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
})

afterEach(() => {
  vi.useRealTimers()
  while (state.holding.length) state.holding[0].finish()
  state.uploadsRead.length = 0
})

const IMPORT = (ws: string) => `/api/workspaces/${ws}/test-cases/app-1/import-to/v-stg/preview`
const EXISTING = (ws: string) => `/api/workspaces/${ws}/applications/app-1/reference-docs/existing-tests/preview`

function post(p: string, signal?: AbortSignal) {
  const form = new FormData()
  form.append('passphrase', 'a passphrase')
  form.append('file', new Blob([new Uint8Array(Buffer.from('a zip'))]), 'tests.zip')
  return fetch(`${baseUrl}${p}`, { method: 'POST', body: form, signal })
    .then(async r => ({ status: r.status, body: await r.json() as Record<string, unknown> }))
}

/** Wait until `n` requests are held in their work. */
async function untilHolding(n: number) {
  await vi.waitFor(() => expect(state.holding).toHaveLength(n), { timeout: 5000 })
}

describe('one limit across both zip flows', () => {
  it('holds a third request, unread, while an import and an add of existing tests from two workspaces are worked on', async () => {
    const first = post(IMPORT('ws-a'))
    const second = post(EXISTING('ws-b'))
    await untilHolding(2)
    const third = post(IMPORT('ws-c'))
    await new Promise(r => setTimeout(r, 200))
    expect([...state.uploadsRead].sort()).toEqual([EXISTING('ws-b'), IMPORT('ws-a')].sort())
    expect(state.holding.map(h => h.url)).not.toContain('import:ws-c')

    // The add of existing tests fails: its turn still goes to the third.
    state.holding.find(h => h.url === 'existing')!.finish(true)
    await vi.waitFor(() => expect(state.holding.map(h => h.url)).toContain('import:ws-c'), { timeout: 5000 })
    expect(state.uploadsRead).toContain(IMPORT('ws-c'))
    expect((await second).status).toBe(500)

    while (state.holding.length) state.holding[0].finish()
    expect((await first).status).toBe(200)
    expect((await third).status).toBe(200)
  })

  it('answers a request that waited too long with 429 in plain words, in each flow\'s own shape, and never reads it', async () => {
    const { ZIP_WAIT_MS } = await import('@server/application/testCopy/zipRequestLimit.js')
    post(IMPORT('ws-a')); post(EXISTING('ws-b'))
    await untilHolding(2)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const importWaiting = post(IMPORT('ws-c'))
    const existingWaiting = post(EXISTING('ws-c'))
    await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThanOrEqual(2))
    await vi.advanceTimersByTimeAsync(ZIP_WAIT_MS)
    expect(await importWaiting).toEqual({ status: 429, body: { code: 'busy', error: 'OttoTester is busy with other imports. Try again in a minute.' } })
    expect(await existingWaiting).toEqual({ status: 429, body: { error: 'busy', message: 'OttoTester is busy with other imports. Try again in a minute.' } })
    expect(state.uploadsRead).not.toContain(IMPORT('ws-c'))
    expect(state.uploadsRead).not.toContain(EXISTING('ws-c'))
  })

  it('never runs a request whose client left while it waited', async () => {
    post(IMPORT('ws-a')); post(IMPORT('ws-b'))
    await untilHolding(2)
    const client = new AbortController()
    const leaving = post(EXISTING('ws-c'), client.signal).catch(() => 'left')
    await new Promise(r => setTimeout(r, 100))
    client.abort()
    expect(await leaving).toBe('left')
    await new Promise(r => setTimeout(r, 100))

    // Both turns come free; the one that left takes neither.
    while (state.holding.length) state.holding[0].finish()
    await new Promise(r => setTimeout(r, 100))
    expect(state.uploadsRead).not.toContain(EXISTING('ws-c'))
    expect(state.holding).toHaveLength(0)
    // And two new ones go straight in.
    const next = [post(IMPORT('ws-d')), post(EXISTING('ws-e'))]
    await untilHolding(2)
    while (state.holding.length) state.holding[0].finish()
    expect((await Promise.all(next)).map(r => r.status)).toEqual([200, 200])
  })
})
