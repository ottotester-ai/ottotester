/**
 * buildTestCaseEmbedText — the canonical text the embedding is
 * computed from. Pins the format (name / description / flattened steps)
 * and the defensive handling of the typed-assertion union in `expect`.
 */
import { describe, it, expect } from 'vitest'
import { buildTestCaseEmbedText } from '@server/domain/testCases/retrieval/embed.js'
import type { IMcpStep } from '@server/db/models/TestPlan.js'

describe('buildTestCaseEmbedText', () => {
  it('combines name + description', () => {
    const text = buildTestCaseEmbedText({ name: 'Login works', description: 'User signs in' })
    expect(text).toBe('Login works\nUser signs in')
  })

  it('omits empty fields', () => {
    expect(buildTestCaseEmbedText({ name: 'Only name' })).toBe('Only name')
    expect(buildTestCaseEmbedText({})).toBe('')
  })

  it('flattens mcpSteps perform + assertion literals into the steps block', () => {
    const steps = [
      {
        perform: 'click sign in',
        expect: [
          { kind: 'visible', target: '#dashboard' },
          { kind: 'url_matches', pattern: '/home' },
        ],
      },
    ] as unknown as IMcpStep[]
    const text = buildTestCaseEmbedText({ name: 'N', description: 'D', mcpSteps: steps })
    expect(text).toContain('Steps:')
    expect(text).toContain('click sign in')
    // Assertion literals are rendered (no single `description` field on
    // the typed-assertion union) so paraphrased assertions still embed
    // close together.
    expect(text).toContain('visible')
    expect(text).toContain('#dashboard')
    expect(text).toContain('url_matches')
    expect(text).toContain('/home')
  })

  it('handles steps with no assertions', () => {
    const steps = [{ perform: 'navigate home', expect: [] }] as unknown as IMcpStep[]
    const text = buildTestCaseEmbedText({ name: 'N', mcpSteps: steps })
    expect(text).toContain('navigate home')
  })
})
