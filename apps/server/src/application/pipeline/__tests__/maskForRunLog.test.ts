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
  return { bearers: signInValuesOf(credentials).secrets }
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
