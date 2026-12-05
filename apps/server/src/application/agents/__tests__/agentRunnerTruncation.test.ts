/**
 * What the agent loop says to a model that produced no tool call.
 *
 * Two very different situations look identical at that branch: a model that
 * wrote prose instead of calling a tool, and a model that was CUT OFF at the
 * output ceiling. Before this change both got the same message — "Continue
 * with your task" — which tells a truncated model nothing about why it
 * produced nothing.
 *
 * That matters because reasoning is emitted BEFORE the tool call, so a
 * truncated turn carries complete thinking and zero work. A model told only
 * to continue has every reason to keep deliberating and be cut off again.
 * Production run `850a48a9` is that loop: four healer iterations, four full
 * ceilings billed, no repair produced.
 */
import { describe, it, expect } from 'vitest'
import {
  isTruncatedResponse,
  TRUNCATED_RESPONSE_NUDGE,
  GENERIC_NO_TOOL_CALL_NUDGE,
} from '@server/application/agents/agentRunner.js'

describe('isTruncatedResponse', () => {
  it('is true only for the output-ceiling finish reason', () => {
    expect(isTruncatedResponse('length')).toBe(true)
  })

  it('is false for every other finish reason, so their handling is unchanged', () => {
    for (const r of ['stop', 'tool-calls', 'content-filter', 'error', 'other', 'unknown']) {
      expect(isTruncatedResponse(r), r).toBe(false)
    }
  })

  it('is false when the finish reason is absent rather than throwing', () => {
    // The gate types `finishReason` as optional; an unknown reason must fall
    // through to the generic path rather than be treated as truncation.
    expect(isTruncatedResponse(undefined)).toBe(false)
  })
})

describe('the two nudges', () => {
  it('the truncation nudge names the cause and asks for the action', () => {
    // The whole point is that the model learns it was cut off — that fact is
    // the one input it cannot derive for itself.
    expect(TRUNCATED_RESPONSE_NUDGE).toMatch(/cut off/i)
    expect(TRUNCATED_RESPONSE_NUDGE).toMatch(/output token limit/i)
    expect(TRUNCATED_RESPONSE_NUDGE).toMatch(/call the appropriate tool/i)
  })

  it('the truncation nudge tells the model to stop reasoning, not to continue', () => {
    // "Continue" is precisely the instruction that caused the repeat.
    expect(TRUNCATED_RESPONSE_NUDGE).toMatch(/do not continue reasoning/i)
  })

  it('the generic nudge is unchanged, so non-truncated behavior is untouched', () => {
    expect(GENERIC_NO_TOOL_CALL_NUDGE)
      .toBe('Continue with your task. Use the available tools to make progress.')
  })

  it('the two are distinguishable — a truncated model never gets the generic text', () => {
    expect(TRUNCATED_RESPONSE_NUDGE).not.toBe(GENERIC_NO_TOOL_CALL_NUDGE)
  })
})
