/**
 * The sentence each agent gives when it runs out of steps, and the healer's
 * log line, which used to be the runner's bare stop word.
 */
import { describe, expect, it } from 'vitest'
import { GENERATOR_STEPS_PER_SCRIPT_LABEL, HEALER_STEPS_PER_HEAL_LABEL } from '@ottotester/shared-types'
import { outOfStepsSentence } from '@server/application/budgets/index.js'
import { healerStopWords } from '@server/application/agents/healer.js'

describe('outOfStepsSentence', () => {
  it('names the steps and the field that raises them', () => {
    expect(outOfStepsSentence({ agent: 'generator', steps: 50, before: 'wrote the test', label: GENERATOR_STEPS_PER_SCRIPT_LABEL }))
      .toBe('The generator used all 50 of its steps before it wrote the test. An owner or admin can raise "Generator iterations per script" under Settings, Run budgets.')
  })

  it('names no field for someone who cannot change budgets, only what they can do', () => {
    expect(outOfStepsSentence({ agent: 'planner', steps: 300, before: 'finished its plan', label: 'x', detail: 'That is 100 per test for 3 tests.', alternative: 'Ask for fewer tests in the run', canChangeBudgets: false }))
      .toBe('The planner used all 300 of its steps before it finished its plan. That is 100 per test for 3 tests. Ask for fewer tests in the run.')
  })
})

describe("the healer's log line when it stops", () => {
  it('is a plain sentence naming "Healer iterations per heal attempt" when it ran out of steps', () => {
    const words = healerStopWords({ stopReason: 'max_iterations' }, 20)
    expect(words).toBe(`The healer used all 20 of its steps before it fixed the test. An owner or admin can raise "${HEALER_STEPS_PER_HEAL_LABEL}" under Settings, Run budgets.`)
    expect(HEALER_STEPS_PER_HEAL_LABEL).toBe('Healer iterations per heal attempt')
  })

  it('is unchanged when it stopped for another reason', () => {
    expect(healerStopWords({ stopReason: 'error', error: 'The AI supplier refused the call' }, 20)).toBe('The AI supplier refused the call')
    expect(healerStopWords({ stopReason: 'cancelled' }, 20)).toBe('cancelled')
  })
})
