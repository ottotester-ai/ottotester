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
