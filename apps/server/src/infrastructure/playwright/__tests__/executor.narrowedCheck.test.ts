/**
 * `runPlaywright`'s narrowed check (`only`): it writes its own config
 * beside the run's, starts its report folder empty, names its files on the
 * command line, and refuses a file name the shell or Playwright could read
 * as anything but a plain path. That Playwright then runs the named files'
 * prerequisites, and leaves the run's own report alone, is checked against
 * real Playwright in `chainOrder.realRun.test.ts`.
 */
import { noRunUser } from './_runUser.js'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const hoisted = vi.hoisted(() => ({ spawn: vi.fn() }))
vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: hoisted.spawn,
}))

const { runPlaywright, isNarrowableSpecFile } = await import('../executor.js')
const { runOutputDir, RUN_OUTPUT_FOLDER: OUT } = await import('../runFolderNames.js')

let runDir = ''
beforeEach(() => {
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'narrowed-check-'))
  hoisted.spawn.mockReset()
  hoisted.spawn.mockImplementation(() => {
    const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() })
    setImmediate(() => proc.emit('close', 0, null))
    return proc
  })
})
afterEach(() => fs.rmSync(runDir, { recursive: true, force: true }))

const options = (only?: { files: readonly string[]; reportDir: string }) => ({
  runDir, runUser: noRunUser, request: {} as never, browserConfig: {} as never, totalTests: 1, runId: 'run-1',
  onTestComplete: () => {}, ...(only ? { only } : {}),
})

describe('a narrowed check', () => {
  it('runs its own config with the files named, and starts its report folder empty', async () => {
    const reportDir = path.join('.artifacts', 'check', 'heal-1')
    fs.mkdirSync(path.join(runOutputDir(runDir), reportDir), { recursive: true })
    fs.writeFileSync(path.join(runOutputDir(runDir), reportDir, 'results.json'), '{"left":"by an earlier check"}')

    const out = await runPlaywright(options({ files: ['tests/add.spec.ts', 'tests\\edit.spec.ts'], reportDir }))

    expect(out.spawnError).toBeUndefined()
    expect(hoisted.spawn.mock.calls[0]![1]).toEqual(['playwright', 'test', '--config=playwright.config.check.ts', 'tests/add.spec.ts', 'tests/edit.spec.ts'])
    const config = fs.readFileSync(path.join(runDir, 'playwright.config.check.ts'), 'utf8')
    expect(config).toContain("import base from './playwright.config'")
    expect(config).toContain(`outputFile: '${OUT}/.artifacts/check/heal-1/results.json'`)
    expect(config).toContain(`outputFolder: '${OUT}/.artifacts/check/heal-1/html-report'`)
    // The run's history and totals are never replaced by a check of a few tests.
    expect(config).toContain("name !== './results-reporter.cjs'")
    expect(fs.existsSync(path.join(runOutputDir(runDir), reportDir, 'results.json'))).toBe(false)
  })

  it('refuses a file name that isn\'t a plain path, and starts nothing', async () => {
    const out = await runPlaywright(options({ files: ['tests/add $(rm -rf).spec.ts'], reportDir: 'check' }))
    expect(out.spawnError?.message).toContain("a narrowed check can't name")
    expect(hoisted.spawn).not.toHaveBeenCalled()
  })

  it('runs the run\'s own config, naming nothing, when not narrowed', async () => {
    await runPlaywright(options())
    expect(hoisted.spawn.mock.calls[0]![1]).toEqual(['playwright', 'test', '--config=playwright.config.ts'])
  })
})

// A later data row's pass: every test, its reports in the row's own folder,
// its results still saved.
describe('a pass with its own report folder', () => {
  it('runs every test through its own config, keeps the results reporter, and starts the folder empty', async () => {
    const reportDir = 'rows/row-2'
    fs.mkdirSync(path.join(runOutputDir(runDir), reportDir, 'html-report'), { recursive: true })
    fs.writeFileSync(path.join(runOutputDir(runDir), reportDir, 'results.json'), '{"left":"by an earlier run"}')

    const out = await runPlaywright({ ...options(), reportDir })

    expect(out.spawnError).toBeUndefined()
    expect(hoisted.spawn.mock.calls[0]![1]).toEqual(['playwright', 'test', '--config=playwright.config.pass.ts'])
    const config = fs.readFileSync(path.join(runDir, 'playwright.config.pass.ts'), 'utf8')
    expect(config).toContain("import base from './playwright.config'")
    expect(config).toContain(`outputDir: '${OUT}/rows/row-2/test-results'`)
    expect(config).toContain(`outputFile: '${OUT}/rows/row-2/results.json'`)
    expect(config).toContain(`outputFolder: '${OUT}/rows/row-2/html-report'`)
    // Its results are the run's, so they are still saved.
    expect(config).not.toContain('results-reporter.cjs')
    expect(fs.existsSync(path.join(runOutputDir(runDir), reportDir, 'results.json'))).toBe(false)
    expect(fs.existsSync(path.join(runDir, 'playwright.config.check.ts'))).toBe(false)
  })

  it('is a narrowed check when both are given', async () => {
    await runPlaywright({ ...options({ files: ['tests/add.spec.ts'], reportDir: 'check' }), reportDir: 'rows/row-2' })
    expect(hoisted.spawn.mock.calls[0]![1]).toEqual(['playwright', 'test', '--config=playwright.config.check.ts', 'tests/add.spec.ts'])
    expect(fs.existsSync(path.join(runDir, 'playwright.config.pass.ts'))).toBe(false)
  })
})

describe('isNarrowableSpecFile', () => {
  it('takes a plain path of letters, digits, dots, dashes, underscores and slashes', () => {
    expect(isNarrowableSpecFile('tests/make-the-employee-active.spec.ts')).toBe(true)
    expect(isNarrowableSpecFile('tests/_fixtures/sign_in.spec.ts')).toBe(true)
  })

  it('refuses spaces, quotes, shell marks, a step out of the folder and a leading dash, which Playwright reads as a flag', () => {
    for (const file of ['tests/a b.spec.ts', "tests/a'.spec.ts", 'tests/$x.spec.ts', 'tests/a;b.spec.ts', '../outside.spec.ts', 'tests/(a).spec.ts', '--grep=x', '-x.spec.ts']) {
      expect([file, isNarrowableSpecFile(file)]).toEqual([file, false])
    }
  })
})
