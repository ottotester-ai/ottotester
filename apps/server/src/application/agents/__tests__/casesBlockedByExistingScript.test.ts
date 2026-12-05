/**
 * Which existing scripts stop the test writer from writing a test again.
 * A failing script never blocks. A test a person set back to 'planned' by
 * changing its steps is rewritten whatever its script's health, except a
 * fixture, which the planner can reset to 'planned' on its own drift.
 */
import { describe, it, expect } from 'vitest'
import { casesBlockedByExistingScript } from '@server/application/agents/generator.js'

const tc = (id: string, status: string, type = 'test') => ({ _id: id, status, type }) as never

describe('casesBlockedByExistingScript', () => {
  it('lets a planned test through whether its script is passing, unknown or failing', () => {
    const blocked = casesBlockedByExistingScript(
      [tc('pass', 'planned'), tc('unknown', 'planned'), tc('fail', 'planned')],
      [
        { testCaseId: 'pass', healthStatus: 'passing' },
        { testCaseId: 'unknown' },
        { testCaseId: 'fail', healthStatus: 'failing' },
      ],
    )
    expect([...blocked]).toEqual([])
  })

  it('still blocks a written test whose script is passing or unknown, and never a failing one', () => {
    const blocked = casesBlockedByExistingScript(
      [tc('pass', 'scripted'), tc('unknown', 'scripted'), tc('fail', 'scripted')],
      [
        { testCaseId: 'pass', healthStatus: 'passing' },
        { testCaseId: 'unknown' },
        { testCaseId: 'fail', healthStatus: 'failing' },
      ],
    )
    expect([...blocked].sort()).toEqual(['pass', 'unknown'])
  })

  it('still blocks a planned fixture with a working script', () => {
    const blocked = casesBlockedByExistingScript(
      [tc('signin', 'planned', 'fixture')],
      [{ testCaseId: 'signin', healthStatus: 'passing' }],
    )
    expect([...blocked]).toEqual(['signin'])
  })
})
