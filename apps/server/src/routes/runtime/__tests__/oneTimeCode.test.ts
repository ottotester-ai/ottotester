/**
 * POST /api/runtime/runs/:runId/one-time-code, and the emitted
 * `tests/totp.ts` helper that calls it.
 *
 * A real express server with the real `requireRunToken` gate (mocking only
 * the run-token lookup) and the real allocator. The helper is the real
 * emitted source, run in two separate processes, each with a run of its
 * own and a temp folder of its own, signing in with the same account at
 * once. Nothing on disk is shared between them, so only the server can keep
 * their codes apart. The same claim as two system users is in
 * `oneTimeCode.container.test.ts`.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { TOTP } from 'otpauth'

const hoisted = vi.hoisted(() => ({
  findRunForSubprocessAuth: vi.fn<(...a: unknown[]) => unknown>(),
}))

vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  findRunForSubprocessAuth: hoisted.findRunForSubprocessAuth,
}))

const { oneTimeCodeRuntimeRouter } = await import('@server/routes/runtime/oneTimeCode.js')
const {
  TOTP_HELPER_SOURCE, TOTP_WINDOW_SECONDS, SIGN_IN_REFS_ENV,
  __resetTotpAllocator, applySignInRefs, findSignInRef,
} = await import('@server/application/fixtures/runtime.js')

const SECRET = 'JBSWY3DPEHPK3PXP'
const RUNS: Record<string, { token: string; active: boolean }> = {
  'run-1': { token: 'a'.repeat(64), active: true },
  'run-2': { token: 'b'.repeat(64), active: true },
  'run-done': { token: 'c'.repeat(64), active: false },
}

let server: Server
let port: number

beforeAll(async () => {
  const app = express()
  app.use(express.json())
  app.use('/api/runtime/runs', oneTimeCodeRuntimeRouter)
  server = createServer(app)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  port = (server.address() as AddressInfo).port
})
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()))
})

beforeEach(() => {
  vi.clearAllMocks()
  __resetTotpAllocator()
  hoisted.findRunForSubprocessAuth.mockImplementation(async (runId: unknown) => {
    const run = RUNS[String(runId)]
    return run ? { workspaceId: 'ws-1', variantId: 'var-1', subprocessToken: run.token, active: run.active } : null
  })
})

/** A run's environment as the orchestrator builds it: its secret setting
 * and the references to it. */
function runEnv(runId: string): Record<string, string> {
  const env: Record<string, string> = { AUTH_ADMIN_TOTP_SECRET: SECRET }
  applySignInRefs(env, runId, 'ws-1')
  return env
}
const refOf = (runId: string) => JSON.parse(runEnv(runId)[SIGN_IN_REFS_ENV]!).AUTH_ADMIN_TOTP_SECRET as string

async function claim(runId: string, body: unknown, authorization = `Bearer ${RUNS[runId]?.token ?? 'd'.repeat(64)}`) {
  const res = await fetch(`http://127.0.0.1:${port}/api/runtime/runs/${runId}/one-time-code`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

/** Whether `ms` is in the last seconds of a window, when the allocator
 * gives nothing out. */
const inDyingTail = (ms: number) => TOTP_WINDOW_SECONDS - (Math.floor(ms / 1000) % TOTP_WINDOW_SECONDS) <= 6

describe('POST /:runId/one-time-code', () => {
  it("returns a code usable now, and tells another run with the same account to wait", async () => {
    if (inDyingTail(Date.now())) await new Promise((r) => setTimeout(r, 7000))
    const now = Date.now()
    const one = await claim('run-1', { ref: refOf('run-1') })
    const two = await claim('run-2', { ref: refOf('run-2') })
    expect(one).toEqual({ status: 200, body: { code: new TOTP({ secret: SECRET }).generate({ timestamp: now }) } })
    expect(two.status).toBe(200)
    expect(two.body.code).toBeUndefined()
    expect(two.body.retryAfterMs).toBeGreaterThan(0)
    expect(two.body.retryAfterMs).toBeLessThanOrEqual(TOTP_WINDOW_SECONDS * 1000)
  })

  it('refuses a request without a valid run key', async () => {
    const ref = refOf('run-1')
    expect((await claim('run-1', { ref }, 'Bearer ' + 'f'.repeat(64))).status).toBe(401)
    expect((await claim('run-1', { ref }, '')).status).toBe(401)
    expect((await claim('run-9', { ref })).status).toBe(401)
  })

  it('refuses a finished run, and forgets its references', async () => {
    const ref = refOf('run-done')
    const res = await claim('run-done', { ref })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('run-finished')
    expect(findSignInRef('run-done', ref)).toBeNull()
  })

  it("refuses another run's reference, and the refusal takes no window", async () => {
    if (inDyingTail(Date.now())) await new Promise((r) => setTimeout(r, 7000))
    const res = await claim('run-2', { ref: refOf('run-1') })
    expect(res.status).toBe(404)
    expect(res.body.error).toBe('unknown-sign-in')
    expect(typeof (await claim('run-1', { ref: refOf('run-1') })).body.code).toBe('string')
  })

  it('refuses a body without a reference, and never echoes what was sent', async () => {
    for (const body of [{}, { ref: SECRET }, { ref: 'zz' }, { secret: SECRET }]) {
      const res = await claim('run-1', body)
      expect(res.status).toBe(400)
      expect(JSON.stringify(res.body)).not.toContain(SECRET)
    }
  })

  it('gives out no code for one window after a restart', async () => {
    __resetTotpAllocator(Date.now() + TOTP_WINDOW_SECONDS * 1000)
    const res = await claim('run-1', { ref: refOf('run-1') })
    expect(res.status).toBe(200)
    expect(res.body.code).toBeUndefined()
    expect(res.body.retryAfterMs).toBeGreaterThan(TOTP_WINDOW_SECONDS * 1000 - 2000)
  })
})

describe('the emitted helper against the real route', () => {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const helperPath = path.join(here, '__generated_totp_helper_claim.ts')
  const tsx = path.resolve(here, '../../../../node_modules/.bin/tsx')

  beforeAll(() => {
    fs.writeFileSync(helperPath, TOTP_HELPER_SOURCE, 'utf-8')
  })
  afterAll(() => {
    fs.rmSync(helperPath, { force: true })
  })

  it('reads and writes no file: it has no file system import at all', () => {
    expect(TOTP_HELPER_SOURCE).not.toMatch(/from 'node:fs'|from 'fs'|require\('(node:)?fs'\)/)
    expect(TOTP_HELPER_SOURCE).not.toContain('OTTOTESTER_TOTP_STATE_DIR')
  })

  it('gives two runs in two processes, signing in with one account at once, codes from different windows, each usable when returned', async () => {
    const run = promisify(execFile)
    const script = `import(${JSON.stringify(pathToFileURL(helperPath).href)})` +
      `.then((m) => m.claimFreshTotp(${JSON.stringify(SECRET)}))` +
      `.then((code) => console.log(JSON.stringify({ code, at: Date.now() })))`
    const inProcess = async (runId: string) => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), `otp-${runId}-`))
      try {
        const { stdout } = await run(tsx, ['--eval', script], {
          cwd: here,
          env: {
            PATH: process.env.PATH,
            HOME: home,
            TMPDIR: home,
            OTTOTESTER_BACKEND_URL: `http://127.0.0.1:${port}`,
            OTTOTESTER_RUN_ID: runId,
            OTTOTESTER_RUN_TOKEN: RUNS[runId]!.token,
            ...runEnv(runId),
          },
        })
        return JSON.parse(stdout.trim().split('\n').pop()!) as { code: string; at: number }
      } finally {
        fs.rmSync(home, { recursive: true, force: true })
      }
    }
    const results = await Promise.all([inProcess('run-1'), inProcess('run-2')])
    const totp = new TOTP({ secret: SECRET })
    const windows = results.map(({ code, at }) => {
      // Usable when returned: it is the code for the window it came back in.
      expect(totp.validate({ token: code, timestamp: at, window: 0 })).toBe(0)
      return Math.floor(at / 1000 / TOTP_WINDOW_SECONDS)
    })
    expect(windows[0]).not.toBe(windows[1])
  }, 100_000)

  it('drops a code that arrives too slowly to still be good, and asks again', async () => {
    let calls = 0
    const slow = createServer((_req, res) => {
      calls++
      const reply = () => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ code: calls === 1 ? '111111' : '222222' }))
      if (calls === 1) setTimeout(reply, 4500)
      else reply()
    })
    await new Promise<void>((r) => slow.listen(0, '127.0.0.1', r))
    const saved = { ...process.env }
    try {
      Object.assign(process.env, {
        OTTOTESTER_BACKEND_URL: `http://127.0.0.1:${(slow.address() as AddressInfo).port}`,
        OTTOTESTER_RUN_ID: 'run-1',
        OTTOTESTER_RUN_TOKEN: RUNS['run-1']!.token,
        ...runEnv('run-1'),
      })
      const helper = await import(pathToFileURL(helperPath).href) as { claimFreshTotp: (s: string) => Promise<string> }
      expect(await helper.claimFreshTotp(SECRET)).toBe('222222')
      expect(calls).toBe(2)
    } finally {
      process.env = saved
      await new Promise<void>((r) => slow.close(() => r()))
    }
  }, 30_000)

  it('makes the code itself outside a run, without calling the server', async () => {
    const run = promisify(execFile)
    const script = `import(${JSON.stringify(pathToFileURL(helperPath).href)})` +
      `.then((m) => m.claimFreshTotp(${JSON.stringify(SECRET)}))` +
      `.then((code) => console.log(JSON.stringify({ code, at: Date.now() })))`
    const { stdout } = await run(tsx, ['--eval', script], { cwd: here, env: { PATH: process.env.PATH } })
    const { code, at } = JSON.parse(stdout.trim().split('\n').pop()!) as { code: string; at: number }
    expect(new TOTP({ secret: SECRET }).validate({ token: code, timestamp: at, window: 0 })).toBe(0)
    expect(hoisted.findRunForSubprocessAuth).not.toHaveBeenCalled()
  }, 30_000)
})
