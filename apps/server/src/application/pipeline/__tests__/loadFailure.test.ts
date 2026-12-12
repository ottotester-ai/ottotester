/**
 * Locks the load-failure classifier: a run that couldn't LOAD/collect
 * its tests is an infrastructure error (loud + Sentry), while a run that RAN
 * and had assertion failures is normal (silent — never Sentry).
 */
import { describe, it, expect } from 'vitest'
import { classifyLoadFailure } from '../loadFailure.js'
import { TestSettingInvalid } from '@server/infrastructure/playwright/testUser.js'

const cleanExit = { exitCode: 0, signal: null, stderrTail: '' }

describe('classifyLoadFailure', () => {
  it('returns null when nothing was prepared (the plan/generate-only path owns that)', () => {
    expect(classifyLoadFailure({ prepared: 0, collected: 0, result: cleanExit })).toBeNull()
  })

  it('returns null for a normal run where tests RAN — even when some failed', () => {
    // prepared 3, collected 3, exit 1 (assertion failures). This is the
    // load-bearing case: assertion failures MUST classify as null so they
    // never become Sentry noise.
    expect(
      classifyLoadFailure({ prepared: 3, collected: 3, result: { exitCode: 1, signal: null, stderrTail: '' } }),
    ).toBeNull()
  })

  it('flags a spawn error — the runner never started', () => {
    const f = classifyLoadFailure({
      prepared: 2, collected: 0,
      result: { exitCode: null, signal: null, spawnError: new Error('ENOENT: npx'), stderrTail: '' },
    })
    expect(f).not.toBeNull()
    expect(f!.logDetail).toMatch(/failed to spawn/i)
  })

  it("says what is wrong with a test setting, instead of asking to try again", () => {
    const err = new TestSettingInvalid("the connection limit (TEST_CONNECTIONS_PER_SECOND) isn't a whole number from 1 to 10000. It must be one, or blank for no limit")
    const f = classifyLoadFailure({
      prepared: 2, collected: 0,
      result: { exitCode: null, signal: null, spawnError: err, stderrTail: '' },
    })
    expect(f!.operatorMessage).toBe(err.message)
    expect(f!.operatorMessage).toContain('TEST_CONNECTIONS_PER_SECOND')
    expect(f!.operatorMessage).not.toMatch(/Try again/)
  })

  it('flags prepared ≥1 but 0 collected — nothing loaded (the wrong-depth shared-set import symptom)', () => {
    const f = classifyLoadFailure({
      prepared: 2, collected: 0,
      result: { exitCode: 1, signal: null, stderrTail: "Error: Cannot find module '../shared-set'" },
    })
    expect(f).not.toBeNull()
    expect(f!.operatorMessage).toMatch(/failed to load/i)
  })

  it('flags a PARTIAL collection failure when stderr shows a load/compile error', () => {
    const f = classifyLoadFailure({
      prepared: 5, collected: 3,
      result: { exitCode: 1, signal: null, stderrTail: 'SyntaxError: Unexpected token' },
    })
    expect(f).not.toBeNull()
    expect(f!.operatorMessage).toMatch(/failed to load/i)
  })

  it('detects 0-collected even with a null result (count-based; a pass we did not capture)', () => {
    // A multi-row / healer re-run may not be the captured `result`, but the
    // count signal (prepared >=1, collected 0) still fires.
    const f = classifyLoadFailure({ prepared: 2, collected: 0, result: null })
    expect(f).not.toBeNull()
    expect(f!.operatorMessage).toMatch(/failed to load/i)
  })

  it('does NOT flag a partial gap with a clean stderr — likely skips/filtering', () => {
    // prepared 5, collected 3, no load error in stderr → could be legitimate
    // skips; must NOT false-positive into Sentry.
    expect(
      classifyLoadFailure({ prepared: 5, collected: 3, result: { exitCode: 0, signal: null, stderrTail: '' } }),
    ).toBeNull()
  })
})

describe("a load failure's reason names the files that didn't compile", () => {
  const loadErrors = [
    { message: "SyntaxError: Unexpected token (12:5)\n\n> 12 |   await page.goto('/login'", file: 'tests/login.spec.ts', line: 12 },
    { message: 'Error: Cannot find module ./helpers', file: 'tests/cart.spec.ts' },
  ]

  it('ends with each file, its line, and the compiler message, line breaks kept', () => {
    const failure = classifyLoadFailure({ prepared: 2, collected: 0, result: cleanExit, loadErrors })!
    expect(failure.headline).toBe("Couldn't run the tests — a test file didn't compile or load.")
    expect(failure.operatorMessage).toBe(
      "Couldn't run the tests — a test file didn't compile or load.\n\n" +
      "tests/login.spec.ts:12\nSyntaxError: Unexpected token (12:5)\n\n> 12 |   await page.goto('/login'\n\n" +
      'tests/cart.spec.ts\nError: Cannot find module ./helpers')
    expect(failure.loadErrors).toEqual(loadErrors)
  })

  it('adds them to a partial failure too', () => {
    const partial = classifyLoadFailure({ prepared: 3, collected: 2, result: { exitCode: 1, signal: null, stderrTail: 'SyntaxError: x' }, loadErrors })!
    expect(partial.operatorMessage).toMatch(/^Couldn't run all the tests — some of them failed to load\.\n\ntests\/login\.spec\.ts:12\n/)
  })

  it('marks a run of several data rows as partly failed when one file never compiled, though more results came back than scripts', () => {
    // Two scripts, three data rows: the file that compiled ran three times.
    const failure = classifyLoadFailure({ prepared: 2, collected: 3, result: cleanExit, loadErrors: [loadErrors[0]!] })!
    expect(failure.headline).toBe("Couldn't run all the tests — some of them failed to load.")
    expect(failure.operatorMessage).toContain("tests/login.spec.ts:12\nSyntaxError: Unexpected token (12:5)")
    expect(failure.loadErrors).toEqual([loadErrors[0]])
  })

  it("doesn't mark a run that loaded for an error that names no file", () => {
    expect(classifyLoadFailure({ prepared: 2, collected: 3, result: cleanExit, loadErrors: [{ message: 'Error: worker process exited unexpectedly' }] })).toBeNull()
  })

  it('keeps the old reason when Playwright named no file', () => {
    const failure = classifyLoadFailure({ prepared: 1, collected: 0, result: cleanExit })!
    expect(failure.operatorMessage).toBe("Couldn't run the tests — a test failed to load (usually a broken import or a script that won't compile).")
    expect(failure.loadErrors).toEqual([])
  })
})
