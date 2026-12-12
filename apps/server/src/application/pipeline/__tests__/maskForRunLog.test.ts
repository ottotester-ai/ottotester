/**
 * The run log masks a run's secrets and shows its sign-in usernames: a
 * test's result can depend on which username signed in. `maskForRunLog` is
 * the rule `log()` applies to every line, saved and streamed; the secrets
 * come from the one collector, `signInValuesOf`, as the run start takes them.
 */
import { describe, expect, it } from 'vitest'
import { signInValuesOf } from '@server/infrastructure/crypto/sanitizeBearers.js'

const { maskForRunLog, maskWordsForRunLog } = await import('@server/application/pipeline/orchestrator.js')

const USERNAME = 'librarian@example.test'
const PASSWORD = 'Shelf-Key-2291'
const credentials = [{ steps: [{ username: USERNAME, password: PASSWORD }] }]

/** The run's masked list as the run start sets it. */
function runOf() {
  return { bearers: signInValuesOf(credentials) }
}

describe('maskForRunLog', () => {
  it('masks the password and shows the username', () => {
    expect(maskForRunLog(`Signed in as ${USERNAME} with ${PASSWORD}.`, runOf())).toBe(`Signed in as ${USERNAME} with ***.`)
  })

  it('masks a password anywhere, even inside a word', () => {
    expect(maskForRunLog(`typed x${PASSWORD}x`, runOf())).toBe('typed x***x')
  })

  it('leaves the username off the masked list', () => {
    expect(runOf().bearers).toEqual([PASSWORD])
  })

  it('leaves a line as it is before the run is known', () => {
    expect(maskForRunLog(`Typed ${PASSWORD}`, undefined)).toBe(`Typed ${PASSWORD}`)
  })
})

describe('maskWordsForRunLog', () => {
  it("masks a line's test and step words by the same rule, and leaves its stage and result", () => {
    const words = { stage: 'run' as const, result: 'failed' as const, test: `Sign in as ${USERNAME}`, stepNumber: 2, stepWords: `Type ${PASSWORD}` }
    expect(maskWordsForRunLog(words, runOf())).toEqual({ stage: 'run', result: 'failed', test: `Sign in as ${USERNAME}`, stepNumber: 2, stepWords: 'Type ***' })
    expect(maskWordsForRunLog(undefined, runOf())).toBeUndefined()
  })
})

describe("each kind of line that quotes someone else's words", () => {
  // A value of a Test Data Set marked secret joins the list at run start,
  // as a password does.
  // Joined at run time, so the secret scan never sees a value shaped like one.
  const SECRET_DATA = ['ACCT', 'not', 'real'].join('-')
  const runDir = '/srv/ottotester/data/runs/run-1'
  const run = { bearers: [...signInValuesOf(credentials), SECRET_DATA], runDir }
  const said = `Expected "${PASSWORD}" or "${SECRET_DATA}"\n    at ${runDir}/tests/login.spec.ts:12:5`

  /** What `log()` saves and streams for the line built from `parts`. */
  async function shown(parts: import('../runLogLines.js').RunLogParts): Promise<string> {
    const { runLogLine } = await import('../runLogLines.js')
    return maskForRunLog(runLogLine(parts), run)
  }

  function expectMasked(line: string) {
    expect(line).not.toContain(PASSWORD)
    expect(line).not.toContain(SECRET_DATA)
    expect(line).not.toContain(runDir)
    expect(line).toContain('Expected "***" or "***"')
    expect(line).toContain('at tests/login.spec.ts:12:5')
  }

  it("masks a failed test's Playwright error", async () => {
    const { failedTestParts, testRanParts } = await import('../runLogLines.js')
    expectMasked(await shown(failedTestParts('run', { name: 'Sign in', status: 'failed', error: said }, undefined)!))
    expectMasked(await shown(testRanParts('repair', 'Sign in', false, 30, said)))
  })

  it("masks a compiler's message, and names the file from the test folder", async () => {
    const { loadErrorParts } = await import('../runLogLines.js')
    const line = await shown(loadErrorParts({ message: said, file: 'tests/login.spec.ts', line: 12 }))
    expectMasked(line)
    expect(line).toMatch(/^run · error · tests\/login\.spec\.ts:12 didn't compile or load/)
  })

  it("masks what the AI supplier said, under a skipped review and a failed agent call", async () => {
    const { errorText, reviewSkippedParts, supplierSaid } = await import('../runLogLines.js')
    const why = { kind: 'call-failed' as const, supplierSaid: supplierSaid(new Error(said)) }
    expectMasked(await shown(reviewSkippedParts('plan-quality', why)))
    expectMasked(await shown({ stage: 'plan', result: 'error', said: ["The AI model's call failed"], text: errorText(supplierSaid(new Error(said)), false) }))
  })

  it("masks the run's saved reason when a test file didn't compile", async () => {
    const { classifyLoadFailure } = await import('../loadFailure.js')
    const failure = classifyLoadFailure({ prepared: 1, collected: 0, result: null, loadErrors: [{ message: said, file: 'tests/login.spec.ts', line: 12 }] })!
    const reason = maskForRunLog(failure.operatorMessage, run)
    expectMasked(reason)
    expect(reason).toContain('tests/login.spec.ts:12\n')
  })
})

describe('a secret where a cut falls', () => {
  // Joined at run time, so the secret scan never sees a value shaped like one.
  const SECRET = ['Shelf', 'Key', 'not', 'real'].join('-')

  it('is masked before any cut, so no start of it shows: the log, the streamed test error and the supplier text', async () => {
    const { registerActiveBearers } = await import('@server/infrastructure/observability/redaction.js')
    const { errorText, LINE_TEXT_LIMIT } = await import('../runLogLines.js')
    const { streamedResultToTestResult } = await import('@server/infrastructure/playwright/executor.js')
    const { supplierErrorText } = await import('@server/infrastructure/llm/index.js')
    const dispose = registerActiveBearers([SECRET])
    try {
      // The secret starts four characters before each limit.
      const across = (limit: number) => `${'x'.repeat(limit - 4)}${SECRET}${'y'.repeat(50)}`
      const start = SECRET.slice(0, 4)

      const shown = errorText(across(LINE_TEXT_LIMIT), false)!
      expect(shown.endsWith('… (cut)')).toBe(true)
      expect(shown).not.toContain(start)

      const streamed = streamedResultToTestResult({ title: 'T', status: 'failed', duration: 1, error: across(LINE_TEXT_LIMIT) } as never, 'run-1', '/no/run')
      expect(streamed.error).not.toContain(start)

      expect(supplierErrorText(new Error(across(2_000)))).not.toContain(start)
    } finally {
      dispose()
    }
  })
})

describe("paths outside the run's and the server's folders", () => {
  it('are cut to their file name in the error text, and left as written in the line\'s words', async () => {
    const { trimServerPaths } = await import('../runLogLines.js')
    const line = "run · failed · test: Open /loans/2/edit · it stopped with an error\n" +
      "Error: browserType.launch: Executable doesn't exist at /ms-playwright/chromium-1255/chrome-linux/chrome\n" +
      '    at /usr/lib/node_modules/x/index.js:12:5\n' +
      '    at C:\\builds\\agent\\x.js:3\n' +
      'Expected URL "/loans" and page "https://app.test/a/b.js"'
    expect(trimServerPaths(line, '/srv/runs/r1', '/app')).toBe(
      "run · failed · test: Open /loans/2/edit · it stopped with an error\n" +
      "Error: browserType.launch: Executable doesn't exist at chrome\n" +
      '    at index.js:12:5\n' +
      '    at x.js:3\n' +
      'Expected URL "/loans" and page "https://app.test/a/b.js"')
  })
})
