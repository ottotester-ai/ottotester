/**
 * Where the selector cleanup runs in a proposal: after the refiner and the
 * one-step rule, on the list both transports save and hand to the grade
 * queued after the save (`refinedAll` is `output.candidates`). So the saved
 * text and the after-refiner grade agree, while the proposer pass still
 * grades what the proposer wrote.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const hoisted = vi.hoisted(() => ({
  callLlm: vi.fn(),
  refineCandidates: vi.fn(),
}))

vi.mock('@server/infrastructure/llm/index.js', () => ({ callLlm: hoisted.callLlm }))
vi.mock('@server/application/agents/resolveAgentConfig.js', () => ({
  resolveAgentConfig: vi.fn(() => ({ model: 'test-model', temperature: 0 })),
}))
vi.mock('@server/application/candidateProposer/proposerPrompt.js', () => ({
  buildProposerSystemPrompt: vi.fn(async () => ({ body: 'sys', version: 1, versionId: 'v1', additionalSources: [] })),
  buildProposerUserPrompt: vi.fn(() => 'user'),
  PROPOSER_VERSION: 'propose-candidates@3',
}))
vi.mock('@server/application/candidateProposer/refineCandidates.js', () => ({
  refineCandidates: hoisted.refineCandidates,
}))

const { proposeCandidates } = await import('@server/application/candidateProposer/proposeCandidates.js')

const PROPOSED = [{
  name: 'Sign in with a valid account',
  description: 'A registered user signs in.',
  intent: 'happy-path' as const,
  tags: ['authentication' as const],
  steps: [
    { perform: 'Open the login page', expect: [{ kind: 'freeform' as const, description: 'The login form shows' }] },
    {
      perform: 'Click the Login button (`#login`)',
      expect: [{ kind: 'freeform' as const, description: 'The dashboard heading (`h1.page-title`) shows' }],
    },
  ],
}]

beforeEach(() => {
  vi.clearAllMocks()
  hoisted.callLlm.mockResolvedValue({ object: { candidates: PROPOSED, backgroundContext: '' } })
  hoisted.refineCandidates.mockResolvedValue({ refined: PROPOSED, refinedSourceOrdinals: [0], removals: [] })
})

describe('the selector cleanup in a proposal', () => {
  it('saves, and hands the grade, the cleaned text, and logs what it found without the selectors', async () => {
    const lines: string[] = []
    const result = await proposeCandidates({
      filename: 'login.md',
      extractedText: 'Users sign in with their email and password.',
      billing: { orgId: 'org-test' },
      log: (_level: string, message: string) => { lines.push(message) },
    })

    expect(result.output.candidates[0].steps![1]).toEqual({
      perform: 'Click the Login button',
      expect: [{ kind: 'freeform', description: 'The dashboard heading shows' }],
    })
    // The proposer pass grades what the proposer wrote.
    expect(result.grading?.kept[0].steps![1].perform).toBe('Click the Login button (`#login`)')
    // Nothing was removed, so the ordinals still line up.
    expect(result.grading?.refinedSourceOrdinals).toEqual([0])
    const line = lines.find(l => l.startsWith('[candidate-selectors]'))
    expect(line).toBe('[candidate-selectors] found 2 selector(s), removed 2: #0 id removed; #0 class removed')
    expect(lines.join('\n')).not.toMatch(/#login|page-title/)
  })
})
