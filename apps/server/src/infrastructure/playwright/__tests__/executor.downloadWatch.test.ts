/**
 * `runPlaywright` adds the download watcher to every spec before every
 * run, and refuses to start a run whose folder has specs but no helper
 * file, rather than running its tests unchecked. Spawning is replaced, so
 * no Playwright runs; the watcher in a real run is checked in
 * `downloadHelper.realRun.test.ts`.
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
const { DOWNLOAD_WATCH_MARKER } = await import('../downloadWatch.js')

const SPEC = `import { test } from '@playwright/test'\ntest('a', async () => {})\n`

let runDir = ''
beforeEach(() => {
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'executor-downloads-'))
  fs.mkdirSync(path.join(runDir, 'tests', '_fixtures'), { recursive: true })
  fs.writeFileSync(path.join(runDir, 'tests', 'a.spec.ts'), SPEC)
  fs.writeFileSync(path.join(runDir, 'tests', '_fixtures', 'sign-in.spec.ts'), SPEC)
  hoisted.spawn.mockReset()
  hoisted.spawn.mockImplementation(() => {
    const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() })
    setImmediate(() => proc.emit('close', 0, null))
    return proc
  })
})
afterEach(() => fs.rmSync(runDir, { recursive: true, force: true }))

const options = () => ({
  runDir, runUser: noRunUser, request: {} as never, browserConfig: {} as never, totalTests: 1, runId: 'run-1',
  onTestComplete: () => {},
})

describe('runPlaywright and downloaded files', () => {
  it('adds the download watcher to every spec before it starts Playwright', async () => {
    fs.writeFileSync(path.join(runDir, 'tests', 'downloads.ts'), '// helper')
    const out = await runPlaywright(options())
    expect(out.spawnError).toBeUndefined()
    expect(hoisted.spawn).toHaveBeenCalledTimes(1)
    expect(fs.readFileSync(path.join(runDir, 'tests', 'a.spec.ts'), 'utf-8')).toContain(DOWNLOAD_WATCH_MARKER)
    expect(fs.readFileSync(path.join(runDir, 'tests', '_fixtures', 'sign-in.spec.ts'), 'utf-8')).toContain(`from '../downloads'`)
  })

  it('does not start a run whose folder has no helper file, and says why', async () => {
    const out = await runPlaywright(options())
    expect(out.spawnError?.message).toBe("The run folder has no tests/downloads.ts, which checks downloaded files for viruses, so its tests can't run.")
    expect(hoisted.spawn).not.toHaveBeenCalled()
  })
})
