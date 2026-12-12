/**
 * `parseFailuresFromResultsJson` — ANSI sanitation at the parse source.
 *
 * Playwright's colorized reporter leaks raw ANSI escape sequences into
 * the error text it writes to results.json. Stripping them here keeps
 * `failure.error` clean for every downstream consumer — RAG retrieval
 * queries, run logs, hint-extraction prompts, the `hintRetrievals`
 * audit log — without each one re-patching the same noise.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { parseFailuresFromResultsJson, parseLoadErrorsFromResultsJson, specPathOf } from '@server/application/pipeline/resultParser.js'
import { runOutputDir } from '@server/infrastructure/playwright/runFolderNames.js'

/** ESC — kept out of the literal source so editors / git don't mangle it. */
const ESC = '\x1b'

let runDir: string

beforeEach(() => {
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'result-parser-'))
  fs.mkdirSync(runOutputDir(runDir))
})

afterEach(() => {
  try { fs.rmSync(runDir, { recursive: true, force: true }) } catch { /* best effort */ }
})

function writeResultsJson(errorMessage: string) {
  const results = {
    suites: [
      {
        file: 'health/filter.spec.ts',
        specs: [
          {
            title: 'Subscriber can filter Health articles by category',
            tests: [
              {
                results: [
                  { status: 'failed', error: { message: errorMessage } },
                ],
              },
            ],
          },
        ],
      },
    ],
  }
  fs.writeFileSync(path.join(runOutputDir(runDir), 'results.json'), JSON.stringify(results))
}

describe('parseFailuresFromResultsJson — ANSI sanitation', () => {
  it('strips ANSI escape codes from the captured error text', () => {
    // The exact shape observed on the G2X run — a colorized timeout line.
    writeResultsJson(`${ESC}[31mTest timeout of 10000ms exceeded.${ESC}[39m`)

    const failures = parseFailuresFromResultsJson(runDir)

    expect(failures).toHaveLength(1)
    expect(failures[0].error).toBe('Test timeout of 10000ms exceeded.')
    // No escape bytes and no orphaned `[NNm` SGR markers left behind.
    expect(failures[0].error).not.toContain(ESC)
    expect(failures[0].error).not.toMatch(/\[\d+m/)
  })

  it('leaves clean error text untouched', () => {
    writeResultsJson('locator.click: Target closed')

    const failures = parseFailuresFromResultsJson(runDir)

    expect(failures[0].error).toBe('locator.click: Target closed')
  })

  it('still extracts failedLine / failedSelector from a colorized error', () => {
    // The line + selector regexes must see the sanitized text, so they
    // run after the strip.
    writeResultsJson(
      `${ESC}[2m  at ${ESC}[22mhealth/filter.spec.ts:12:34\n` +
      `${ESC}[31mwaiting for getByRole("button")${ESC}[39m`,
    )

    const failures = parseFailuresFromResultsJson(runDir)

    expect(failures[0].failedLine).toBe(12)
    expect(failures[0].failedSelector).toBe('getByRole("button")')
  })
})

describe('a narrowed check\'s own results.json', () => {
  it('is read from the path given, with each failure\'s file still relative to the run folder', () => {
    const own = path.join(runOutputDir(runDir), '.artifacts', 'check', 'heal-1')
    fs.mkdirSync(own, { recursive: true })
    fs.writeFileSync(path.join(own, 'results.json'), JSON.stringify({
      suites: [{ file: 'employees/add.spec.ts', specs: [
        { title: 'Add a new employee', tests: [{ results: [{ status: 'failed', error: { message: 'Timed out' } }] }] },
      ] }],
    }))
    expect(parseFailuresFromResultsJson(runDir)).toEqual([])
    expect(parseFailuresFromResultsJson(runDir, path.join(own, 'results.json'))).toEqual([
      expect.objectContaining({ file: path.join('tests', 'employees/add.spec.ts'), testName: 'Add a new employee', error: 'Timed out' }),
    ])
  })
})

describe('specPathOf', () => {
  it('reads a result\'s absolute file and a failure\'s relative one as the same spec', () => {
    const spec = path.join(runDir, 'tests', 'employees', 'add.spec.ts')
    expect(specPathOf(runDir, { file: spec })).toBe(path.resolve(spec))
    expect(specPathOf(runDir, { file: path.join('tests', 'employees/add.spec.ts') })).toBe(path.resolve(spec))
    expect(specPathOf(runDir, {})).toBeUndefined()
  })
})

describe('when the failing execution started', () => {
  const write = (result: Record<string, unknown>) =>
    fs.writeFileSync(path.join(runOutputDir(runDir), 'results.json'), JSON.stringify({
      suites: [{ file: 'account/reset.spec.ts', specs: [{ title: 'Reset a password', tests: [{ results: [{ status: 'failed', error: { message: 'No email arrived' }, ...result }] }] }] }],
    }))

  it("comes from the result's startTime, for the healer's mailbox window", () => {
    write({ startTime: '2026-01-31T09:00:00.000Z' })
    expect(parseFailuresFromResultsJson(runDir)[0]).toMatchObject({ testName: 'Reset a password', startedAt: '2026-01-31T09:00:00.000Z' })
  })

  it('is left out when the result has no usable startTime', () => {
    write({})
    expect(parseFailuresFromResultsJson(runDir)[0]).not.toHaveProperty('startedAt')
    write({ startTime: 'not a time' })
    expect(parseFailuresFromResultsJson(runDir)[0]).not.toHaveProperty('startedAt')
  })
})

describe('parseLoadErrorsFromResultsJson', () => {
  /** A results.json whose top-level `errors` are as Playwright writes them
   * for a file that won't compile: the file absolute, color codes in. */
  function writeTopLevelErrors(errors: unknown[]) {
    fs.writeFileSync(path.join(runOutputDir(runDir), 'results.json'), JSON.stringify({ suites: [], errors }))
  }

  it('reads each file that did not compile, from the test folder, with its line and message', () => {
    const file = path.join(runDir, 'tests', 'login.spec.ts')
    writeTopLevelErrors([{
      message: `\u001b[31mSyntaxError: ${file}: Unexpected token (12:5)\u001b[39m`,
      // Playwright keeps the code around the line apart from the message.
      snippet: "   at login.spec.ts:12\n\n  11 | test('Sign in', async ({ page }) => {\n\u001b[31m> 12 |\u001b[39m   await page.goto('/login'\n     |   ^\n",
      location: { file, line: 12, column: 5 },
    }])
    expect(parseLoadErrorsFromResultsJson(runDir)).toEqual([{
      message: `SyntaxError: ${file}: Unexpected token (12:5)\n\n   at login.spec.ts:12\n\n  11 | test('Sign in', async ({ page }) => {\n> 12 |   await page.goto('/login'\n     |   ^`,
      file: 'tests/login.spec.ts',
      line: 12,
      column: 5,
    }])
  })

  it('names a file outside the run folder by its name alone, and keeps an error with no place', () => {
    writeTopLevelErrors([
      { message: 'Error: bad config', location: { file: '/somewhere/else/playwright.config.ts', line: 3 } },
      { message: 'Error: worker crashed' },
      { message: '' },
    ])
    expect(parseLoadErrorsFromResultsJson(runDir)).toEqual([
      { message: 'Error: bad config', file: 'playwright.config.ts', line: 3 },
      { message: 'Error: worker crashed' },
    ])
  })

  it('is empty with no results.json, one that is not JSON, or one with no errors', () => {
    expect(parseLoadErrorsFromResultsJson(runDir)).toEqual([])
    fs.writeFileSync(path.join(runOutputDir(runDir), 'results.json'), '{not json')
    expect(parseLoadErrorsFromResultsJson(runDir)).toEqual([])
    writeTopLevelErrors([])
    expect(parseLoadErrorsFromResultsJson(runDir)).toEqual([])
  })
})
