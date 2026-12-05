/**
 * Proof, in the server's real image, that two runs signing in with the same
 * account as two different system users get codes from different windows.
 *
 * The emitted `tests/totp.ts` helper runs twice at once, as two run user
 * ids from the range runs get theirs from (`reserveRunUser`), each with its
 * own run, home and temp folder.
 * The two users can't write each other's files, which is where the old
 * shared folder of records broke. The route and the allocator are the real
 * ones, on a loopback listener guarded like the runtime port; only the run
 * lookup is replaced, since no database is needed.
 *
 * Runs only as the administrator user in the server's image, so
 * it is skipped on a developer's machine and in CI's unit run. Run it in
 * the dev container, after copying in the test settings the image leaves
 * out, the same way as `testUser.fence.container.test.ts`:
 *   docker compose -f docker-compose.dev.yml exec backend \
 *     pnpm exec vitest run --project=unit src/routes/runtime/__tests__/oneTimeCode.container.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import express from 'express'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { TOTP } from 'otpauth'
import { asTestUser, RUN_USER_FIRST_ID, type TestUser } from '@server/infrastructure/playwright/testUser.js'

const hoisted = vi.hoisted(() => ({
  findRunForSubprocessAuth: vi.fn<(...a: unknown[]) => unknown>(),
}))
vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  findRunForSubprocessAuth: hoisted.findRunForSubprocessAuth,
}))

const { oneTimeCodeRuntimeRouter } = await import('@server/routes/runtime/oneTimeCode.js')
const { onlyRuntimeRoutesOnRuntimePort } = await import('@server/infrastructure/web/testRuntimePort.js')
const { TOTP_HELPER_SOURCE, TOTP_WINDOW_SECONDS, __resetTotpAllocator, applySignInRefs } =
  await import('@server/application/fixtures/runtime.js')

const inServerImage = process.platform === 'linux' && process.getuid?.() === 0 && fs.existsSync('/usr/sbin/iptables') && fs.existsSync('/ms-playwright')
const SECRET = 'JBSWY3DPEHPK3PXP'
/** Two runs' users. No account is needed for an id: `setpriv` takes the
 * number. */
const RUN_A: TestUser = { uid: RUN_USER_FIRST_ID, gid: RUN_USER_FIRST_ID, home: '/nonexistent' }
const RUN_B: TestUser = { uid: RUN_USER_FIRST_ID + 1, gid: RUN_USER_FIRST_ID + 1, home: '/nonexistent' }

describe.skipIf(!inServerImage)('one-time codes for two system users with one account', () => {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const tsx = path.resolve(here, '../../../../node_modules/.bin/tsx')
  const RUNS: Record<string, string> = { 'run-a': 'a'.repeat(64), 'run-b': 'b'.repeat(64) }
  let listener: http.Server
  let port: number
  let helperDir: string
  const homes: string[] = []

  beforeAll(async () => {
    __resetTotpAllocator()
    hoisted.findRunForSubprocessAuth.mockImplementation(async (runId: unknown) =>
      RUNS[String(runId)] ? { workspaceId: 'ws-1', variantId: 'var-1', subprocessToken: RUNS[String(runId)], active: true } : null)
    // Beside the server's packages, so the helper's `otpauth` import resolves,
    // and readable by both users.
    helperDir = fs.mkdtempSync(path.join(here, 'otp-helper-'))
    fs.chmodSync(helperDir, 0o755)
    fs.writeFileSync(path.join(helperDir, 'totp.ts'), TOTP_HELPER_SOURCE, { mode: 0o644 })
    const probe = http.createServer().listen(0, '127.0.0.1')
    await new Promise((r) => probe.once('listening', r))
    port = (probe.address() as AddressInfo).port
    await new Promise((r) => probe.close(r))
    const app = express()
    app.use(onlyRuntimeRoutesOnRuntimePort(port))
    app.use(express.json())
    app.use('/api/runtime/runs', oneTimeCodeRuntimeRouter)
    listener = http.createServer(app).listen(port, '127.0.0.1')
    await new Promise((r) => listener.once('listening', r))
  })
  afterAll(() => {
    listener?.close()
    fs.rmSync(helperDir, { recursive: true, force: true })
    for (const home of homes) fs.rmSync(home, { recursive: true, force: true })
  })

  /** Run the helper as `user` for `runId`; returns its code and when it
   * came back. */
  async function signInAs(user: TestUser, runId: string): Promise<{ code: string; at: number; uid: number }> {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `otp-${user.uid}-`))
    homes.push(home)
    fs.chownSync(home, user.uid, user.gid)
    fs.chmodSync(home, 0o700)
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '',
      HOME: home,
      TMPDIR: home,
      OTTOTESTER_BACKEND_URL: `http://127.0.0.1:${port}`,
      OTTOTESTER_RUN_ID: runId,
      OTTOTESTER_RUN_TOKEN: RUNS[runId]!,
      AUTH_ADMIN_TOTP_SECRET: SECRET,
    }
    applySignInRefs(env, runId, 'ws-1')
    const script = `import(${JSON.stringify(pathToFileURL(path.join(helperDir, 'totp.ts')).href)})` +
      `.then((m) => m.claimFreshTotp(${JSON.stringify(SECRET)}))` +
      `.then((code) => console.log(JSON.stringify({ code, at: Date.now(), uid: process.getuid() })))`
    const launch = asTestUser(user, tsx, ['--eval', script])
    const { stdout } = await promisify(execFile)(launch.command, launch.args, { cwd: helperDir, env })
    return JSON.parse(stdout.trim().split('\n').pop()!) as { code: string; at: number; uid: number }
  }

  it('gives each user a code usable when returned, from a different window', async () => {
    const [a, b] = await Promise.all([signInAs(RUN_A, 'run-a'), signInAs(RUN_B, 'run-b')])
    expect([a.uid, b.uid]).toEqual([RUN_A.uid, RUN_B.uid])
    const totp = new TOTP({ secret: SECRET })
    for (const r of [a, b]) expect(totp.validate({ token: r.code, timestamp: r.at, window: 0 })).toBe(0)
    expect(Math.floor(a.at / 1000 / TOTP_WINDOW_SECONDS)).not.toBe(Math.floor(b.at / 1000 / TOTP_WINDOW_SECONDS))
  }, 120_000)
})
