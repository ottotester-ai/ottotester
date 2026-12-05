/**
 * `buildHintQueryText` — stage-agnostic queryText builder used by the
 * generator and healer fetch sites. Two old per-stage helpers
 * (`buildGeneratorQueryText`, `buildHealerQueryText`) collapsed into
 * this one. These tests pin the documented behavior so future shape
 * changes are explicit, not silent drift between stages.
 */
import { describe, it, expect } from 'vitest'
import { buildHintQueryText } from '@server/domain/hints/retrieval/queryBuilder.js'

describe('buildHintQueryText', () => {
  it('skips lines with undefined values', () => {
    const out = buildHintQueryText({
      stage: 'generator',
      lines: [
        { label: 'Test script:', value: 'login flow' },
        { label: 'Workflow:', value: undefined },
        { value: undefined },
        { label: 'Agent prompt:', value: 'admin only' },
      ],
    })
    expect(out).toBe('Test script: login flow\nAgent prompt: admin only')
  })

  it('skips lines whose value is empty after trim', () => {
    const out = buildHintQueryText({
      stage: 'healer',
      lines: [
        { label: 'Test script:', value: 'checkout' },
        { label: 'Empty:', value: '   ' },
        { value: '' },
        { label: 'Failed selector:', value: '\t\n' },
      ],
    })
    expect(out).toBe('Test script: checkout')
  })

  it('emits "<label> <trimmedValue>" when label is set', () => {
    const out = buildHintQueryText({
      stage: 'generator',
      lines: [{ label: 'Test script:', value: '  login flow  ' }],
    })
    expect(out).toBe('Test script: login flow')
  })

  it('emits a bare trimmed value when no label is set', () => {
    const out = buildHintQueryText({
      stage: 'generator',
      lines: [{ value: '  description prose  ' }],
    })
    expect(out).toBe('description prose')
  })

  it('clips long inputs by maxLines (head-of-input wins)', () => {
    const stack = [
      'first line',
      'second line',
      'third line',
      'fourth line',
      'fifth line',
      'sixth line',
      'seventh line',
      'eighth line',
    ].join('\n')
    const out = buildHintQueryText({
      stage: 'healer',
      lines: [{ value: stack, maxLines: 3 }],
    })
    expect(out).toBe('first line\nsecond line\nthird line')
  })

  it('clips long inputs by maxLen', () => {
    const out = buildHintQueryText({
      stage: 'generator',
      lines: [{ label: 'Agent prompt:', value: 'x'.repeat(1000), maxLen: 10 }],
    })
    // maxLen is applied to the value before label prefixing — the
    // label adds its own (small) overhead by design, since maxLen is
    // a guardrail on user-supplied content, not on total output.
    expect(out).toBe(`Agent prompt: ${'x'.repeat(10)}`)
  })

  it('applies maxLines and maxLen together', () => {
    // Both clipping rules apply on the same line when both are set:
    // maxLines reduces line count first, maxLen char-clips the
    // result. Verify each operation is observable in the final
    // output (line cap drops lines 4–5; char cap then trims into
    // line 2 of what remains).
    const value = ['aaaaaaaaaa', 'bbbbbbbbbb', 'cccccccccc', 'dddddddddd', 'eeeeeeeeee'].join('\n')
    const out = buildHintQueryText({
      stage: 'healer',
      lines: [{ value, maxLines: 3, maxLen: 15 }],
    })
    // maxLines=3 → "aaa..\nbbb..\nccc.." (32 chars)
    // maxLen=15  → "aaaaaaaaaa\nbbbb"   (15 chars)
    expect(out).toBe('aaaaaaaaaa\nbbbb')
  })

  it('joins lines with "\\n"', () => {
    const out = buildHintQueryText({
      stage: 'generator',
      lines: [
        { label: 'Test script:', value: 'a' },
        { value: 'b' },
        { label: 'Workflow:', value: 'c' },
      ],
    })
    expect(out).toBe('Test script: a\nb\nWorkflow: c')
    expect(out.split('\n')).toHaveLength(3)
  })

  it('accepts the stage field without affecting output', () => {
    const lines = [
      { label: 'Test script:', value: 'login' },
      { value: 'description' },
    ]
    const generatorOut = buildHintQueryText({ stage: 'generator', lines })
    const healerOut = buildHintQueryText({ stage: 'healer', lines })
    const futureOut = buildHintQueryText({ stage: 'planner-future', lines })
    expect(generatorOut).toBe(healerOut)
    expect(generatorOut).toBe(futureOut)
    expect(generatorOut).toBe('Test script: login\ndescription')
  })

  it('returns empty string for an all-empty lines list', () => {
    const out = buildHintQueryText({
      stage: 'generator',
      lines: [
        { value: undefined },
        { label: 'Empty:', value: '   ' },
      ],
    })
    expect(out).toBe('')
  })
})
