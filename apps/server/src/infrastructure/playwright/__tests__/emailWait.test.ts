/**
 * The run's process gets room for every email wait its specs make, so its
 * own time limit never cuts a permitted wait short.
 *
 * `runPlaywright` is called for real with `spawn` replaced, and the test
 * reads the time limit it hands to the process.
 */
import { noRunUser } from './_runUser.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const hoisted = vi.hoisted(() => ({ spawn: vi.fn() }))
vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: hoisted.spawn,
}))

const { runPlaywright } = await import('../executor.js')
const { emailWaitAllowanceMs, EMAIL_WAIT_MAX_MS, EMAIL_WAIT_MARGIN_MS } = await import('../emailWait.js')
const { BASE_SPAWN_TIMEOUT_MS } = await import('../interTestPause.js')

const PER_WAIT = EMAIL_WAIT_MAX_MS + EMAIL_WAIT_MARGIN_MS
const WAITS = (n: number) => `import { test } from '@playwright/test'
import { waitForEmail } from './mail'
test('a', async () => {
${Array.from({ length: n }, () => "  await waitForEmail({ to: 'casey+a@acme.test' })").join('\n')}
})
`

let runDir = ''
beforeEach(() => {
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'executor-email-'))
  fs.mkdirSync(path.join(runDir, 'tests', 'account'), { recursive: true })
  fs.writeFileSync(path.join(runDir, 'tests', 'downloads.ts'), '// helper')
  // The helper file names waitForEmail too, and is not a spec.
  fs.writeFileSync(path.join(runDir, 'tests', 'mail.ts'), 'export async function waitForEmail(options) {}')
  hoisted.spawn.mockReset()
  hoisted.spawn.mockImplementation(() => {
    const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() })
    setImmediate(() => proc.emit('close', 0, null))
    return proc
  })
})
afterEach(() => fs.rmSync(runDir, { recursive: true, force: true }))

describe('emailWaitAllowanceMs', () => {
  it('gives the longest wait and its margin for every call in every spec', () => {
    fs.writeFileSync(path.join(runDir, 'tests', 'reset.spec.ts'), WAITS(2))
    fs.writeFileSync(path.join(runDir, 'tests', 'account', 'sign-up.spec.ts'), WAITS(1))
    expect(emailWaitAllowanceMs(runDir)).toBe(3 * PER_WAIT)
  })

  it('is zero when nothing waits for an email, or there is no tests folder', () => {
    fs.writeFileSync(path.join(runDir, 'tests', 'plain.spec.ts'), WAITS(0))
    expect(emailWaitAllowanceMs(runDir)).toBe(0)
    expect(emailWaitAllowanceMs(path.join(runDir, 'missing'))).toBe(0)
  })
})

describe('runPlaywright and email waits', () => {
  const options = () => ({
    runDir, runUser: noRunUser, request: {} as never, browserConfig: {} as never, totalTests: 1, runId: 'run-1',
    onTestComplete: () => {},
  })

  it('gives the process room for a five-minute wait beyond its usual limit', async () => {
    fs.writeFileSync(path.join(runDir, 'tests', 'reset.spec.ts'), WAITS(1))
    await runPlaywright(options())
    const spawnOptions = hoisted.spawn.mock.calls[0]?.[2] as { timeout: number }
    expect(spawnOptions.timeout).toBe(BASE_SPAWN_TIMEOUT_MS + PER_WAIT)
    expect(spawnOptions.timeout).toBeGreaterThan(EMAIL_WAIT_MAX_MS)
  })

  it('keeps the usual limit when no spec waits for an email', async () => {
    fs.writeFileSync(path.join(runDir, 'tests', 'plain.spec.ts'), WAITS(0))
    await runPlaywright(options())
    expect((hoisted.spawn.mock.calls[0]?.[2] as { timeout: number }).timeout).toBe(BASE_SPAWN_TIMEOUT_MS)
  })
})
