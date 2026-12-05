/**
 * assertAgentPromptPresent — the run-trigger agent-prompt guard.
 *
 * Pins the rule the entry points (v1 + in-app run routes, scheduler) and
 * the orchestrator backstop all share: a generate-mode run requires a
 * non-empty `aiInstructions`; replay + resume are exempt.
 */
import { describe, it, expect } from 'vitest'
import { assertAgentPromptPresent, AgentPromptRequiredError } from '../orchestrator.js'

/** Minimal request shaped to the guard's param type. */
function req(o: {
  aiInstructions?: string
  testCaseIds?: string[]
  resumeMode?: boolean
  pickedCandidateIds?: string[]
}): Parameters<typeof assertAgentPromptPresent>[0] {
  return o as unknown as Parameters<typeof assertAgentPromptPresent>[0]
}

describe('assertAgentPromptPresent', () => {
  it('throws a 400 AgentPromptRequiredError for a generate-mode run with no prompt', () => {
    for (const aiInstructions of [undefined, '', '   \n\t  ']) {
      let thrown: unknown
      try {
        assertAgentPromptPresent(req({ aiInstructions }))
      } catch (e) {
        thrown = e
      }
      expect(thrown).toBeInstanceOf(AgentPromptRequiredError)
      expect((thrown as AgentPromptRequiredError).status).toBe(400)
      expect((thrown as AgentPromptRequiredError).code).toBe('aiInstructions-required')
    }
  })

  it('admits a generate-mode run with a non-empty prompt', () => {
    expect(() => assertAgentPromptPresent(req({ aiInstructions: 'Test the checkout flow' }))).not.toThrow()
  })

  it('exempts a replay run (non-empty testCaseIds) even with no prompt', () => {
    expect(() => assertAgentPromptPresent(req({ testCaseIds: ['tc-1'], aiInstructions: '' }))).not.toThrow()
  })

  it('exempts a resume run (resumeMode) even with no prompt', () => {
    expect(() => assertAgentPromptPresent(req({ resumeMode: true, aiInstructions: '' }))).not.toThrow()
  })

  // The authoritative signal is the template kind when the caller
  // has it. A replay template with suiteId='__all__' resolves to
  // testCaseIds:[], which the heuristic would misread as generate-mode.
  it('with kind="replay", exempts a run even when testCaseIds is empty (suiteId=__all__)', () => {
    expect(() => assertAgentPromptPresent(req({ testCaseIds: [], aiInstructions: '' }), 'replay')).not.toThrow()
  })

  it('with kind="generation", enforces even when testCaseIds is non-empty', () => {
    expect(() =>
      assertAgentPromptPresent(req({ testCaseIds: ['tc-1'], aiInstructions: '' }), 'generation'),
    ).toThrow(AgentPromptRequiredError)
  })

  // Pick-and-go: explicit candidate picks ARE the instruction,
  // so a generation run carrying them is exempt from the prompt
  // requirement even with an empty box.
  it('exempts a generation run with picked candidates and an empty prompt', () => {
    expect(() =>
      assertAgentPromptPresent(req({ pickedCandidateIds: ['cand-1'], aiInstructions: '' }), 'generation'),
    ).not.toThrow()
  })

  it('still throws for a generation run with neither picks nor a prompt', () => {
    expect(() =>
      assertAgentPromptPresent(req({ pickedCandidateIds: [], aiInstructions: '' }), 'generation'),
    ).toThrow(AgentPromptRequiredError)
  })
})
