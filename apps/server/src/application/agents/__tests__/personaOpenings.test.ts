/**
 * Persona-opening convention.
 *
 * Every agent system prompt opens with a persona ("You are …"). The
 * candidate proposer's two agents (`proposer.system`, `refiner.system`) and
 * the dedup judge (`dedup.judge`) were the outliers — they opened
 * "You <verb>…" with no role noun; each now has a persona. Pin the
 * opening so a future prompt-author edit doesn't quietly drop it and reopen
 * the inconsistency. (`proposer.system`'s opening is pinned in
 * `proposerPrompt.test.ts` alongside its other body checks.)
 *
 * We assert on the code-bundled default each module registers at load — the
 * body an operator sees on a fresh deploy. `registerPromptDefault` is mocked,
 * so importing the modules records the seed body without touching Mongo.
 */
import { describe, it, expect, vi } from 'vitest'

// The shared recorder keeps each prompt's load-time registration, which a
// plain mock would lose when vitest clears mock calls before each test.
const hoisted = await vi.hoisted(async () => {
  const { promptRegistrationRecorder } = await import('@server/domain/prompts/__tests__/_promptRegistrations.js')
  return { getActive: vi.fn(), ...promptRegistrationRecorder() }
})

vi.mock('@server/domain/prompts/promptRepository.js', () => ({
  getActive: hoisted.getActive,
  registerPromptDefault: hoisted.registerPromptDefault,
}))

// DYNAMIC (not static) imports so they run AFTER `vi.mock` is applied — a
// static side-effect import is hoisted and could load the module before the
// mock is in place to record its `registerPromptDefault` call. Each import
// triggers the module's top-level registration, captured by the mock above.
await import('@server/application/candidateProposer/refinerPrompt.js')
await import('@server/application/agents/prompts/dedupJudge.prompt.js')

const registeredBody = (name: string): string => hoisted.bodyOf(name)

describe('persona openings', () => {
  it.each(['refiner.system', 'dedup.judge'])(
    '%s opens with a persona directive',
    (name) => {
      expect(registeredBody(name).startsWith('You are ')).toBe(true)
    },
  )
})
