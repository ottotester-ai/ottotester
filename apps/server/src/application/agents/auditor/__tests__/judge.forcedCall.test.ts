/**
 * The grader through the real gate and the real aggregator adapter, against
 * a stand-in supplier, for the two ways a forced call goes wrong there:
 *
 *   - the supplier refuses forcing, and the adapter's "forcing refused" fix
 *     resends without it: the plan audit still saves its score;
 *   - the model answers in prose every time: the SDK throws on a forced
 *     call, and the grader treats that as "no tool call", with its usual
 *     retries, rather than giving up after one attempt.
 *
 * `plannerBatch.test.ts` mocks `callLlm` away, so it cannot see either.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { z } from 'zod'

const hoisted = vi.hoisted(() => ({
  recordScoreMock: vi.fn(),
  writeRunPlanScoreMock: vi.fn(),
}))

vi.mock('@server/infrastructure/observability/index.js', () => ({
  getProvider: () => ({
    enabled: true,
    recordScore: hoisted.recordScoreMock,
    buildTelemetryOptions: () => ({}),
  }),
}))

vi.mock('@server/infrastructure/bi/index.js', async () => {
  const actual = await vi.importActual<typeof import('@server/infrastructure/bi/index.js')>(
    '@server/infrastructure/bi/index.js',
  )
  return {
    ...actual,
    getMetricsRepository: () => ({
      writeRunPlanScore: hoisted.writeRunPlanScoreMock,
      listModelPricing: vi.fn(async () => []),
      findRunPlanScoreByRunId: vi.fn(),
      writeRunScores: vi.fn(),
      writeRunScore: vi.fn(),
      findRunScores: vi.fn(async () => []),
      findRunScoresByRunId: vi.fn(async () => []),
      writeAgentExecution: vi.fn(async () => ({ _id: 'exec-1', runId: 'run-1', agent: 'auditor', stage: 'planner' })),
      findAgentExecutionsByRunId: vi.fn(async () => []),
    }),
  }
})

import { auditPlannerBatch, type AuditPlannerResult } from '@server/application/agents/auditor/index.js'
import { runJudge } from '@server/application/agents/auditor/judge.js'
import { __resetModelClients } from '@server/infrastructure/llm/modelClients.js'
import type { PlaywrightPlan } from '@server/domain/testPlans/types.js'
import type { TestRunRequest } from '@server/types/index.js'

const MODEL = 'openrouter:anthropic/claude-sonnet-5.5'
const REFUSAL = readFileSync(
  new URL('../../../../infrastructure/llm/__tests__/fixtures/openrouterForcingRefused.json', import.meta.url),
  'utf8',
)

const answer = (message: Record<string, unknown>, finish: string) => ({
  status: 200,
  body: JSON.stringify({
    id: 'gen-1', object: 'chat.completion', created: 0, model: 'm',
    choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: finish }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }),
})
const toolAnswer = (args: unknown) => answer({
  content: null,
  tool_calls: [{ id: 'c1', type: 'function', function: { name: 'submitAudit', arguments: JSON.stringify(args) } }],
}, 'tool_calls')
const proseAnswer = () => answer({ content: 'Here is my assessment in words.' }, 'stop')

/** A stand-in supplier that answers in order and keeps every request body. */
function standIn(...replies: Array<{ status: number; body: string }>) {
  const bodies: Array<Record<string, unknown>> = []
  vi.stubGlobal('fetch', vi.fn(async (_input: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)))
    const reply = replies[Math.min(bodies.length - 1, replies.length - 1)]!
    return new Response(reply.body, { status: reply.status, headers: { 'content-type': 'application/json' } })
  }))
  return { bodies }
}

const originalEnv = { ...process.env }
beforeEach(() => {
  process.env = { ...originalEnv }
  process.env.MODEL_BASE_URL_OPENROUTER = 'http://aggregator.test/api/v1'
  process.env.MODEL_API_KEY_OPENROUTER = 'test-key'
  process.env.AUDITOR_MODEL = MODEL
  delete process.env.AUDITOR_ENABLED
  delete process.env.JUDGE_TOOL_CALL_RETRIES
  hoisted.recordScoreMock.mockReset()
  hoisted.writeRunPlanScoreMock.mockReset()
  hoisted.writeRunPlanScoreMock.mockResolvedValue(undefined)
  __resetModelClients()
})
afterEach(() => {
  process.env = originalEnv
  __resetModelClients()
  vi.unstubAllGlobals()
})

describe('runJudge with a model that answers in prose every time', () => {
  it('makes its set number of attempts, warns that it gave up, and returns nothing', async () => {
    const { bodies } = standIn(proseAnswer())
    const logs: Array<{ level: string; msg: string }> = []
    const result = await runJudge({
      systemPrompt: 's',
      userPrompt: 'u',
      schema: z.object({ score: z.number() }),
      ctx: { runId: 'run-1', kind: 'plan-quality' },
      model: MODEL,
      temperature: 0,
      billing: { orgId: 'org-test' },
    }, (level, msg) => logs.push({ level, msg }))

    expect(result).toBeNull()
    expect(bodies).toHaveLength(3)
    const warnings = logs.filter(l => l.level === 'warn')
    expect(warnings).toHaveLength(2)
    expect(warnings[0]!.msg).toContain('judge returned no submitAudit tool call (attempt 3/3')
    // Then the review says, in fixed words, that it was skipped.
    expect(warnings[1]!.msg).toBe("review · skipped · the plan review didn't run: its AI model sent no usable answer · this run's plan wasn't reviewed")
    expect(logs.some(l => l.msg.includes('judge call failed'))).toBe(false)
  })
})

describe('auditPlannerBatch through a supplier that refuses forcing', () => {
  const plan: PlaywrightPlan = {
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
  const graded: AuditPlannerResult = {
    planEvidence: { requestSummary: 'CRUD smoke.' },
    tests: [{
      testName: 'Admin can create a record',
      evidence: {
        objectiveEvidence: 'Targets the create flow.',
        representativeStep: 'Click Save',
        strongestExpect: 'Record appears in the list',
        faultCheck: 'Fault: the form fails to save. "Record appears in the list" would fail.',
      },
      objectiveCompletion: 3,
      oracleQuality: 3,
      stepExecutability: 3,
    }],
  }

  it("saves the plan's score after the fix resends the grader's call", async () => {
    const { bodies } = standIn({ status: 400, body: REFUSAL }, toolAnswer(graded))
    const lines: string[] = []
    await auditPlannerBatch(
      { runId: 'run-1', workspaceId: 'ws-1', orgId: 'org-test' },
      {
        plan,
        request: { categories: { crud: true, search: false, accessibility: false, readability: false, performance: false } } as unknown as TestRunRequest,
      },
      { log: (_level: string, msg: string) => lines.push(msg) } as never,
    )

    expect(bodies.map(b => b.tool_choice)).toEqual(['required', 'auto'])
    expect(hoisted.writeRunPlanScoreMock).toHaveBeenCalledTimes(1)
    const saved = hoisted.writeRunPlanScoreMock.mock.calls[0]![0]
    expect(saved.runId).toBe('run-1')
    expect(saved.tests.map((t: { testName: string }) => t.testName)).toEqual(['Admin can create a record'])
    expect(lines.some(l => l.startsWith('[supplier fix] forcing refused: OpenRouter'))).toBe(true)
    expect(lines.some(l => l.includes('judge call failed'))).toBe(false)
  })
})
