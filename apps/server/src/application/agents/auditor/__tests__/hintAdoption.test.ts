/**
 * Hint-adoption auditor — unit + integration tests.
 *
 * Three layers, mirroring `healer.test.ts`:
 *   - `deriveHintCounterDeltas` — the pure counter-derivation logic:
 *     adoption from the judge, effectiveness/failure DERIVED from the
 *     deterministic verification result. The load-bearing invariant
 *     (`effective` = adopted AND passed; `failed` = adopted AND NOT
 *     passed; the two partition `adopted`).
 *   - `selectInjectedHintIds` — recovering the injected set from the
 *     run's `hintRetrievals` rows.
 *   - `auditHintAdoptionBatch` — mocks the outbound seams (`callLlm`,
 *     the hint-retrieval repo, `hydrateHintsById`, the hint counter
 *     repo) and exercises gating, the happy path, and resilience.
 *
 * `vi.mock` runs at file scope, because the AI SDK's ESM exports can't
 * be spied with `vi.spyOn`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const hoisted = vi.hoisted(() => ({
  callLlmMock: vi.fn(),
  findForRunMock: vi.fn(),
  hydrateHintsByIdMock: vi.fn(),
  recordPhaseAdoptionMock: vi.fn(),
  recordPhaseEffectiveMock: vi.fn(),
  recordPhaseInjectedMock: vi.fn(),
  markHintFailureMock: vi.fn(),
}))

vi.mock('@server/infrastructure/llm/index.js', () => ({
  callLlm: hoisted.callLlmMock,
}))

vi.mock('@server/infrastructure/observability/index.js', () => ({
  // The hint-adoption stage posts no Phoenix scores; `runJudge` still
  // imports `getProvider` indirectly only through `postScores`, which
  // this stage never calls — but the auditor barrel re-exports modules
  // that do, so provide a benign stub.
  getProvider: () => ({ enabled: false, recordScore: vi.fn() }),
}))

vi.mock('@server/infrastructure/bi/index.js', async () => {
  const actual = await vi.importActual<typeof import('@server/infrastructure/bi/index.js')>(
    '@server/infrastructure/bi/index.js',
  )
  return {
    ...actual,
    getHintRetrievalRepository: () => ({
      record: vi.fn(),
      findForRun: hoisted.findForRunMock,
      findForFilter: vi.fn(async () => []),
    }),
  }
})

vi.mock('@server/domain/hints/retrieval/index.js', async () => {
  const actual = await vi.importActual<typeof import('@server/domain/hints/retrieval/index.js')>(
    '@server/domain/hints/retrieval/index.js',
  )
  return {
    ...actual,
    hydrateHintsById: hoisted.hydrateHintsByIdMock,
  }
})

vi.mock('@server/domain/hints/hintRepository.js', () => ({
  recordPhaseAdoption: hoisted.recordPhaseAdoptionMock,
  recordPhaseEffective: hoisted.recordPhaseEffectiveMock,
  recordPhaseInjected: hoisted.recordPhaseInjectedMock,
  markHintFailure: hoisted.markHintFailureMock,
}))

import {
  auditHintAdoptionBatch,
  deriveHintCounterDeltas,
  selectInjectedHintIds,
  type AuditableHintAdoption,
  type HintAdoptionVerdict,
} from '@server/application/agents/auditor/index.js'

// ── deriveHintCounterDeltas ───────────────────────────────────────

const verdict = (hintId: string, adopted: boolean): HintAdoptionVerdict => ({
  hintId,
  adopted,
  reason: adopted ? 'applied' : 'not applied',
})

describe('deriveHintCounterDeltas — adoption + derived effectiveness', () => {
  it('marks adopted hints, and effective when the heal passed', () => {
    const deltas = deriveHintCounterDeltas(
      [verdict('a', true), verdict('b', false)],
      ['a', 'b'],
      true,
    )
    expect(deltas.adopted).toEqual(['a'])
    expect(deltas.effective).toEqual(['a'])
    expect(deltas.failed).toEqual([])
  })

  it('marks adopted hints as failed when the heal did NOT pass', () => {
    const deltas = deriveHintCounterDeltas(
      [verdict('a', true), verdict('b', true)],
      ['a', 'b'],
      false,
    )
    expect(deltas.adopted.sort()).toEqual(['a', 'b'])
    expect(deltas.effective).toEqual([])
    expect(deltas.failed.sort()).toEqual(['a', 'b'])
  })

  it('effective and failed partition adopted — disjoint, union = adopted', () => {
    for (const passed of [true, false]) {
      const deltas = deriveHintCounterDeltas(
        [verdict('a', true), verdict('b', true), verdict('c', false)],
        ['a', 'b', 'c'],
        passed,
      )
      const union = [...deltas.effective, ...deltas.failed].sort()
      expect(union).toEqual([...deltas.adopted].sort())
      // disjoint
      const overlap = deltas.effective.filter(id => deltas.failed.includes(id))
      expect(overlap).toEqual([])
    }
  })

  it('drops verdicts whose hintId is not in the injected set', () => {
    const deltas = deriveHintCounterDeltas(
      [verdict('a', true), verdict('hallucinated', true)],
      ['a'],
      true,
    )
    expect(deltas.adopted).toEqual(['a'])
  })

  it('collapses duplicate verdicts for one id — any true wins', () => {
    const deltas = deriveHintCounterDeltas(
      [verdict('a', false), verdict('a', true)],
      ['a'],
      true,
    )
    expect(deltas.adopted).toEqual(['a'])
    expect(deltas.effective).toEqual(['a'])
  })

  it('a hint with only false verdicts is not adopted', () => {
    const deltas = deriveHintCounterDeltas(
      [verdict('a', false), verdict('a', false)],
      ['a'],
      true,
    )
    expect(deltas.adopted).toEqual([])
  })

  it('an injected hint the judge never returned a verdict for is not adopted', () => {
    const deltas = deriveHintCounterDeltas([verdict('a', true)], ['a', 'b'], true)
    expect(deltas.adopted).toEqual(['a'])
  })

  it('empty verdicts yields empty deltas', () => {
    const deltas = deriveHintCounterDeltas([], ['a', 'b'], true)
    expect(deltas).toEqual({ adopted: [], effective: [], failed: [] })
  })
})

// ── selectInjectedHintIds ─────────────────────────────────────────

describe('selectInjectedHintIds — recover the injected set', () => {
  const row = (over: Partial<{
    agentPhase: string
    testCaseId: string | null
    topkIds: string[]
    ragIds: string[]
  }> = {}) => ({
    agentPhase: 'healer',
    testCaseId: 'tc-1',
    topkIds: [],
    ragIds: [],
    ...over,
  })

  it('returns [] when the heal has no testCaseId', () => {
    expect(selectInjectedHintIds([row({ topkIds: ['h1'] })], null)).toEqual([])
  })

  it('picks topkIds for a topk/dual-mode row', () => {
    expect(selectInjectedHintIds([row({ topkIds: ['h1', 'h2'] })], 'tc-1').sort()).toEqual([
      'h1',
      'h2',
    ])
  })

  it('picks ONLY topkIds for a dual-mode row with both arrays populated', () => {
    // `dual` mode logs both rankings but injects only `topkIds`;
    // `ragIds` is comparison-only and must never be counted.
    expect(
      selectInjectedHintIds([row({ topkIds: ['h1'], ragIds: ['rag-only'] })], 'tc-1'),
    ).toEqual(['h1'])
  })

  it('picks ragIds for a rag-mode row', () => {
    expect(selectInjectedHintIds([row({ ragIds: ['h3'] })], 'tc-1')).toEqual(['h3'])
  })

  it('unions injected ids across multiple retrievals for the same test', () => {
    const rows = [row({ topkIds: ['h1', 'h2'] }), row({ topkIds: ['h2', 'h3'] })]
    expect(selectInjectedHintIds(rows, 'tc-1').sort()).toEqual(['h1', 'h2', 'h3'])
  })

  it('ignores rows for a different test case', () => {
    const rows = [row({ testCaseId: 'tc-2', topkIds: ['other'] }), row({ topkIds: ['h1'] })]
    expect(selectInjectedHintIds(rows, 'tc-1')).toEqual(['h1'])
  })

  it('ignores non-healer-phase rows', () => {
    const rows = [row({ agentPhase: 'generator', topkIds: ['gen'] }), row({ topkIds: ['h1'] })]
    expect(selectInjectedHintIds(rows, 'tc-1')).toEqual(['h1'])
  })

  it('skips rows whose testCaseId is null (unattributable)', () => {
    const rows = [row({ testCaseId: null, topkIds: ['x'] }), row({ topkIds: ['h1'] })]
    expect(selectInjectedHintIds(rows, 'tc-1')).toEqual(['h1'])
  })
})

// ── auditHintAdoptionBatch ────────────────────────────────────────

const sampleHeal: AuditableHintAdoption = {
  testName: 'user can transfer funds',
  testCaseId: 'tc-1',
  originalSource: "test('t', async () => { await page.click('.btn') })",
  healedSource: "test('t', async () => { await page.getByRole('button').click() })",
  healedTestPassed: true,
}

const sampleCtx = { runId: 'run-1', workspaceId: 'ws-1', orgId: 'org-test', applicationId: 'app-1', variantId: 'var-1' }

function llmReturns(adoptions: HintAdoptionVerdict[]) {
  return {
    toolCalls: [{ toolName: 'submitAudit', args: { adoptions } }],
    text: '',
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  }
}

function hintDoc(id: string, pattern: string) {
  return { _id: id, pattern, category: 'selector' }
}

const originalEnv = { ...process.env }

beforeEach(() => {
  hoisted.callLlmMock.mockReset()
  hoisted.findForRunMock.mockReset()
  hoisted.hydrateHintsByIdMock.mockReset()
  hoisted.recordPhaseAdoptionMock.mockReset().mockResolvedValue(undefined)
  hoisted.recordPhaseEffectiveMock.mockReset().mockResolvedValue(undefined)
  hoisted.recordPhaseInjectedMock.mockReset().mockResolvedValue(undefined)
  hoisted.markHintFailureMock.mockReset().mockResolvedValue(undefined)
  delete process.env.AUDITOR_ENABLED
  delete process.env.AUDITOR_MODEL
  delete process.env.AUDITOR_TEMPERATURE
})

afterEach(() => {
  process.env = { ...originalEnv }
})

describe('auditHintAdoptionBatch — gating', () => {
  it('is a no-op on empty input', async () => {
    await auditHintAdoptionBatch(sampleCtx, [])
    expect(hoisted.callLlmMock).not.toHaveBeenCalled()
    expect(hoisted.findForRunMock).not.toHaveBeenCalled()
  })

  it('short-circuits BEFORE any work when AUDITOR_ENABLED=false', async () => {
    process.env.AUDITOR_ENABLED = 'false'
    await auditHintAdoptionBatch(sampleCtx, [sampleHeal])
    expect(hoisted.callLlmMock).not.toHaveBeenCalled()
    expect(hoisted.findForRunMock).not.toHaveBeenCalled()
  })

  it('skips a heal with no recoverable injected hints (no LLM call)', async () => {
    hoisted.findForRunMock.mockResolvedValueOnce([]) // no retrieval rows
    await auditHintAdoptionBatch(sampleCtx, [sampleHeal])
    expect(hoisted.callLlmMock).not.toHaveBeenCalled()
    expect(hoisted.recordPhaseAdoptionMock).not.toHaveBeenCalled()
  })

  it('skips a heal whose testCaseId is null', async () => {
    hoisted.findForRunMock.mockResolvedValueOnce([
      { agentPhase: 'healer', testCaseId: 'tc-1', topkIds: ['h1'], ragIds: [] },
    ])
    await auditHintAdoptionBatch(sampleCtx, [{ ...sampleHeal, testCaseId: null }])
    expect(hoisted.callLlmMock).not.toHaveBeenCalled()
  })
})

describe('auditHintAdoptionBatch — happy path', () => {
  it('judges adoption and writes adopted + effective counters when the heal passed', async () => {
    hoisted.findForRunMock.mockResolvedValueOnce([
      { agentPhase: 'healer', testCaseId: 'tc-1', topkIds: ['h1', 'h2'], ragIds: [] },
    ])
    hoisted.hydrateHintsByIdMock.mockResolvedValueOnce([
      hintDoc('h1', 'Prefer getByRole.'),
      hintDoc('h2', 'Await network idle.'),
    ])
    hoisted.callLlmMock.mockResolvedValueOnce(
      llmReturns([verdict('h1', true), verdict('h2', false)]),
    )

    await auditHintAdoptionBatch(sampleCtx, [sampleHeal])

    expect(hoisted.callLlmMock).toHaveBeenCalledTimes(1)
    expect(hoisted.recordPhaseAdoptionMock).toHaveBeenCalledTimes(1)
    expect(hoisted.recordPhaseAdoptionMock).toHaveBeenCalledWith('h1', 'healer')
    // Heal passed → adopted hint is effective, not failed.
    expect(hoisted.recordPhaseEffectiveMock).toHaveBeenCalledWith('h1', 'healer')
    expect(hoisted.markHintFailureMock).not.toHaveBeenCalled()
    // Honest denominator: BOTH adjudicated injected hints (the
    // deduped per-test set) are counted, not just the adopted one — so
    // the heal adoption rate is 1/2 here, not 1/1.
    expect(hoisted.recordPhaseInjectedMock).toHaveBeenCalledTimes(1)
    expect(hoisted.recordPhaseInjectedMock).toHaveBeenCalledWith(['h1', 'h2'], 'healer')
  })

  it('writes adopted + failure counters when the heal did NOT pass', async () => {
    hoisted.findForRunMock.mockResolvedValueOnce([
      { agentPhase: 'healer', testCaseId: 'tc-1', topkIds: ['h1'], ragIds: [] },
    ])
    hoisted.hydrateHintsByIdMock.mockResolvedValueOnce([hintDoc('h1', 'Prefer getByRole.')])
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns([verdict('h1', true)]))

    await auditHintAdoptionBatch(sampleCtx, [{ ...sampleHeal, healedTestPassed: false }])

    expect(hoisted.recordPhaseAdoptionMock).toHaveBeenCalledWith('h1', 'healer')
    expect(hoisted.markHintFailureMock).toHaveBeenCalledWith('h1')
    expect(hoisted.recordPhaseEffectiveMock).not.toHaveBeenCalled()
  })

  it('uses the hint-adoption agent label + submitAudit tool for telemetry', async () => {
    hoisted.findForRunMock.mockResolvedValueOnce([
      { agentPhase: 'healer', testCaseId: 'tc-1', topkIds: ['h1'], ragIds: [] },
    ])
    hoisted.hydrateHintsByIdMock.mockResolvedValueOnce([hintDoc('h1', 'x')])
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns([verdict('h1', true)]))

    await auditHintAdoptionBatch(sampleCtx, [sampleHeal])

    const callOpts = hoisted.callLlmMock.mock.calls[0][0]
    expect(callOpts.agent).toBe('agent:auditor:hint-adoption')
    expect(callOpts.toolChoice).toEqual({ toolName: 'submitAudit' })
  })

  it('fetches the run retrieval rows ONCE for a multi-heal batch', async () => {
    hoisted.findForRunMock.mockResolvedValueOnce([
      { agentPhase: 'healer', testCaseId: 'tc-1', topkIds: ['h1'], ragIds: [] },
      { agentPhase: 'healer', testCaseId: 'tc-2', topkIds: ['h2'], ragIds: [] },
    ])
    hoisted.hydrateHintsByIdMock
      .mockResolvedValueOnce([hintDoc('h1', 'a')])
      .mockResolvedValueOnce([hintDoc('h2', 'b')])
    hoisted.callLlmMock
      .mockResolvedValueOnce(llmReturns([verdict('h1', true)]))
      .mockResolvedValueOnce(llmReturns([verdict('h2', true)]))

    await auditHintAdoptionBatch(sampleCtx, [
      sampleHeal,
      { ...sampleHeal, testName: 'second', testCaseId: 'tc-2' },
    ])

    expect(hoisted.findForRunMock).toHaveBeenCalledTimes(1)
    expect(hoisted.callLlmMock).toHaveBeenCalledTimes(2)
  })
})

describe('auditHintAdoptionBatch — resilience', () => {
  it('continues to the next heal when one judge call fails', async () => {
    hoisted.findForRunMock.mockResolvedValueOnce([
      { agentPhase: 'healer', testCaseId: 'tc-1', topkIds: ['h1'], ragIds: [] },
      { agentPhase: 'healer', testCaseId: 'tc-2', topkIds: ['h2'], ragIds: [] },
    ])
    hoisted.hydrateHintsByIdMock
      .mockResolvedValueOnce([hintDoc('h1', 'a')])
      .mockResolvedValueOnce([hintDoc('h2', 'b')])
    hoisted.callLlmMock
      .mockRejectedValueOnce(new Error('rate limited'))
      .mockResolvedValueOnce(llmReturns([verdict('h2', true)]))

    await auditHintAdoptionBatch(sampleCtx, [
      sampleHeal,
      { ...sampleHeal, testName: 'second', testCaseId: 'tc-2' },
    ])

    // First heal's judge failed → no counter. Second heal still ran.
    expect(hoisted.recordPhaseAdoptionMock).toHaveBeenCalledTimes(1)
    expect(hoisted.recordPhaseAdoptionMock).toHaveBeenCalledWith('h2', 'healer')
  })

  it('does not throw and writes nothing when the retrieval-row fetch fails', async () => {
    hoisted.findForRunMock.mockRejectedValueOnce(new Error('mongo offline'))
    await expect(auditHintAdoptionBatch(sampleCtx, [sampleHeal])).resolves.toBeUndefined()
    expect(hoisted.callLlmMock).not.toHaveBeenCalled()
    expect(hoisted.recordPhaseAdoptionMock).not.toHaveBeenCalled()
  })

  it('does not throw when a counter write fails — other writes still apply', async () => {
    hoisted.findForRunMock.mockResolvedValueOnce([
      { agentPhase: 'healer', testCaseId: 'tc-1', topkIds: ['h1', 'h2'], ragIds: [] },
    ])
    hoisted.hydrateHintsByIdMock.mockResolvedValueOnce([
      hintDoc('h1', 'a'),
      hintDoc('h2', 'b'),
    ])
    hoisted.callLlmMock.mockResolvedValueOnce(
      llmReturns([verdict('h1', true), verdict('h2', true)]),
    )
    hoisted.recordPhaseAdoptionMock.mockRejectedValueOnce(new Error('mongo hiccup'))

    await expect(auditHintAdoptionBatch(sampleCtx, [sampleHeal])).resolves.toBeUndefined()
    // Both adopted writes were attempted despite one failing.
    expect(hoisted.recordPhaseAdoptionMock).toHaveBeenCalledTimes(2)
    expect(hoisted.recordPhaseEffectiveMock).toHaveBeenCalledTimes(2)
  })

  it('does NOT write counters when the LLM judge returns null', async () => {
    hoisted.findForRunMock.mockResolvedValueOnce([
      { agentPhase: 'healer', testCaseId: 'tc-1', topkIds: ['h1'], ragIds: [] },
    ])
    hoisted.hydrateHintsByIdMock.mockResolvedValueOnce([hintDoc('h1', 'a')])
    hoisted.callLlmMock.mockResolvedValueOnce({
      toolCalls: [],
      text: '',
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    })

    await auditHintAdoptionBatch(sampleCtx, [sampleHeal])
    expect(hoisted.recordPhaseAdoptionMock).not.toHaveBeenCalled()
  })

  it('skips the heal when the injected hint ids no longer resolve', async () => {
    hoisted.findForRunMock.mockResolvedValueOnce([
      { agentPhase: 'healer', testCaseId: 'tc-1', topkIds: ['gone'], ragIds: [] },
    ])
    hoisted.hydrateHintsByIdMock.mockResolvedValueOnce([]) // none resolve
    await auditHintAdoptionBatch(sampleCtx, [sampleHeal])
    expect(hoisted.callLlmMock).not.toHaveBeenCalled()
  })
})
