/**
 * Planner-stage auditor — integration tests.
 *
 * Mocks the three outbound seams (`callLlm` + observability provider +
 * metrics repository) and exercises `auditPlannerBatch` end-to-end:
 *
 *   - `AUDITOR_ENABLED=false` → short-circuit before any LLM call
 *   - Happy path → one judge call, one `writeRunPlanScore`, one
 *     `postScores` batch, score families follow the documented
 *     `auditor.planner.*` convention
 *   - LLM returns null → no Mongo write, no postScores (audit ends
 *     cleanly without panic)
 *   - Mongo write throws → logged at error level, audit continues,
 *     Phoenix mirror still fires (best-effort contract)
 *   - objectiveCompletion persisted + emitted per test
 *
 * `vi.mock` runs at file scope, because the AI SDK's ESM exports can't
 * be spied with `vi.spyOn`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { registerActiveBearers } from '@server/infrastructure/observability/redaction.js'

const hoisted = vi.hoisted(() => ({
  callLlmMock: vi.fn(),
  recordScoreMock: vi.fn(),
  getProviderMock: vi.fn(),
  writeRunPlanScoreMock: vi.fn(),
  listModelPricingMock: vi.fn(),
  writeAgentExecutionMock: vi.fn(),
}))

// Spread the real module rather than replacing it: `pricing.ts` imports
// `parseModelSpec` from this same barrel, and a mock that exports only
// `callLlm` leaves it undefined — every cost then lands in the parse-failure
// branch as "no rate card", which would make the cost stamping tests pass or
// fail for a reason that has nothing to do with the code under test.
vi.mock('@server/infrastructure/llm/index.js', async () => ({
  ...(await vi.importActual<typeof import('@server/infrastructure/llm/index.js')>(
    '@server/infrastructure/llm/index.js',
  )),
  callLlm: hoisted.callLlmMock,
}))

vi.mock('@server/infrastructure/observability/index.js', () => ({
  getProvider: hoisted.getProviderMock,
}))

vi.mock('@server/infrastructure/bi/index.js', async () => {
  const actual = await vi.importActual<typeof import('@server/infrastructure/bi/index.js')>(
    '@server/infrastructure/bi/index.js',
  )
  return {
    ...actual,
    getMetricsRepository: () => ({
      writeRunPlanScore: hoisted.writeRunPlanScoreMock,
      listModelPricing: hoisted.listModelPricingMock,
      findRunPlanScoreByRunId: vi.fn(),
      writeRunScores: vi.fn(),
      writeRunScore: vi.fn(),
      findRunScores: vi.fn(async () => []),
      findRunScoresByRunId: vi.fn(async () => []),
      writeAgentExecution: hoisted.writeAgentExecutionMock,
      findAgentExecutionsByRunId: vi.fn(async () => []),
    }),
  }
})

import {
  auditPlannerBatch,
  selectPlannerAuditContext,
  type AuditPlannerResult,
} from '@server/application/agents/auditor/index.js'
import type { PlaywrightPlan } from '@server/domain/testPlans/types.js'
import type { TestRunRequest } from '@server/types/index.js'

function llmReturns(result: AuditPlannerResult) {
  return {
    toolCalls: [{ toolName: 'submitAudit', args: result }],
    text: '',
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  }
}

const samplePlan: PlaywrightPlan = {
  overview: 'Smoke',
  suites: [{
    name: 'Records',
    tests: [{
      name: 'Admin can create a record',
      file: 'tests/records/create.spec.ts',
      role: 'admin',
      steps: [
        { perform: 'Navigate to /records/new', expect: [] },
        { perform: 'Click Save', expect: [{ kind: 'freeform', text: 'Record appears in the list' }] },
      ],
    }],
  }],
}

const sampleAuditResult: AuditPlannerResult = {
  planEvidence: {
    requestSummary: 'User requested CRUD smoke; no extra instructions.',
  },
  tests: [{
    testName: 'Admin can create a record',
    evidence: {
      objectiveEvidence: 'Targets the create flow the request names.',
      representativeStep: 'Click Save',
      strongestExpect: 'Record appears in the list',
      faultCheck: 'Fault: the form fails to save. "Record appears in the list" would fail.',
    },
    objectiveCompletion: 3,
    oracleQuality: 3,
    stepExecutability: 3,
  }],
}

const sampleRequest = {
  categories: { crud: true, search: false, accessibility: false, readability: false, performance: false },
} as unknown as TestRunRequest

const sampleCtx = {
  runId: 'run-1',
  workspaceId: 'ws-1',
  orgId: 'org-test',
  applicationId: 'app-1',
  variantId: 'var-1',
}

const originalEnv = { ...process.env }

beforeEach(() => {
  hoisted.callLlmMock.mockReset()
  hoisted.recordScoreMock.mockReset()
  hoisted.writeRunPlanScoreMock.mockReset()
  hoisted.writeRunPlanScoreMock.mockResolvedValue(undefined)
  hoisted.listModelPricingMock.mockReset()
  hoisted.listModelPricingMock.mockResolvedValue([])
  hoisted.writeAgentExecutionMock.mockReset()
  hoisted.writeAgentExecutionMock.mockResolvedValue({ _id: 'auditor-exec-1', runId: 'run-1', agent: 'auditor', stage: 'planner' })
  hoisted.getProviderMock.mockReturnValue({
    enabled: true,
    recordScore: hoisted.recordScoreMock,
  })
  process.env = { ...originalEnv }
})

afterEach(() => {
  process.env = originalEnv
})

describe('auditPlannerBatch — short-circuits', () => {
  it('does NOT call LLM when AUDITOR_ENABLED=false', async () => {
    process.env.AUDITOR_ENABLED = 'false'
    await auditPlannerBatch(sampleCtx, { plan: samplePlan, request: sampleRequest })
    expect(hoisted.callLlmMock).not.toHaveBeenCalled()
    expect(hoisted.writeRunPlanScoreMock).not.toHaveBeenCalled()
    expect(hoisted.recordScoreMock).not.toHaveBeenCalled()
  })
})

describe('auditPlannerBatch — the weak-check count', () => {
  it('is saved as flags.weakExpect and sent as weakExpectCount on a first and a repeat audit of a run', async () => {
    for (let pass = 0; pass < 2; pass++) {
      hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))
      await auditPlannerBatch(sampleCtx, { plan: samplePlan, request: sampleRequest })
    }
    expect(hoisted.writeRunPlanScoreMock).toHaveBeenCalledTimes(2)
    for (const [input] of hoisted.writeRunPlanScoreMock.mock.calls) {
      expect(input.runId).toBe('run-1')
      expect(typeof input.flags.weakExpect).toBe('number')
    }
    const sent = hoisted.recordScoreMock.mock.calls.map(c => c[0].name)
    expect(sent.filter(n => n === 'auditor.planner.flags.weakExpectCount')).toHaveLength(2)
  })
})

describe('auditPlannerBatch — unreadable scores', () => {
  const bad = {
    testName: 'Admin can delete a record',
    // Out of range, with a fault check the caps would lower it to 1 for:
    // the check runs before the caps, so it is still dropped.
    evidence: { objectiveEvidence: 'o', representativeStep: 's', strongestExpect: 'e', faultCheck: 'none: the delete is never checked' },
    objectiveCompletion: 3,
    oracleQuality: 7,
    stepExecutability: 3,
  }

  it('drops a test row with an unreadable score before the caps, and builds the PQI from the rest', async () => {
    const log = vi.fn()
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))
    await auditPlannerBatch(sampleCtx, { plan: samplePlan, request: sampleRequest })
    const alone = hoisted.writeRunPlanScoreMock.mock.calls[0]![0]
    hoisted.writeRunPlanScoreMock.mockClear()

    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns({ ...sampleAuditResult, tests: [...sampleAuditResult.tests, bad] } as never))
    await auditPlannerBatch(sampleCtx, { plan: samplePlan, request: sampleRequest }, { log } as never)
    const input = hoisted.writeRunPlanScoreMock.mock.calls[0]![0]
    expect(input.tests.map((t: { testName: string }) => t.testName)).toEqual(['Admin can create a record'])
    expect(input.pqi).toBe(alone.pqi)
    expect(log).toHaveBeenCalledWith(
      'warn',
      "review · skipped · 1 test review had a score that couldn't be read, so it was left out",
      undefined, undefined, undefined,
      { stage: 'review', result: 'skipped' },
    )
  })

  it('saves no review when every test row is unreadable', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns({ ...sampleAuditResult, tests: [bad] } as never))
    await auditPlannerBatch(sampleCtx, { plan: samplePlan, request: sampleRequest })
    expect(hoisted.writeRunPlanScoreMock).not.toHaveBeenCalled()
  })
})

describe('auditPlannerBatch — the objective score of each test', () => {
  const good = sampleAuditResult.tests[0]!
  const other = { ...good, testName: 'Admin can delete a record' }
  const savedNames = () => hoisted.writeRunPlanScoreMock.mock.calls[0]![0].tests.map((t: { testName: string }) => t.testName)

  it('saves the score without words when the judge wrote no objective evidence', async () => {
    const { objectiveEvidence: _dropped, ...noWords } = good.evidence
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns({ ...sampleAuditResult, tests: [{ ...good, evidence: noWords }] } as never))
    await auditPlannerBatch(sampleCtx, { plan: samplePlan, request: sampleRequest })
    const saved = hoisted.writeRunPlanScoreMock.mock.calls[0]![0].tests[0]
    expect(saved.objectiveCompletion).toBe(3)
    expect(saved.evidence).not.toHaveProperty('objectiveEvidence')
  })

  it('drops a test whose objective score is missing, and builds the PQI from the rest', async () => {
    const { objectiveCompletion: _dropped, ...missing } = other
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns({ ...sampleAuditResult, tests: [good, missing] } as never))
    await auditPlannerBatch(sampleCtx, { plan: samplePlan, request: sampleRequest })
    expect(savedNames()).toEqual(['Admin can create a record'])
    // The one good test, 3, 3, 3, with steps capped at 1 for the admin
    // role no sign-in step covers: (3×40 + 3×35 + 1×25) × 25 / 100 = 62.5.
    expect(hoisted.writeRunPlanScoreMock.mock.calls[0]![0].pqi).toBe(63)
  })

  it('drops a test whose objective score is unreadable', async () => {
    for (const unreadable of ['high', 5, 2.5, null]) {
      hoisted.writeRunPlanScoreMock.mockClear()
      hoisted.callLlmMock.mockResolvedValueOnce(llmReturns({ ...sampleAuditResult, tests: [{ ...other, objectiveCompletion: unreadable }, good] } as never))
      await auditPlannerBatch(sampleCtx, { plan: samplePlan, request: sampleRequest })
      expect(savedNames()).toEqual(['Admin can create a record'])
    }
  })

  it('saves no review when no test is left', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns({
      ...sampleAuditResult,
      tests: [{ ...good, objectiveCompletion: undefined }, { ...other, objectiveCompletion: 'high' }],
    } as never))
    await auditPlannerBatch(sampleCtx, { plan: samplePlan, request: sampleRequest })
    expect(hoisted.writeRunPlanScoreMock).not.toHaveBeenCalled()
  })

  it('sends each test its own objective score, and none for the plan', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns({
      ...sampleAuditResult,
      tests: [{ ...good, objectiveCompletion: 4 }, { ...other, objectiveCompletion: 1 }],
    }))
    await auditPlannerBatch(sampleCtx, { plan: samplePlan, request: sampleRequest })
    const sent = hoisted.recordScoreMock.mock.calls.map(c => c[0])
    const byName = new Map(sent.map(r => [r.name, r]))
    expect(byName.get('auditor.planner.tests.admin-can-create-a-record.objectiveCompletion')?.value).toBe(4)
    expect(byName.get('auditor.planner.tests.admin-can-delete-a-record.objectiveCompletion')?.value).toBe(1)
    expect(byName.has('auditor.planner.objectiveCompletion')).toBe(false)
    expect(byName.get('auditor.planner.pqi')?.comment).toBe('Request summary: User requested CRUD smoke; no extra instructions.')
    expect(sent.some(r => /Objective evidence|Targets the create flow/.test(r.comment ?? ''))).toBe(false)
  })
})

describe('auditPlannerBatch — instructions an admin edited before the objective was per test', () => {
  // A short excerpt of the old default instructions, which asked for one
  // objective score for the whole plan. The judge's answer shape is set
  // in code, so a judge running on these still answers per test, and the
  // review is saved, not skipped.
  const OLD_INSTRUCTIONS = [
    'You are a strict reviewer of test plans produced by a planner agent.',
    '- **objectiveCompletion (40%)** — the validation question, scored once for the whole plan.',
    '1. A `planEvidence` block with `requestSummary` (context) + `objectiveEvidence`.',
    '2. The per-plan dimension score: `objectiveCompletion` (integer 0–4).',
  ].join('\n')

  it('saves a per-test review from a judge running on the old text', async () => {
    const promptModule = await import('@server/application/agents/auditor/stages/planner.prompt.js')
    const spy = vi.spyOn(promptModule, 'buildPlannerJudgeSystemPrompt')
      .mockResolvedValueOnce({ name: 'auditor.planner.system', version: 3, versionId: 'edited-v3', body: OLD_INSTRUCTIONS })
    try {
      hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))
      await auditPlannerBatch(sampleCtx, { plan: samplePlan, request: sampleRequest })
    } finally {
      spy.mockRestore()
    }
    expect(hoisted.callLlmMock.mock.calls[0]![0].systemPrompt).toBe(OLD_INSTRUCTIONS)
    expect(hoisted.writeRunPlanScoreMock).toHaveBeenCalledTimes(1)
    const saved = hoisted.writeRunPlanScoreMock.mock.calls[0]![0]
    expect(saved.schemaVersion).toBe(5)
    expect(saved).not.toHaveProperty('objectiveCompletion')
    expect(saved.tests[0].objectiveCompletion).toBe(3)
    expect(saved.tests[0].evidence.objectiveEvidence).toBe('Targets the create flow the request names.')
  })
})

describe('auditPlannerBatch — happy path', () => {
  it('writes RunPlanScore + posts Phoenix mirror on success', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))

    await auditPlannerBatch(sampleCtx, { plan: samplePlan, request: sampleRequest })

    // Mongo canonical write
    expect(hoisted.writeRunPlanScoreMock).toHaveBeenCalledTimes(1)
    const planScoreInput = hoisted.writeRunPlanScoreMock.mock.calls[0][0]
    expect(planScoreInput.runId).toBe('run-1')
    expect(planScoreInput.workspaceId).toBe('ws-1')
    expect(planScoreInput.applicationId).toBe('app-1')
    expect(planScoreInput.variantId).toBe('var-1')
    expect(planScoreInput).not.toHaveProperty('objectiveCompletion')
    expect(planScoreInput.evidence).toEqual({ requestSummary: 'User requested CRUD smoke; no extra instructions.' })
    // 3, 3, and steps capped at 1 (no sign-in step for the admin role).
    expect(planScoreInput.pqi).toBe(63)
    expect(planScoreInput.tests).toHaveLength(1)
    expect(planScoreInput.tests[0].testName).toBe('Admin can create a record')
    expect(planScoreInput.tests[0].objectiveCompletion).toBe(3)
    expect(planScoreInput.flags).toBeDefined()
    expect(planScoreInput.schemaVersion).toBe(5)

    // Phoenix mirror fires too (one recordScore per dimension row).
    expect(hoisted.recordScoreMock).toHaveBeenCalled()
    const phoenixNames = hoisted.recordScoreMock.mock.calls.map(c => c[0].name)
    expect(phoenixNames).toContain('auditor.planner.pqi')
    expect(phoenixNames).toContain('auditor.planner.tests.admin-can-create-a-record.objectiveCompletion')
    expect(phoenixNames).not.toContain('auditor.planner.objectiveCompletion')
    // instructionAdherence merged into objectiveCompletion — never emitted.
    expect(phoenixNames).not.toContain('auditor.planner.instructionAdherence')
  })
})

describe('auditPlannerBatch — named-fault cap', () => {
  const withFaultCheck = (faultCheck: string | undefined): AuditPlannerResult => ({
    ...sampleAuditResult,
    tests: [{
      ...sampleAuditResult.tests[0],
      evidence: { ...sampleAuditResult.tests[0].evidence, faultCheck } as AuditPlannerResult['tests'][number]['evidence'],
    }],
  })

  it('stores oracleQuality as 1 when the judge says no check catches the named fault, whatever it scored', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(withFaultCheck('none: the form fails to save')))
    await auditPlannerBatch(sampleCtx, { plan: samplePlan, request: sampleRequest })

    const planScoreInput = hoisted.writeRunPlanScoreMock.mock.calls[0][0]
    expect(planScoreInput.tests[0].oracleQuality).toBe(1)
    expect(planScoreInput.tests[0].evidence.faultCheck).toBe('none: the form fails to save')
    // the trace mirror and the composite read the same capped score
    const oracleRow = hoisted.recordScoreMock.mock.calls.map(c => c[0]).find(r => r.name.endsWith('.oracleQuality'))
    expect(oracleRow.value).toBe(1)
  })

  it('lowers PQI by the capped amount', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(withFaultCheck('Fault: save fails. The list check would fail.')))
    await auditPlannerBatch(sampleCtx, { plan: samplePlan, request: sampleRequest })
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(withFaultCheck('None: save fails')))
    await auditPlannerBatch(sampleCtx, { plan: samplePlan, request: sampleRequest })

    const [caught, missed] = hoisted.writeRunPlanScoreMock.mock.calls.map(c => c[0])
    expect(caught.tests[0].oracleQuality).toBe(3)
    expect(missed.pqi).toBeLessThan(caught.pqi)
  })

  it('caps nothing when the judge names a check, or skips the field', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(withFaultCheck('Fault: save fails; nonetheless the list check would fail.')))
    await auditPlannerBatch(sampleCtx, { plan: samplePlan, request: sampleRequest })
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(withFaultCheck(undefined)))
    await auditPlannerBatch(sampleCtx, { plan: samplePlan, request: sampleRequest })

    for (const [input] of hoisted.writeRunPlanScoreMock.mock.calls) expect(input.tests[0].oracleQuality).toBe(3)
  })
})

describe('auditPlannerBatch — a plan check on the sign-in page', () => {
  const LOGIN = { kind: 'freeform', text: 'the Login heading is visible' }
  const planWith = (extra: Record<string, unknown> = {}, checks: unknown[] = [LOGIN]) => ({
    overview: 'PIM',
    suites: [{
      name: 'PIM',
      tests: [{
        name: 'Admin can create a record',
        file: 'tests/records/create.spec.ts',
        steps: [
          { perform: 'Navigate to /records/new', expect: [] },
          { perform: 'Click Save', expect: [{ kind: 'freeform', text: 'Record appears in the list' }, ...checks] },
        ],
        ...extra,
      }],
    }],
  }) as unknown as PlaywrightPlan

  it('stores the flag in the saved flag counts and the trace, and leaves the score as it was', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))
    await auditPlannerBatch(sampleCtx, { plan: planWith(), request: sampleRequest })
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))
    await auditPlannerBatch(sampleCtx, { plan: planWith({}, []), request: sampleRequest })
    const [flagged, plain] = hoisted.writeRunPlanScoreMock.mock.calls.map(c => c[0])
    expect(flagged.flags.signInPageCheck).toBe(1)
    expect(plain.flags.signInPageCheck).toBe(0)
    expect(flagged.pqi).toBe(plain.pqi)
    expect(flagged.tests[0].oracleQuality).toBe(plain.tests[0].oracleQuality)
    const sent = hoisted.recordScoreMock.mock.calls.map(c => [c[0].name, c[0].value])
    expect(sent).toContainEqual(['auditor.planner.flags.signInPageCheckCount', 1])
  })

  it("doesn't flag a sign-in step's check", async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))
    await auditPlannerBatch(sampleCtx, { plan: planWith({ type: 'fixture', role: 'admin' }), request: sampleRequest })
    expect(hoisted.writeRunPlanScoreMock.mock.calls[0][0].flags.signInPageCheck).toBe(0)
  })
})

describe('auditPlannerBatch — pre-scan caps and disagreements', () => {
  // "Page shows" checks only that the whole page is visible, twice: the
  // pre-scan flags it, yet the judge says a check catches its fault.
  // "Filter by status" is clean, yet the judge says nothing catches its
  // fault. One test of each disagreement kind.
  const plan = {
    overview: 'Records',
    suites: [{
      name: 'Records',
      tests: [
        {
          name: 'Page shows',
          file: 'tests/page-shows.spec.ts',
          steps: [
            { perform: 'Open the records page', expect: [{ kind: 'visible', target: 'the page body', value: true }] },
            { perform: 'Open a record', expect: [{ kind: 'visible', target: 'the page body', value: true }] },
          ],
        },
        {
          name: 'Filter by status',
          file: 'tests/filter-by-status.spec.ts',
          steps: [{ perform: 'Choose Active', expect: [{ kind: 'freeform', text: 'Only active records are listed' }] }],
        },
      ],
    }],
  } as unknown as PlaywrightPlan
  const judged: AuditPlannerResult = {
    ...sampleAuditResult,
    tests: [
      {
        testName: 'Page shows',
        objectiveCompletion: 4,
        evidence: { objectiveEvidence: 'o', representativeStep: 'Open a record', strongestExpect: 'the page body is visible', faultCheck: 'Fault: the record does not open. "the page body is visible" would fail.' },
        oracleQuality: 4,
        stepExecutability: 4,
      },
      {
        testName: 'Filter by status',
        objectiveCompletion: 4,
        evidence: { objectiveEvidence: 'o', representativeStep: 'Choose Active', strongestExpect: 'Only active records are listed', faultCheck: 'none: the filter is ignored' },
        oracleQuality: 3,
        stepExecutability: 4,
      },
    ],
  }

  it('saves and mirrors the exact capped scores, the exact PQI and version 5', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(judged))
    await auditPlannerBatch(sampleCtx, { plan, request: sampleRequest })

    // Both oracles capped at 1: one by the pre-scan, one by the fault check.
    // Each test: (4×25×40 + 1×25×35 + 4×25×25) / 100 = 73.75; mean 73.75, rounded to 74.
    const saved = hoisted.writeRunPlanScoreMock.mock.calls[0][0]
    expect(saved.tests.map((t: { testName: string; oracleQuality: number; stepExecutability: number }) =>
      [t.testName, t.oracleQuality, t.stepExecutability])).toEqual([['Page shows', 1, 4], ['Filter by status', 1, 4]])
    expect(saved.pqi).toBe(74)
    expect(saved.schemaVersion).toBe(5)

    const mirrored = new Map(hoisted.recordScoreMock.mock.calls.map(c => [c[0].name, c[0].value]))
    expect(mirrored.get('auditor.planner.tests.page-shows.oracleQuality')).toBe(1)
    expect(mirrored.get('auditor.planner.tests.page-shows.stepExecutability')).toBe(4)
    expect(mirrored.get('auditor.planner.tests.filter-by-status.oracleQuality')).toBe(1)
    expect(mirrored.get('auditor.planner.pqi')).toBe(74)
    expect(mirrored.get('auditor.planner.schemaVersion')).toBe(5)
  })

  it('stores one of each disagreement in the saved flags and the trace, and counts both in a debug line', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(judged))
    const logEntries: string[] = []
    await auditPlannerBatch(sampleCtx, { plan, request: sampleRequest }, { log: (level, msg) => { if (level === 'debug') logEntries.push(msg) } })

    const saved = hoisted.writeRunPlanScoreMock.mock.calls[0][0]
    expect(saved.flags.weakExpect).toBe(2)
    expect(saved.flags.flaggedButModelCatches).toBe(1)
    expect(saved.flags.modelMissesButNotFlagged).toBe(1)

    const mirrored = new Map(hoisted.recordScoreMock.mock.calls.map(c => [c[0].name, c[0].value]))
    expect(mirrored.get('auditor.planner.flags.flaggedButModelCatchesCount')).toBe(1)
    expect(mirrored.get('auditor.planner.flags.modelMissesButNotFlaggedCount')).toBe(1)

    const line = logEntries.find(m => m.includes('pre-scan and judge disagree'))
    expect(line).toContain('1 flagged that the judge says a check catches')
    expect(line).toContain("1 the judge says nothing catches that weren't flagged")
  })

  it('stores zero disagreements and logs nothing when both sides agree', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))
    const logEntries: string[] = []
    await auditPlannerBatch(sampleCtx, { plan: samplePlan, request: sampleRequest }, { log: (_level, msg) => logEntries.push(msg) })

    const saved = hoisted.writeRunPlanScoreMock.mock.calls[0][0]
    expect(saved.flags.flaggedButModelCatches).toBe(0)
    expect(saved.flags.modelMissesButNotFlagged).toBe(0)
    expect(logEntries.some(m => m.includes('pre-scan and judge disagree'))).toBe(false)
  })
})

describe('auditPlannerBatch — failure paths', () => {
  it('does NOT write Mongo when LLM judge returns null', async () => {
    // runJudge returns null when the tool call is absent. Simulate by
    // returning an empty toolCalls array — runJudge will see no
    // matching tool call and return null.
    hoisted.callLlmMock.mockResolvedValueOnce({
      toolCalls: [],
      text: '',
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    })
    await auditPlannerBatch(sampleCtx, { plan: samplePlan, request: sampleRequest })
    expect(hoisted.writeRunPlanScoreMock).not.toHaveBeenCalled()
  })

  it('continues to Phoenix mirror when Mongo write throws (best-effort contract)', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))
    hoisted.writeRunPlanScoreMock.mockRejectedValueOnce(new Error('mongo offline'))

    const logEntries: Array<{ level: string; msg: string }> = []
    await auditPlannerBatch(
      sampleCtx,
      { plan: samplePlan, request: sampleRequest },
      { log: (level, msg) => logEntries.push({ level, msg }) },
    )

    // Mongo write attempted (and failed)
    expect(hoisted.writeRunPlanScoreMock).toHaveBeenCalledTimes(1)
    // Failure logged on a debug line (internal, off the tester's run log)
    expect(logEntries.some(e => e.level === 'debug' && e.msg.includes('Mongo write failed'))).toBe(true)
    // Phoenix mirror still fired despite the Mongo failure
    expect(hoisted.recordScoreMock).toHaveBeenCalled()
  })
})

describe('auditPlannerBatch — AgentExecution capture', () => {
  it('writes the auditor AgentExecution row BEFORE the audit row and stamps its _id as auditorExecutionId', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))

    await auditPlannerBatch(sampleCtx, { plan: samplePlan, request: sampleRequest })

    // Auditor AgentExecution write fired
    expect(hoisted.writeAgentExecutionMock).toHaveBeenCalledTimes(1)
    const execCall = hoisted.writeAgentExecutionMock.mock.calls[0][0]
    expect(execCall.agent).toBe('auditor')
    expect(execCall.stage).toBe('planner')
    expect(execCall.runId).toBe('run-1')
    // Auditor has no MCP tools → no toolCatalogHash
    expect(execCall.toolCatalogHash).toBeUndefined()

    // FK stamped on the audit row
    const planScoreInput = hoisted.writeRunPlanScoreMock.mock.calls[0][0]
    expect(planScoreInput.auditorExecutionId).toBe('auditor-exec-1')
  })

  it('omits auditorExecutionId on audit row when AgentExecution write failed (best-effort contract)', async () => {
    hoisted.writeAgentExecutionMock.mockResolvedValueOnce(null)
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))

    await auditPlannerBatch(sampleCtx, { plan: samplePlan, request: sampleRequest })

    const planScoreInput = hoisted.writeRunPlanScoreMock.mock.calls[0][0]
    expect(planScoreInput.auditorExecutionId).toBeUndefined()
    // Audit row STILL written — exec failure doesn't block audit
    expect(hoisted.writeRunPlanScoreMock).toHaveBeenCalledTimes(1)
  })
})

describe('auditPlannerBatch — objectiveCompletion persistence', () => {
  it('persists each test\'s objectiveCompletion and its words, and emits its Phoenix row', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))

    await auditPlannerBatch(sampleCtx, { plan: samplePlan, request: sampleRequest })

    const planScoreInput = hoisted.writeRunPlanScoreMock.mock.calls[0][0]
    expect(planScoreInput.tests[0].objectiveCompletion).toBe(3)
    expect(planScoreInput.tests[0].evidence.objectiveEvidence).toBe('Targets the create flow the request names.')
    const phoenixNames = hoisted.recordScoreMock.mock.calls.map(c => c[0].name)
    expect(phoenixNames).toContain('auditor.planner.tests.admin-can-create-a-record.objectiveCompletion')
    expect(phoenixNames).not.toContain('auditor.planner.objectiveCompletion')
    expect(phoenixNames).not.toContain('auditor.planner.instructionAdherence')
  })
})

describe('auditPlannerBatch — org model tier', () => {
  // Behavioral contract: a model set on the run's plan or org
  // override (resolved by the orchestrator into `options.orgAgentModels`)
  // flows through `resolveAgentConfig('auditor', request, orgAgentModels)`
  // and actually selects the model the judge calls. This exercises the
  // real resolution chain end-to-end through an in-run agent path — the
  // `'org'` tier wins over AppSettings/env but loses to a per-run
  // `request.agentConfig` override.
  it('resolves the auditor model from the org tier and calls that model', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))

    await auditPlannerBatch(
      sampleCtx,
      { plan: samplePlan, request: sampleRequest },
      { orgAgentModels: { auditor: { provider: 'anthropic', model: 'org-auditor-x' } } },
    )

    expect(hoisted.callLlmMock).toHaveBeenCalledTimes(1)
    expect(hoisted.callLlmMock.mock.calls[0][0].model).toBe('anthropic:org-auditor-x')
  })

  it('a per-run request override still wins over the org tier', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))

    await auditPlannerBatch(
      sampleCtx,
      {
        plan: samplePlan,
        request: {
          ...sampleRequest,
          // Per-run `agentConfig` carries a full `provider:model` spec
          // verbatim (only the org tier composes from separate fields).
          agentConfig: { auditor: { model: 'openai:per-run-auditor' } },
        } as unknown as TestRunRequest,
      },
      { orgAgentModels: { auditor: { provider: 'anthropic', model: 'org-auditor-x' } } },
    )

    expect(hoisted.callLlmMock.mock.calls[0][0].model).toBe('openai:per-run-auditor')
  })
})

describe('auditPlannerBatch — auditor↔planner parity', () => {
  it('threads the suggested candidates + background context into the judge prompt', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))

    await auditPlannerBatch(sampleCtx, {
      plan: samplePlan,
      request: sampleRequest,
      suggestedCandidates: [{ name: 'Reject empty search', intent: 'negative' }],
      backgroundContext: [{ filename: 'rules.md', text: 'Search needs at least one term.' }],
    })

    const userPrompt = hoisted.callLlmMock.mock.calls[0][0].userPrompt
    expect(userPrompt).toMatch(/## Suggested test candidates \(ADVISORY/)
    expect(userPrompt).toContain('Reject empty search')
    expect(userPrompt).toMatch(/## Background context/)
    expect(userPrompt).toContain('Search needs at least one term.')
  })

  it('checks the links against the saved tests the planner read, so a Requires a saved test meets is not flagged (ADR 0041)', async () => {
    const plan = {
      suites: [{ name: 'Employees', tests: [{
        name: 'Terminate an employee',
        file: 'tests/terminate.spec.ts',
        stateRequires: ['employee:active'],
        steps: [{ perform: 'Terminate the employee', expect: [{ kind: 'freeform', text: 'The employee shows as terminated' }] }],
      }] }],
    } as unknown as typeof samplePlan
    const savedActive = { name: 'Make the employee active', type: 'test' as const, stateId: 'employee:active', requires: [] }

    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))
    await auditPlannerBatch(sampleCtx, { plan, request: sampleRequest })
    expect(hoisted.callLlmMock.mock.calls[0][0].userPrompt)
      .toContain('- requiresNothingProvides: true (1 offender(s): "Terminate an employee" requires employee:active)')

    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))
    await auditPlannerBatch(sampleCtx, { plan, request: sampleRequest, savedProviders: [savedActive], keptSavedTests: [] })
    const userPrompt = hoisted.callLlmMock.mock.calls[1][0].userPrompt
    expect(userPrompt).toContain('- requiresNothingProvides: false')
    expect(userPrompt).toContain('- savedTestsThatProvideALabel:\n  - Provides `employee:active` · "Make the employee active"')
    // The flag is for the grader only: it isn't saved with the scores.
    expect(Object.keys(hoisted.writeRunPlanScoreMock.mock.calls[0][0].flags)).not.toContain('requiresNothingProvides')
  })
})

describe('selectPlannerAuditContext', () => {
  it('maps a rag augmentation to candidate summaries + background, mirroring the planner', () => {
    const out = selectPlannerAuditContext({
      kind: 'rag',
      // Out of order on purpose — the normalizer sorts to match the
      // planner's render + keep the prompt deterministic.
      suggestedCandidates: [
        { id: 'c1', name: 'Happy path', description: 'logs in', intent: 'happy-path' },
        { id: 'c2', name: 'Bad creds', description: 'rejects wrong password' },
      ],
      backgroundContexts: [
        { filename: 'long.md', backgroundContext: 'Big rules.', truncated: true },
        { filename: 'glossary.md', backgroundContext: 'A mark is a trademark.', truncated: false },
        // Empty summary — filtered out, mirroring the planner's own render.
        { filename: 'empty.md', backgroundContext: '', truncated: false },
      ],
    })
    // Candidates sorted by name.
    expect(out.suggestedCandidates).toEqual([
      { name: 'Bad creds', description: 'rejects wrong password' },
      { name: 'Happy path', description: 'logs in', intent: 'happy-path' },
    ])
    // Background sorted by filename, empty dropped, truncated marked.
    expect(out.backgroundContext).toEqual([
      { filename: 'glossary.md', text: 'A mark is a trademark.' },
      { filename: 'long.md (truncated)', text: 'Big rules.' },
    ])
  })

  it('maps a legacy-raw augmentation to background only (sorted by filename, no candidates)', () => {
    const out = selectPlannerAuditContext({
      kind: 'legacy-raw',
      referenceDocs: [
        { filename: 'zeta.md', text: 'Z text.' },
        { filename: 'alpha.md', text: 'A text.' },
      ],
    })
    expect(out.suggestedCandidates).toBeUndefined()
    expect(out.backgroundContext).toEqual([
      { filename: 'alpha.md', text: 'A text.' },
      { filename: 'zeta.md', text: 'Z text.' },
    ])
  })

  it('returns nothing for none / undefined / empty augmentation', () => {
    expect(selectPlannerAuditContext({ kind: 'none' })).toEqual({})
    expect(selectPlannerAuditContext(undefined)).toEqual({})
    expect(
      selectPlannerAuditContext({ kind: 'rag', suggestedCandidates: [], backgroundContexts: [] }),
    ).toEqual({})
    expect(selectPlannerAuditContext({ kind: 'legacy-raw', referenceDocs: [] })).toEqual({})
  })
})

/**
 * Stamping the plan's cost.
 *
 * The trap this guards: there is a `model` in scope inside the plan audit
 * stage and it is the AUDITOR's judge model, written as `payload.agentModel`
 * on an `AgentExecution` row stamped `agent: 'auditor'`. Pricing the
 * planner's tokens with it would bill the plan at the judge's rate — silent,
 * plausible-looking, and wrong. The planner's model is therefore threaded in
 * from the orchestrator, which already holds it.
 */
describe('auditPlannerBatch — plan cost stamping', () => {
  const PLAN_TOKENS = { promptTokens: 1_000_000, completionTokens: 500_000, totalTokens: 1_500_000 }

  it('prices the plan with the PLANNER model that was passed in', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))
    hoisted.listModelPricingMock.mockResolvedValue([
      { namePattern: 'openai:planner-x', provider: null, inputCentsPer1M: 100, outputCentsPer1M: 200 },
    ])

    await auditPlannerBatch(sampleCtx, {
      plan: samplePlan,
      request: sampleRequest,
      planningTokens: PLAN_TOKENS,
      plannerModel: 'openai:planner-x',
    })

    const input = hoisted.writeRunPlanScoreMock.mock.calls[0][0]
    // 1e6 × 100/1e6 + 5e5 × 200/1e6 = 100 + 100 = 200 cents.
    expect(input.planningCostCents).toBe(200)
  })

  it('stores NO cost when the planner model was not passed in', async () => {
    // The auditor's own model is in scope here and is priced in the catalog
    // below. If the implementation ever reached for it, this row would come
    // back with a cost instead of without one.
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))
    hoisted.listModelPricingMock.mockResolvedValue([
      { namePattern: 'openai:gpt-4o-mini', provider: null, inputCentsPer1M: 999_999, outputCentsPer1M: 999_999 },
      { namePattern: 'openai:planner-x', provider: null, inputCentsPer1M: 100, outputCentsPer1M: 200 },
    ])

    await auditPlannerBatch(sampleCtx, {
      plan: samplePlan,
      request: sampleRequest,
      planningTokens: PLAN_TOKENS,
    })

    const input = hoisted.writeRunPlanScoreMock.mock.calls[0][0]
    expect(input.planningCostCents).toBeUndefined()
  })

  it('stores no cost when no tokens were captured', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))
    hoisted.listModelPricingMock.mockResolvedValue([
      { namePattern: 'openai:planner-x', provider: null, inputCentsPer1M: 100, outputCentsPer1M: 200 },
    ])

    await auditPlannerBatch(sampleCtx, {
      plan: samplePlan,
      request: sampleRequest,
      plannerModel: 'openai:planner-x',
    })

    const input = hoisted.writeRunPlanScoreMock.mock.calls[0][0]
    expect(input.planningCostCents).toBeUndefined()
  })

  it('still writes the score when the pricing read fails', async () => {
    // Pricing is provenance. A catalog outage must not lose an audit whose
    // judge call has already been paid for.
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(sampleAuditResult))
    hoisted.listModelPricingMock.mockRejectedValue(new Error('BI offline'))

    await auditPlannerBatch(sampleCtx, {
      plan: samplePlan,
      request: sampleRequest,
      planningTokens: PLAN_TOKENS,
      plannerModel: 'openai:planner-x',
    })

    expect(hoisted.writeRunPlanScoreMock).toHaveBeenCalledTimes(1)
    const input = hoisted.writeRunPlanScoreMock.mock.calls[0][0]
    expect(input.planningCostCents).toBeUndefined()
    expect(input.pqi).toBeGreaterThan(0)
  })
})

describe('auditPlannerBatch — masking at save', () => {
  it('masks a registered secret in the whole-plan evidence and in each test\'s evidence', async () => {
    const SECRET = 'hunter2-acme-password'
    const quoting: AuditPlannerResult = {
      ...sampleAuditResult,
      planEvidence: { ...sampleAuditResult.planEvidence, requestSummary: `Sign in with ${SECRET} and create a record.` },
      tests: [{ ...sampleAuditResult.tests[0]!, evidence: { ...sampleAuditResult.tests[0]!.evidence, representativeStep: `Type ${SECRET}` } }],
    }
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(quoting))
    const dispose = registerActiveBearers([SECRET])
    try {
      await auditPlannerBatch(sampleCtx, { plan: samplePlan, request: sampleRequest })
    } finally {
      dispose()
    }
    const input = hoisted.writeRunPlanScoreMock.mock.calls[0][0]
    expect(JSON.stringify(input)).not.toContain(SECRET)
    expect(input.evidence.requestSummary).toBe('Sign in with [REDACTED] and create a record.')
  })
})
