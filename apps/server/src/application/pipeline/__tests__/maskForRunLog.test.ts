/**
 * The run log masks a run's sign-in usernames as well as its secrets, while
 * the agents' hidden list keeps only the secrets. `maskForRunLog` is the rule
 * `log()` applies to every line, saved and streamed; the lists come from the
 * one collector, `signInValuesOf`, as the run start builds them.
 */
import { describe, expect, it } from 'vitest'
import { signInValuesOf } from '@server/infrastructure/crypto/sanitizeBearers.js'

const { maskForRunLog } = await import('@server/application/pipeline/orchestrator.js')

const USERNAME = 'librarian@example.test'
const PASSWORD = 'Shelf-Key-2291'
const credentials = [{ steps: [{ username: USERNAME, password: PASSWORD }] }]

/** The two lists as the run start sets them. */
function runOf() {
  const { secrets, usernames } = signInValuesOf(credentials)
  return { bearers: secrets, logOnlyValues: usernames }
}

describe('maskForRunLog', () => {
  it('masks both the username and the password in a line', () => {
    expect(maskForRunLog(`Signed in as ${USERNAME} with ${PASSWORD}.`, runOf())).toBe('Signed in as *** with ***.')
  })

  it('leaves the username off the list the agents hide', () => {
    const run = runOf()
    expect(run.bearers).toEqual([PASSWORD])
    expect(run.bearers).not.toContain(USERNAME)
  })

  it('leaves a line as it is before the run is known', () => {
    expect(maskForRunLog(`Signed in as ${USERNAME}`, undefined)).toBe(`Signed in as ${USERNAME}`)
  })

  it('masks a username only as a whole word, and a password anywhere', () => {
    const run = { bearers: ['hunter22'], logOnlyValues: ['admin'] }
    expect(maskForRunLog('Signed in as admin on the administrator page, for admins', run))
      .toBe('Signed in as *** on the administrator page, for admins')
    expect(maskForRunLog('typed xhunter22x', run)).toBe('typed x***x')
  })
})

describe('maskWordsForRunLog', () => {
  it("masks a line's test and step words by the same rule, and leaves its stage and result", async () => {
    const { maskWordsForRunLog } = await import('@server/application/pipeline/orchestrator.js')
    const words = { stage: 'run' as const, result: 'failed' as const, test: `Sign in as ${USERNAME}`, stepNumber: 2, stepWords: `Type ${PASSWORD}` }
    expect(maskWordsForRunLog(words, runOf())).toEqual({ stage: 'run', result: 'failed', test: 'Sign in as ***', stepNumber: 2, stepWords: 'Type ***' })
    expect(maskWordsForRunLog(undefined, runOf())).toBeUndefined()
  })
})
