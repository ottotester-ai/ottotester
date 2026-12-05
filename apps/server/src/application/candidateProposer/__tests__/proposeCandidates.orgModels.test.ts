/**
 * proposeCandidates — per-org model tier wiring.
 *
 * Verifies the proposer forwards its injected `orgAgentModels` to
 * `resolveAgentConfig` (so a plan/org-set proposer model is what the
 * proposer resolves to), and that it routes through the single LLM gate
 * (`callLlm`) in structured mode. Mocks the gate + the resolver +
 * the prompt builders — which also cuts the transitive `@sentry/node`
 * import, so this runs locally (unlike most agent-path tests).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const hoisted = vi.hoisted(() => ({
  resolveAgentConfig: vi.fn(),
  callLlm: vi.fn(),
}))

vi.mock('@server/infrastructure/llm/index.js', () => ({ callLlm: hoisted.callLlm }))
vi.mock('@server/application/agents/resolveAgentConfig.js', () => ({
  resolveAgentConfig: hoisted.resolveAgentConfig,
}))
vi.mock('@server/application/candidateProposer/proposerPrompt.js', () => ({
  buildProposerSystemPrompt: vi.fn(async () => ({ body: 'sys', versionId: null })),
  buildProposerUserPrompt: vi.fn(() => 'user'),
  PROPOSER_VERSION: 'propose-candidates@2',
}))

const { proposeCandidates } = await import('@server/application/candidateProposer/proposeCandidates.js')

beforeEach(() => {
  hoisted.resolveAgentConfig.mockReset().mockReturnValue({
    model: 'anthropic:claude-x',
    modelSource: 'org',
    temperature: undefined,
    temperatureSource: 'unset',
  })
  // The gate's structured-mode result shape: the parsed `object`
  // + the rest of the LlmCallResult the proposer ignores. The object
  // carries the schema-defaulted `backgroundContext: ''` (the real gate
  // validates against ProposerOutputSchema, which defaults it), and the
  // usage is the full NormalizedUsage shape — both kept faithful to the
  // gate contract.
  hoisted.callLlm.mockReset().mockResolvedValue({
    object: { candidates: [], backgroundContext: '' },
    toolCalls: [],
    text: '',
    responseMessages: [],
    usage: {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    },
  })
})

describe('proposeCandidates — org model tier', () => {
  it('forwards the injected orgAgentModels to resolveAgentConfig and uses the resolved model', async () => {
    const orgAgentModels = { proposer: { provider: 'anthropic', model: 'claude-x' } }

    const result = await proposeCandidates({
      billing: { orgId: 'org-test' },
      filename: 'spec.md',
      extractedText: 'some text',
      orgAgentModels,
    })

    // The org tier is threaded into the resolver as the 3rd arg.
    expect(hoisted.resolveAgentConfig).toHaveBeenCalledWith(
      'proposer',
      { agentConfig: undefined },
      orgAgentModels,
    )
    // …and the proposer reports the org-resolved model.
    expect(result.modelId).toBe('anthropic:claude-x')
    // …routed through the single gate in structured mode with the
    // resolved model + the Zod schema.
    expect(hoisted.callLlm).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'anthropic:claude-x',
        schema: expect.anything(),
        agent: 'agent:candidate-proposer',
      }),
    )
    // The gate's structured `object` passes through as the proposer
    // output, including the schema-defaulted `backgroundContext`.
    expect(result.output).toEqual({ candidates: [], backgroundContext: '' })
  })

  it('passes undefined through cleanly when no org models are injected', async () => {
    await proposeCandidates({ filename: 'spec.md', extractedText: 'x', billing: { orgId: 'org-test' } })
    expect(hoisted.resolveAgentConfig).toHaveBeenCalledWith(
      'proposer',
      { agentConfig: undefined },
      undefined,
    )
  })

  it('resolves the refiner\'s OWN config, forwarding the org tier', async () => {
    const orgAgentModels = { proposer: { provider: 'anthropic', model: 'claude-x' } }
    await proposeCandidates({ filename: 'spec.md', extractedText: 'text', orgAgentModels, billing: { orgId: 'org-test' } })
    // The refiner resolves through the same cascade under its own agent key
    // (org tier threaded) rather than borrowing the proposer's resolved model.
    expect(hoisted.resolveAgentConfig).toHaveBeenCalledWith(
      'refiner',
      { agentConfig: undefined },
      orgAgentModels,
    )
  })
})
