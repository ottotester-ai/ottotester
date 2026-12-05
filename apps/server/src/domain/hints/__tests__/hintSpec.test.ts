/**
 * `hintSpec.judgeHintActionability` — LLM-judged actionability gate.
 * The regex rules are exercised elsewhere via the
 * `validateHint` integration in `hintUpsert.test.ts`; this file
 * locks the gate's call shape, the env-knob respect, and the
 * fall-open posture on LLM failures.
 *
 * `callLlm` is mocked at file scope, because `vi.spyOn` against ESM
 * exports doesn't work in this codebase.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const hoisted = vi.hoisted(() => ({
  callLlmMock: vi.fn(),
}))

vi.mock('@server/infrastructure/llm/index.js', () => ({
  callLlm: hoisted.callLlmMock,
}))

import {
  judgeHintActionability,
  resolveActionabilityGateEnabled,
  advisesTimeoutBump,
  validateHint,
} from '@server/domain/hints/hintSpec.js'
import type { HintCandidate } from '@server/domain/hints/hintMatchers.js'

beforeEach(() => {
  hoisted.callLlmMock.mockReset()
})

afterEach(() => {
  delete process.env.HINT_ACTIONABILITY_GATE_ENABLED
})

describe('resolveActionabilityGateEnabled', () => {
  it('defaults to ON when env unset', () => {
    expect(resolveActionabilityGateEnabled()).toBe(true)
  })

  it('honors `false` to disable', () => {
    process.env.HINT_ACTIONABILITY_GATE_ENABLED = 'false'
    expect(resolveActionabilityGateEnabled()).toBe(false)
  })

  it('honors `0` to disable', () => {
    process.env.HINT_ACTIONABILITY_GATE_ENABLED = '0'
    expect(resolveActionabilityGateEnabled()).toBe(false)
  })

  it('honors `true` / `1` / `yes` / `on` to enable', () => {
    for (const v of ['true', '1', 'yes', 'on', 'TRUE', '  on  ']) {
      process.env.HINT_ACTIONABILITY_GATE_ENABLED = v
      expect(resolveActionabilityGateEnabled()).toBe(true)
    }
  })
})

describe('judgeHintActionability', () => {
  it('returns the judge tool call args verbatim on success', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce({
      toolCalls: [
        { toolName: 'judge', args: { actionable: false, rejectionReason: 'vague' } },
      ],
      text: '',
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    })
    const verdict = await judgeHintActionability({
      category: 'selector',
      pattern: 'use better selectors',
    }, { systemPrompt: 'JUDGE', billing: { orgId: 'org-test' } })
    expect(verdict.actionable).toBe(false)
    expect(verdict.rejectionReason).toBe('vague')
  })

  it('falls open (actionable=true) on LLM throw', async () => {
    hoisted.callLlmMock.mockRejectedValueOnce(new Error('judge LLM exploded'))
    const verdict = await judgeHintActionability({ category: 'selector', pattern: 'p' }, { systemPrompt: 'JUDGE', billing: { orgId: 'org-test' } })
    expect(verdict.actionable).toBe(true)
  })

  it('falls open when the LLM returns no judge tool call', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce({
      toolCalls: [],
      text: '',
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    })
    const verdict = await judgeHintActionability({ category: 'selector', pattern: 'p' }, { systemPrompt: 'JUDGE', billing: { orgId: 'org-test' } })
    expect(verdict.actionable).toBe(true)
  })

  it('skips the LLM entirely when the gate is disabled', async () => {
    process.env.HINT_ACTIONABILITY_GATE_ENABLED = 'false'
    const verdict = await judgeHintActionability({ category: 'selector', pattern: 'vague' }, { systemPrompt: 'JUDGE', billing: { orgId: 'org-test' } })
    expect(verdict.actionable).toBe(true)
    expect(hoisted.callLlmMock).not.toHaveBeenCalled()
  })

  it('renders structured fields into the user prompt when present', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce({
      toolCalls: [{ toolName: 'judge', args: { actionable: true } }],
      text: '',
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    })
    await judgeHintActionability({
      category: 'selector',
      element: 'login button',
      selector: "getByRole('button', { name: 'Log in' })",
      insight: 'use role-based locator',
      antiPatternStructured: 'do not use CSS class',
      generalizabilityScope: 'this-application',
    }, { systemPrompt: 'JUDGE', billing: { orgId: 'org-test' } })
    const call = hoisted.callLlmMock.mock.calls[0][0]
    expect(call.userPrompt).toContain('category: selector')
    expect(call.userPrompt).toContain('element: login button')
    expect(call.userPrompt).toContain('insight: use role-based locator')
    expect(call.userPrompt).toContain('antipattern: do not use CSS class')
    expect(call.userPrompt).toContain('scope: this-application')
  })

  it('uses the provided model when supplied (extractor reuses its configured model)', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce({
      toolCalls: [{ toolName: 'judge', args: { actionable: true } }],
      text: '',
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    })
    await judgeHintActionability(
      { category: 'selector', pattern: 'p' },
      { model: 'anthropic:claude-3-5-haiku-20241022', systemPrompt: 'JUDGE', billing: { orgId: 'org-test' } },
    )
    const call = hoisted.callLlmMock.mock.calls[0][0]
    expect(call.model).toBe('anthropic:claude-3-5-haiku-20241022')
  })
})

// ── Timeout-bump guard ────────────────────────────────────────────

describe('advisesTimeoutBump', () => {
  it('flags the naive "wait longer" reaction in its many phrasings', () => {
    for (const t of [
      'increase the timeout to 30000',
      'the page timeout should be increased',
      'use a longer timeout for the dashboard',
      'call page.setDefaultTimeout(60000)',
      'add a waitForTimeout(3000) before clicking',
      'raise the default timeout',
      'set the timeout to 45000',
      'add a fixed wait before the assertion',
      // A steer-away word in the JUSTIFICATION (not
      // rejecting the bump) must NOT excuse the bump.
      'increase the timeout to avoid flakiness',
      'increase the timeout instead of fixing the selector',
    ]) {
      expect(advisesTimeoutBump(t), t).toBe(true)
    }
  })

  it('does NOT flag advice that steers AWAY from a timeout bump (good hints)', () => {
    for (const t of [
      'wait for the right condition rather than increasing the timeout',
      'assert visibility with expect(locator).toBeVisible() instead of a longer timeout',
      'do not increase the timeout; wait for the response',
      'avoid waitForTimeout — use a web-first assertion',
      'never raise the timeout to mask a slow API',
    ]) {
      expect(advisesTimeoutBump(t), t).toBe(false)
    }
  })

  it('does NOT flag ordinary, unrelated advice', () => {
    for (const t of [
      "use getByRole('button', { name: 'Submit' })",
      'assert toHaveText on the status cell',
      'wait for networkidle via waitForLoadState',
      '',
    ]) {
      expect(advisesTimeoutBump(t), t).toBe(false)
    }
  })
})

describe('validateHint — no-timeout-bump-advice gate', () => {
  const candidate = (over: Partial<HintCandidate>): HintCandidate => ({
    category: 'timing',
    ...over,
  })

  it('rejects a hint whose insight recommends increasing the timeout', () => {
    const res = validateHint(candidate({ insight: 'increase the timeout to 30000 so the element appears' }))
    expect(res.valid).toBe(false)
    expect(res.errors.map((e) => e.id)).toContain('no-timeout-bump-advice')
  })

  it('rejects a legacy pattern-field timeout bump', () => {
    const res = validateHint(candidate({ pattern: 'use a longer timeout' }))
    expect(res.errors.map((e) => e.id)).toContain('no-timeout-bump-advice')
  })

  it('passes a good timing hint that names the right wait', () => {
    const res = validateHint(
      candidate({ insight: 'assert expect(locator).toBeVisible() instead of increasing the timeout' }),
    )
    expect(res.errors.map((e) => e.id)).not.toContain('no-timeout-bump-advice')
  })

  it('does not flag a timeout bump that appears ONLY as the antipattern', () => {
    // Naming "increase the timeout" as the thing to avoid is a GOOD hint —
    // the gate scans insight/pattern, never the antipattern.
    const res = validateHint(
      candidate({ insight: 'wait for the data response', antipattern: 'increasing the timeout' }),
    )
    expect(res.errors.map((e) => e.id)).not.toContain('no-timeout-bump-advice')
  })
})

/**
 * Nothing may be stored under `structure`.
 *
 * The second of two layers. The emission vocabulary in
 * `_shared/schemas.ts` already withholds the value from the model, so
 * this rule only fires when a candidate reaches persistence another
 * way: an operator-edited prompt, a hand-built candidate, a caller
 * written before the change. That is exactly the case a schema-shaped
 * defense misses, and exactly why the rule exists rather than trusting
 * the tool schema alone.
 *
 * The value stays legal on the Mongo enum on purpose — rows written
 * before this must stay readable — so nothing but this rule stops a
 * write. Deleting it would fail silently.
 */
describe('validateHint — no-structure-lessons gate', () => {
  it('rejects a lesson in the retired catch-all category', () => {
    const res = validateHint({ category: 'structure' as never, pattern: 'wrap each step in test.step()' })
    expect(res.valid).toBe(false)
    expect(res.errors.map(e => e.id)).toContain('no-structure-lessons')
  })

  it('accepts the category that replaced it', () => {
    const res = validateHint({
      category: 'syntax',
      pattern: 'browser_run_code_unsafe takes a function of the page, not bare statements',
    })
    expect(res.errors.map(e => e.id)).not.toContain('no-structure-lessons')
  })

  it('leaves every other category alone', () => {
    for (const category of ['selector', 'assertion', 'timing', 'interaction', 'navigation'] as const) {
      const res = validateHint({ category, element: 'search box', selector: "getByRole('searchbox')" })
      expect(res.errors.map(e => e.id), category).not.toContain('no-structure-lessons')
    }
  })
})
