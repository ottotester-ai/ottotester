/**
 * Generator hint-adoption auditor — `auditGeneratorHintAdoptionBatch`.
 *
 * Mirrors `hintAdoption.test.ts`'s file-scope mocking. It pins the
 * generator-specific behavior: recover GENERATOR-phase injected hints, re-query the
 * generated source, judge adoption, and derive effectiveness from the
 * PRE-HEAL first-run pass/fail passed in by the orchestrator. The shared
 * counter-derivation + selection logic is reused from the heal stage and
 * tested there; this file exercises the wiring.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const hoisted = vi.hoisted(() => ({
  callLlmMock: vi.fn(),
  findForRunMock: vi.fn(),
  hydrateHintsByIdMock: vi.fn(),
  findScriptsMock: vi.fn(),
  recordPhaseInjectedMock: vi.fn(),
  recordPhaseAdoptionMock: vi.fn(),
  recordPhaseEffectiveMock: vi.fn(),
  markHintFailureMock: vi.fn(),
}))

vi.mock('@server/infrastructure/llm/index.js', () => ({
  callLlm: hoisted.callLlmMock,
}))

vi.mock('@server/infrastructure/observability/index.js', () => ({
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
  return { ...actual, hydrateHintsById: hoisted.hydrateHintsByIdMock }
})

vi.mock('@server/domain/testScripts/scriptRepository.js', async () => {
  const actual = await vi.importActual<typeof import('@server/domain/testScripts/scriptRepository.js')>(
    '@server/domain/testScripts/scriptRepository.js',
  )
  return { ...actual, findGeneratedScriptsByRunForCases: hoisted.findScriptsMock }
})

vi.mock('@server/domain/hints/hintRepository.js', () => ({
  recordPhaseInjected: hoisted.recordPhaseInjectedMock,
  recordPhaseAdoption: hoisted.recordPhaseAdoptionMock,
  recordPhaseEffective: hoisted.recordPhaseEffectiveMock,
  markHintFailure: hoisted.markHintFailureMock,
}))

import { auditGeneratorHintAdoptionBatch } from '@server/application/agents/auditor/index.js'

const sampleCtx = { runId: 'run-1', workspaceId: 'ws-1', orgId: 'org-test', applicationId: 'app-1', variantId: 'var-1' }

function hintDoc(id: string, pattern: string) {
  return { _id: id, pattern, category: 'selector' }
}
function llmReturns(adoptions: Array<{ hintId: string; adopted: boolean; reason?: string }>) {
  return {
    toolCalls: [{ toolName: 'submitAudit', args: { adoptions: adoptions.map(a => ({ reason: 'r', ...a })) } }],
    text: '',
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  }
}

beforeEach(() => {
  hoisted.callLlmMock.mockReset()
  hoisted.findForRunMock.mockReset()
  hoisted.hydrateHintsByIdMock.mockReset()
  hoisted.findScriptsMock.mockReset()
  hoisted.recordPhaseInjectedMock.mockReset().mockResolvedValue(undefined)
  hoisted.recordPhaseAdoptionMock.mockReset().mockResolvedValue(undefined)
  hoisted.recordPhaseEffectiveMock.mockReset().mockResolvedValue(undefined)
  hoisted.markHintFailureMock.mockReset().mockResolvedValue(undefined)
  delete process.env.AUDITOR_ENABLED
  delete process.env.AUDITOR_MODEL
})

afterEach(() => {
  delete process.env.AUDITOR_ENABLED
})

describe('auditGeneratorHintAdoptionBatch', () => {
  it('skips the LLM entirely when AUDITOR_ENABLED=false', async () => {
    process.env.AUDITOR_ENABLED = 'false'
    await auditGeneratorHintAdoptionBatch(sampleCtx, {
      firstRunPassedByTestCaseId: new Map([['tc-1', true]]),
    })
    expect(hoisted.callLlmMock).not.toHaveBeenCalled()
  })

  it('no-op on an empty pass/fail map', async () => {
    await auditGeneratorHintAdoptionBatch(sampleCtx, {
      firstRunPassedByTestCaseId: new Map(),
    })
    expect(hoisted.findForRunMock).not.toHaveBeenCalled()
  })

  it('judges generator adoption and writes generator-phase counters when the test passed', async () => {
    hoisted.findForRunMock.mockResolvedValueOnce([
      { agentPhase: 'generator', testCaseId: 'tc-1', topkIds: ['h1', 'h2'], ragIds: [] },
    ])
    hoisted.findScriptsMock.mockResolvedValueOnce([
      { testCaseId: 'tc-1', name: 'subscribe to newsletter', scriptCode: 'await page.getByRole(...)' },
    ])
    hoisted.hydrateHintsByIdMock.mockResolvedValueOnce([
      hintDoc('h1', 'Prefer getByRole.'),
      hintDoc('h2', 'Await network idle.'),
    ])
    hoisted.callLlmMock.mockResolvedValueOnce(
      llmReturns([{ hintId: 'h1', adopted: true }, { hintId: 'h2', adopted: false }]),
    )

    await auditGeneratorHintAdoptionBatch(sampleCtx, {
      firstRunPassedByTestCaseId: new Map([['tc-1', true]]),
    })

    expect(hoisted.callLlmMock).toHaveBeenCalledTimes(1)
    // Both adjudicated injected hints count toward the generator denominator.
    expect(hoisted.recordPhaseInjectedMock).toHaveBeenCalledWith(['h1', 'h2'], 'generator')
    expect(hoisted.recordPhaseAdoptionMock).toHaveBeenCalledWith('h1', 'generator')
    // Passed → adopted hint is effective.
    expect(hoisted.recordPhaseEffectiveMock).toHaveBeenCalledWith('h1', 'generator')
    expect(hoisted.markHintFailureMock).not.toHaveBeenCalled()
  })

  it('derives failure (not effective) when the generated test did NOT pass', async () => {
    hoisted.findForRunMock.mockResolvedValueOnce([
      { agentPhase: 'generator', testCaseId: 'tc-1', topkIds: ['h1'], ragIds: [] },
    ])
    hoisted.findScriptsMock.mockResolvedValueOnce([
      { testCaseId: 'tc-1', name: 't', scriptCode: 'code' },
    ])
    hoisted.hydrateHintsByIdMock.mockResolvedValueOnce([hintDoc('h1', 'Prefer getByRole.')])
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns([{ hintId: 'h1', adopted: true }]))

    await auditGeneratorHintAdoptionBatch(sampleCtx, {
      firstRunPassedByTestCaseId: new Map([['tc-1', false]]),
    })

    expect(hoisted.recordPhaseAdoptionMock).toHaveBeenCalledWith('h1', 'generator')
    expect(hoisted.markHintFailureMock).toHaveBeenCalledWith('h1')
    expect(hoisted.recordPhaseEffectiveMock).not.toHaveBeenCalled()
  })

  it('skips a generated test with no first-run result (no effectiveness to derive)', async () => {
    hoisted.findForRunMock.mockResolvedValueOnce([
      { agentPhase: 'generator', testCaseId: 'tc-unrun', topkIds: ['h1'], ragIds: [] },
    ])
    hoisted.findScriptsMock.mockResolvedValueOnce([
      { testCaseId: 'tc-unrun', name: 't', scriptCode: 'code' },
    ])

    await auditGeneratorHintAdoptionBatch(sampleCtx, {
      // tc-unrun is NOT in the map → no pass/fail → skipped before the judge.
      firstRunPassedByTestCaseId: new Map([['tc-other', true]]),
    })

    expect(hoisted.callLlmMock).not.toHaveBeenCalled()
    expect(hoisted.recordPhaseAdoptionMock).not.toHaveBeenCalled()
  })

  it('ignores healer-phase rows — only generator injections are judged', async () => {
    hoisted.findForRunMock.mockResolvedValueOnce([
      { agentPhase: 'healer', testCaseId: 'tc-1', topkIds: ['heal-only'], ragIds: [] },
    ])

    await auditGeneratorHintAdoptionBatch(sampleCtx, {
      firstRunPassedByTestCaseId: new Map([['tc-1', true]]),
    })

    // No generator-phase rows → nothing to judge.
    expect(hoisted.callLlmMock).not.toHaveBeenCalled()
  })
})
