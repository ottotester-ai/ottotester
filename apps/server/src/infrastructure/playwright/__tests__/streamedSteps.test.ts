/**
 * Each step a test's script wrote with test.step reaches the run as it ends:
 * the streaming reporter writes a TEST_STEP line for each top-level step, and
 * none for a hook's step or a step inside another. The run reads it with the
 * error masked before it is cut, as a test's error is.
 *
 * The reporter part runs real Playwright, with the real reporter code
 * (`STREAMING_REPORTER_CODE`), on a spec that needs no browser.
 */
import { describe, it, expect } from 'vitest'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { STREAMING_REPORTER_CODE } from '@server/infrastructure/playwright/index.js'
import { ensureNodeModulesLink, streamedStepToTestStep, type StreamedStep } from '@server/infrastructure/playwright/executor.js'
import { MAX_ERROR_MESSAGE_BYTES } from '@server/infrastructure/playwright/resultsReporter.js'
import { registerActiveBearers } from '@server/infrastructure/observability/redaction.js'

const cli = () => path.join(path.dirname(createRequire(import.meta.url).resolve('@playwright/test/package.json')), 'cli.js')

const SPEC = `
import { test, expect } from '@playwright/test'

test.beforeEach(async () => {
  await test.step('A hook step', async () => {})
})

test('Sort loans', async () => {
  await test.step('Open the loans page', async () => {
    await test.step('A step inside a step', async () => {})
  })
  await test.step('Click Search', async () => {
    expect('Open').toBe('Returned')
  })
})

test('No steps at all', async () => {
  expect(1).toBe(1)
})
`

/** The TEST_STEP lines real Playwright writes for `SPEC`. */
async function streamedSteps(): Promise<StreamedStep[]> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'streamed-steps-'))
  try {
    fs.mkdirSync(path.join(dir, 'tests'))
    fs.mkdirSync(path.join(dir, 'out'))
    fs.writeFileSync(path.join(dir, 'tests', 'loans.spec.ts'), SPEC)
    fs.writeFileSync(path.join(dir, 'streaming-reporter.cjs'), STREAMING_REPORTER_CODE)
    fs.writeFileSync(path.join(dir, 'playwright.config.ts'), "import { defineConfig } from '@playwright/test'\nexport default defineConfig({ testDir: './tests', reporter: [['./streaming-reporter.cjs']] })\n")
    ensureNodeModulesLink(dir)
    const stdout = await new Promise<string>((resolve) => {
      let out = ''
      const child = spawn(process.execPath, [cli(), 'test', '--config=playwright.config.ts', '--workers=1'], { cwd: dir })
      child.stdout.on('data', (c: Buffer) => { out += c.toString() })
      child.on('close', () => resolve(out))
    })
    return stdout.split('\n').filter((l) => l.startsWith('TEST_STEP:')).map((l) => JSON.parse(l.slice('TEST_STEP:'.length)) as StreamedStep)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

describe("a test's steps, as the streaming reporter sends them", () => {
  it('writes one line per top-level test.step, none for a hook or a step inside a step, and none for a test without steps', async () => {
    const steps = await streamedSteps()
    expect(steps.map((s) => [s.testTitle, s.title, typeof s.error])).toEqual([
      ['Sort loans', 'Open the loans page', 'undefined'],
      ['Sort loans', 'Click Search', 'string'],
    ])
    expect(steps[1]!.error).toContain('Returned')
    expect(steps.every((s) => s.file?.endsWith('loans.spec.ts'))).toBe(true)
  }, 60_000)
})

describe('a streamed step, as the run reads it', () => {
  it('masks the error before it is cut, and marks it failed', () => {
    // Joined at run time, so the secret scan never sees a value shaped like one.
    const secret = ['Shelf', 'Key', 'not', 'real'].join('-')
    const dispose = registerActiveBearers([secret])
    try {
      const step = streamedStepToTestStep({ testTitle: 'T', title: 'Sign in', duration: 1200, error: `\u001b[31m${'x'.repeat(MAX_ERROR_MESSAGE_BYTES - 4)}${secret}\u001b[39m` }, '/no/run')
      expect(step.passed).toBe(false)
      expect(step.durationMs).toBe(1200)
      expect(step.error).not.toContain(secret.slice(0, 4))
      expect(step.error).not.toContain('\u001b[')
    } finally {
      dispose()
    }
    expect(streamedStepToTestStep({ testTitle: 'T', title: 'Open', duration: 5 }, '/no/run')).toEqual({ testTitle: 'T', title: 'Open', passed: true, durationMs: 5 })
  })
})
