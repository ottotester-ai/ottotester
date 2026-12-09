/**
 * The planner phase with prerequisite tests (ADR 0041), through the real
 * planner phase and agent loop. The save step's data calls are stood in
 * for, so each case reads what was saved and in which order:
 *
 *   - a normal test keeps its Provides label, and the test that requires it
 *     is linked to it, the provider saved first;
 *   - a broken link goes back to the planner, which fixes it in the same run;
 *   - a saved test sent again by its exact name with a label gains the label;
 *   - a Requires with no provider by the time it is saved blocks the test.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { planner, plannerContext } from './_plannerPhase.js'
import { stepResponse } from '@server/infrastructure/llm/__tests__/_mockModel.js'

// One stand-in vector for every test, and a judge that calls any two the
// same, for the near-duplicate case below. Off unless that case turns it on.
const nearDup = vi.hoisted(() => ({ model: 'test-embedding-model' }))
vi.mock('@server/domain/testCases/retrieval/embed.js', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@server/domain/testCases/retrieval/embed.js')),
  resolveEmbeddingDimensions: () => 3,
  resolveEmbeddingModel: () => nearDup.model,
  // Records one embed through the sink it is handed, as the real helper's
  // embed does, so a test can see where the planner meters it.
  tryEmbedTestCase: async (_input: unknown, _log: unknown, opts?: { usageSink?: { record: (e: unknown) => void } }) => {
    opts?.usageSink?.record({ usage: { promptTokens: 7, completionTokens: 0, totalTokens: 7, inputTokens: 7, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }, agent: 'embedding' })
    return { vector: [1, 0, 0], embeddingModel: nearDup.model, embeddingDimensions: 3, embeddedAt: new Date() }
  },
}))
vi.mock('../dedupJudge.js', () => ({
  buildDedupAdjudicator: () => async () => ({ verdict: 'same', reason: 'Both create an employee.' }),
}))

// No retrieval log to read: the run made no candidate retrievals.
vi.mock('@server/application/candidateTests/inferCandidateId.js', () => ({
  loadRetrievalNameMapForRun: async () => new Map(),
  resolveCandidateLink: () => undefined,
}))

// The org's Run budgets, for the cases that use the real planner limit: 50
// steps per test.
vi.mock('@server/domain/orgs/settings/orgSettingsRepository.js', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@server/domain/orgs/settings/orgSettingsRepository.js')),
  getOrCreateByOrgId: async () => ({ runBudgets: { iterationsPerTestCase: 50 } }),
}))

const { runPlannerPhase } = await import('../planner.js')
const { plannedTestIds } = await import('@server/application/pipeline/orchestrator.js')
const { testCaseRepo } = await import('@server/domain/testCases/index.js')
const { TestPlanRepository } = await import('@server/domain/testPlans/index.js')

const calls = planner
// The harness's plan stand-in has no overview write; this file's plans reach it.
Object.assign(TestPlanRepository.prototype, { updateOverview: async () => undefined })
const FOUR_STEPS = { steps: 4, perTest: 4, tests: 1, prerequisiteRoom: 0, source: 'server' as const }
planner.budget = FOUR_STEPS

const repo = testCaseRepo as unknown as Record<string, unknown>
let saved: Array<Record<string, unknown>>
let runDir: string

beforeEach(() => {
  calls.generateText.mockReset()
  vi.stubEnv('TESTCASE_SEMANTIC_DEDUP_ENABLED', 'false')
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'planner-prereq-'))
  saved = []
  Object.assign(repo, {
    upsertByName: vi.fn(async (row: Record<string, unknown>) => {
      const persisted = { _id: `tc-${saved.length + 1}`, status: 'planned', ...row }
      saved.push(persisted)
      return persisted
    }),
    findProviderByStateId: vi.fn(async () => null),
    findFixturePlanByRole: vi.fn(async () => null),
    addStateIdIfAbsent: vi.fn(async () => true),
    markBlocked: vi.fn(async () => undefined),
    findProvidersForVariant: vi.fn(async () => []),
    findByPlan: vi.fn(async () => []),
  })
})
afterEach(() => {
  vi.unstubAllEnvs()
  planner.dedupJudgeEnabled = false
  planner.budget = FOUR_STEPS
  planner.realUserPrompt = false
  for (const k of ['upsertByName', 'findProviderByStateId', 'findFixturePlanByRole', 'addStateIdIfAbsent', 'markBlocked']) delete repo[k]
  Object.assign(repo, { findProvidersForVariant: async () => [], findByPlan: async () => [] })
  try { fs.rmSync(runDir, { recursive: true, force: true }) } catch { /* best effort */ }
})

const mcpClient = {
  getSdkToolSchemas: () => [],
  isOwnTool: (name: string) => name.startsWith('browser_'),
  callTool: vi.fn(async () => ({ content: 'ok', isError: false })),
} as never
const usage = { inputTokens: 10, outputTokens: 10, totalTokens: 20 }
function done(plan: unknown, id: string) {
  const input = { plan, summary: 's' }
  return {
    toolCalls: [{ toolCallId: id, toolName: 'done', input }],
    text: '', finishReason: 'tool-calls', usage,
    ...stepResponse([{ role: 'assistant', content: [{ type: 'tool-call', toolCallId: id, toolName: 'done', input }] }]),
  }
}
function toolReply(toolCallId: string): string | undefined {
  const { messages } = calls.generateText.mock.calls.at(-1)![0] as {
    messages: Array<{ role: string; content: Array<{ toolCallId?: string; output?: { value: string } }> }>
  }
  return messages.filter(m => m.role === 'tool').flatMap(m => m.content).find(p => p.toolCallId === toolCallId)?.output?.value
}

const test_ = (name: string, extra: Record<string, unknown> = {}) => ({
  name, file: `tests/${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.spec.ts`, description: `Catches ${name} breaking.`,
  steps: [{ perform: name, expect: [{ kind: 'visible', target: 'the result', value: true }] }], ...extra,
})
const planOf = (...tests: unknown[]) => ({ overview: 'o', suites: [{ name: 'Employees', tests }] })
const context = () => plannerContext({ runDir, maxTestCases: 1, aiInstructions: 'Test terminating an employee.' })

describe('the planner phase with prerequisite tests', () => {
  it('saves the prerequisite test with its label first, and links the test that requires it', async () => {
    calls.generateText.mockResolvedValueOnce(done(planOf(
      test_('Terminate an employee', { stateRequires: ['employee:active'] }),
      test_('Make the employee active', { stateId: 'employee:active' }),
    ), 'done-1'))

    await runPlannerPhase(context(), mcpClient)

    expect(saved.map(r => r.name)).toEqual(['Make the employee active', 'Terminate an employee'])
    expect(saved[0]).toMatchObject({ type: 'test', stateId: 'employee:active' })
    expect(saved[1]).toMatchObject({ type: 'test', dependencies: [saved[0]._id] })
    expect(saved[1].stateId).toBeUndefined()
  })

  it('sends a badly formed label back to the planner, saves nothing, and saves the fixed plan', async () => {
    calls.generateText
      .mockResolvedValueOnce(done(planOf(test_('Give the leave type a balance', { stateId: 'leave-type-with-balance' })), 'done-1'))
      .mockResolvedValueOnce(done(planOf(test_('Give the leave type a balance', { stateId: 'leave-type:with-balance' })), 'done-2'))

    await runPlannerPhase(context(), mcpClient)

    expect(toolReply('done-1')).toContain('the Provides label "leave-type-with-balance" is not in the entity:state form')
    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({ stateId: 'leave-type:with-balance' })
  })

  it('refuses a Requires that neither the plan nor the saved tests provide, naming it', async () => {
    calls.generateText
      .mockResolvedValueOnce(done(planOf(test_('Terminate an employee', { stateRequires: ['employee:active'] })), 'done-1'))
      .mockResolvedValueOnce(done(planOf(), 'done-2'))

    await runPlannerPhase(context(), mcpClient)

    expect(toolReply('done-1')).toContain('no test provides "employee:active"')
    expect(saved).toEqual([])
  })

  it('refuses a second test for a label a saved test provides, naming the saved test', async () => {
    Object.assign(repo, { findProvidersForVariant: vi.fn(async () => [{ _id: 'tc-old', name: 'Create an employee', type: 'test', stateId: 'employee:exists', dependencies: [], requires: [] }]) })
    calls.generateText
      .mockResolvedValueOnce(done(planOf(test_('Add an employee', { stateId: 'employee:exists' })), 'done-1'))
      .mockResolvedValueOnce(done(planOf(), 'done-2'))

    await runPlannerPhase(context(), mcpClient)

    expect(toolReply('done-1')).toContain('the saved test "Create an employee" already provides "employee:exists"')
  })

  it('gives a saved test the label when the planner sends it again by its exact name', async () => {
    const original = TestPlanRepository.prototype.find
    TestPlanRepository.prototype.find = async () => ({ _id: 'plan-1' }) as never
    Object.assign(repo, { findByPlan: vi.fn(async () => [{ _id: 'tc-old', name: 'Create an employee', type: 'test', status: 'scripted' }]) })
    try {
      calls.generateText.mockResolvedValueOnce(done(planOf(test_('Create an employee', { stateId: 'employee:exists' })), 'done-1'))

      await runPlannerPhase(context(), mcpClient)

      expect(repo.addStateIdIfAbsent).toHaveBeenCalledWith('tc-old', 'employee:exists')
      // The saved test itself is not written over.
      expect(saved).toEqual([])
    } finally {
      TestPlanRepository.prototype.find = original
    }
  })

  it('has the saved test keep its cleanup with the label when a test in the plan requires it', async () => {
    const original = TestPlanRepository.prototype.find
    TestPlanRepository.prototype.find = async () => ({ _id: 'plan-1' }) as never
    Object.assign(repo, { findByPlan: vi.fn(async () => [{ _id: 'tc-old', name: 'Create an employee', type: 'test', status: 'scripted' }]) })
    try {
      calls.generateText.mockResolvedValueOnce(done(planOf(
        test_('Create an employee', { stateId: 'employee:exists' }),
        test_('Update an employee', { stateRequires: ['employee:exists'] }),
      ), 'done-1'))

      await runPlannerPhase(context(), mcpClient)

      expect(repo.addStateIdIfAbsent).toHaveBeenCalledWith('tc-old', 'employee:exists')
    } finally {
      TestPlanRepository.prototype.find = original
    }
  })

  it('returns as planned only the tests it saved: not a dropped repeat, nor a saved prerequisite test it only requires', async () => {
    const original = TestPlanRepository.prototype.find
    TestPlanRepository.prototype.find = async () => ({ _id: 'plan-1' }) as never
    Object.assign(repo, {
      findByPlan: vi.fn(async () => [{ _id: 'tc-search', name: 'Search employees', type: 'test', status: 'scripted' }]),
      findProvidersForVariant: vi.fn(async () => [{ _id: 'tc-create', name: 'Create an employee', type: 'test', stateId: 'employee:exists', dependencies: [], requires: [] }]),
      findProviderByStateId: vi.fn(async () => ({ _id: 'tc-create' })),
    })
    try {
      calls.generateText.mockResolvedValueOnce(done(planOf(
        test_('Search employees'),
        test_('Make the employee active', { stateId: 'employee:active', stateRequires: ['employee:exists'] }),
        test_('Terminate an employee', { stateRequires: ['employee:active'] }),
      ), 'done-1'))

      const result = await runPlannerPhase(context(), mcpClient)

      const planned = plannedTestIds(result.testCases)
      expect(planned).toEqual(saved.map(r => r._id))
      expect(saved.map(r => r.name)).toEqual(['Make the employee active', 'Terminate an employee'])
      expect(planned).not.toContain('tc-search')
      expect(planned).not.toContain('tc-create')
    } finally {
      TestPlanRepository.prototype.find = original
    }
  })

  it('hands the grader only the saved tests this plan sends again, not every saved test', async () => {
    const original = TestPlanRepository.prototype.find
    TestPlanRepository.prototype.find = async () => ({ _id: 'plan-1' }) as never
    Object.assign(repo, {
      findByPlan: vi.fn(async () => [
        { _id: 'tc-a', name: 'Old test A', type: 'test', status: 'scripted' },
        { _id: 'tc-b', name: 'Old test B', type: 'test', status: 'scripted' },
      ]),
    })
    try {
      calls.generateText.mockResolvedValueOnce(done(planOf(test_('Brand new test')), 'done-1'))
      const onlyNew = await runPlannerPhase(context(), mcpClient)
      expect(onlyNew.auditInputs?.keptSavedTests).toEqual([])

      calls.generateText.mockResolvedValueOnce(done(planOf(test_('Brand new test'), test_('Old test A')), 'done-2'))
      const withA = await runPlannerPhase(context(), mcpClient)
      expect(withA.auditInputs?.keptSavedTests.map(k => k.name)).toEqual(['Old test A'])
    } finally {
      TestPlanRepository.prototype.find = original
    }
  })

  it('blocks a test whose Requires has no provider by the time it is saved, instead of saving it unlinked', async () => {
    // The plan check counted a saved provider that is gone when the save
    // step looks it up.
    Object.assign(repo, { findProvidersForVariant: vi.fn(async () => [{ _id: 'tc-gone', name: 'Make the employee active', type: 'test', stateId: 'employee:active', dependencies: [], requires: [] }]) })
    calls.generateText.mockResolvedValueOnce(done(planOf(test_('Terminate an employee', { stateRequires: ['employee:active'] })), 'done-1'))

    await runPlannerPhase(context(), mcpClient)

    expect(saved[0]).toMatchObject({ name: 'Terminate an employee', dependencies: [] })
    expect(repo.markBlocked).toHaveBeenCalledWith(
      saved[0]._id,
      'This test requires "employee:active", but no test provides it. Plan again so a test provides it.',
      'generation',
    )
  })

  it('sends back a new prerequisite test the near-duplicate check judges the same as a saved test, and takes the fix', async () => {
    vi.stubEnv('TESTCASE_SEMANTIC_DEDUP_ENABLED', 'true')
    planner.dedupJudgeEnabled = true
    const original = TestPlanRepository.prototype.find
    TestPlanRepository.prototype.find = async () => ({ _id: 'plan-1' }) as never
    Object.assign(repo, { findByPlan: vi.fn(async () => [{
      _id: 'tc-old', name: 'Create an employee', type: 'test', status: 'scripted',
      vector: [1, 0, 0], embeddingModel: nearDup.model, embeddingDimensions: 3,
    }]) })
    try {
      calls.generateText
        .mockResolvedValueOnce(done(planOf(test_('Create an employee for other tests', { stateId: 'employee:exists' })), 'done-1'))
        .mockResolvedValueOnce(done(planOf(test_('Create an employee', { stateId: 'employee:exists' })), 'done-2'))

      const ctx = context()
      await runPlannerPhase(ctx, mcpClient)
      // The near-duplicate check's embeds are in the run's own tracker.
      expect((ctx as unknown as { tokenTracker: { getCalls(): Array<{ tool?: string }> } }).tokenTracker.getCalls().some(c => c.tool === 'embedding')).toBe(true)

      expect(toolReply('done-1')).toContain(
        'Send "Create an employee" again under its exact name with the label "employee:exists", instead of planning a second test.')
      expect(repo.addStateIdIfAbsent).toHaveBeenCalledWith('tc-old', 'employee:exists')
      expect(saved).toEqual([])
    } finally {
      TestPlanRepository.prototype.find = original
    }
  })

  it('leaves a used-up saved test, sent again under its exact name, out of the near-duplicate check', async () => {
    vi.stubEnv('TESTCASE_SEMANTIC_DEDUP_ENABLED', 'true')
    planner.dedupJudgeEnabled = true
    const original = TestPlanRepository.prototype.find
    TestPlanRepository.prototype.find = async () => ({ _id: 'plan-1' }) as never
    Object.assign(repo, { findByPlan: vi.fn(async () => [{
      _id: 'tc-old', name: 'Create an employee', type: 'test', status: 'scripted', wasConsumed: true,
      wasConsumedDiagnosis: 'The employee already exists.',
      vector: [1, 0, 0], embeddingModel: nearDup.model, embeddingDimensions: 3,
    }]) })
    try {
      calls.generateText.mockResolvedValueOnce(done(planOf(test_('Create an employee', { stateId: 'employee:exists' })), 'done-1'))

      await runPlannerPhase(context(), mcpClient)

      // Not compared with its own saved copy: the plan is saved first time.
      expect(saved.map(r => r.name)).toEqual(['Create an employee'])
    } finally {
      TestPlanRepository.prototype.find = original
    }
  })

  it('relinks tests whose prerequisite test was deleted once the plan is saved, and drops notes a re-planned test no longer needs', async () => {
    const harnessRelink = repo.relinkDeletedPrerequisites
    const relink = vi.fn(async () => ({ relinked: ['tc-old'], unblocked: ['tc-old'] }))
    const keep = vi.fn(async () => undefined)
    // The re-planned "Terminate an employee" comes back from the save with
    // notes for two deleted tests; the plan now requires only one of them.
    const upsert = vi.fn(async (row: Record<string, unknown>) => {
      const persisted = {
        _id: `tc-${saved.length + 1}`, status: 'planned', ...row,
        ...(row.name === 'Terminate an employee'
          ? { deletedPrerequisites: [{ stateId: 'team:exists', name: 'Create a team' }, { stateId: 'employee:active', name: 'Create an employee' }] }
          : {}),
      }
      saved.push(persisted)
      return persisted
    })
    Object.assign(repo, { relinkDeletedPrerequisites: relink, keepDeletedPrerequisites: keep, upsertByName: upsert })
    try {
      calls.generateText.mockResolvedValueOnce(done(planOf(
        test_('Add an active employee', { stateId: 'employee:active' }),
        test_('Terminate an employee', { stateRequires: ['employee:active'] }),
      ), 'done-1'))

      await runPlannerPhase(context(), mcpClient)

      const terminate = saved.find(r => r.name === 'Terminate an employee')!
      expect(keep).toHaveBeenCalledTimes(1)
      expect(keep).toHaveBeenCalledWith(terminate._id, ['employee:active'])
      // The relink runs once, for the variant, after every test is saved.
      expect(relink).toHaveBeenCalledTimes(1)
      expect(relink).toHaveBeenCalledWith('var-1')
      expect(relink.mock.invocationCallOrder[0]).toBeGreaterThan(Math.max(...upsert.mock.invocationCallOrder))
    } finally {
      Object.assign(repo, { relinkDeletedPrerequisites: harnessRelink })
      delete repo.keepDeletedPrerequisites
    }
  })

  it('gives a saved test with no Requires the ones sent with it again under its exact name', async () => {
    const original = TestPlanRepository.prototype.find
    TestPlanRepository.prototype.find = async () => ({ _id: 'plan-1' }) as never
    Object.assign(repo, {
      findByPlan: vi.fn(async () => [{ _id: 'tc-old', name: 'Make the employee active', type: 'test', status: 'scripted', dependencies: [] }]),
      addDependencies: vi.fn(async () => undefined),
    })
    try {
      calls.generateText.mockResolvedValueOnce(done(planOf(
        test_('Create an employee', { stateId: 'employee:exists' }),
        test_('Make the employee active', { stateId: 'employee:active', stateRequires: ['employee:exists'] }),
      ), 'done-1'))

      await runPlannerPhase(context(), mcpClient)

      expect(saved.map(r => r.name)).toEqual(['Create an employee'])
      expect(repo.addStateIdIfAbsent).toHaveBeenCalledWith('tc-old', 'employee:active')
      expect(repo.addDependencies).toHaveBeenCalledWith('tc-old', [saved[0]._id])
    } finally {
      TestPlanRepository.prototype.find = original
      delete repo.addDependencies
    }
  })

  it('sends back a loop through a used-up saved test it re-plans, and saves the fixed plan', async () => {
    const original = TestPlanRepository.prototype.find
    TestPlanRepository.prototype.find = async () => ({ _id: 'plan-1' }) as never
    Object.assign(repo, {
      findByPlan: vi.fn(async () => [{
        _id: 'tc-a', name: 'Open a request', type: 'test', status: 'scripted', stateId: 'x:a',
        wasConsumed: true, wasConsumedDiagnosis: 'The request was already open.', dependencies: [],
      }]),
      findProvidersForVariant: vi.fn(async () => [{ _id: 'tc-a', name: 'Open a request', type: 'test', stateId: 'x:a', dependencies: [], requires: [] }]),
      findProviderByStateId: vi.fn(async (_v: string, label: string) => (label === 'x:a' ? { _id: 'tc-a' } : null)),
      clearWasConsumed: vi.fn(async () => undefined),
    })
    try {
      calls.generateText
        .mockResolvedValueOnce(done(planOf(
          test_('Open a request', { stateRequires: ['x:b'] }),
          test_('Approve a request', { stateId: 'x:b', stateRequires: ['x:a'] }),
        ), 'done-1'))
        .mockResolvedValueOnce(done(planOf(
          test_('Open a request'),
          test_('Approve a request', { stateId: 'x:b', stateRequires: ['x:a'] }),
        ), 'done-2'))

      await runPlannerPhase(context(), mcpClient)

      expect(toolReply('done-1')).toContain('These tests require each other in a loop')
      // The fixed plan is saved: B links to the re-planned A, A to nothing new.
      const a = saved.find(r => r.name === 'Open a request')!
      const b = saved.find(r => r.name === 'Approve a request')!
      expect(b.dependencies).toEqual(['tc-a'])
      expect(a.dependencies).toEqual([])
    } finally {
      TestPlanRepository.prototype.find = original
      delete repo.clearWasConsumed
    }
  })

  it('logs which prerequisite test a requirement links to, by name, in plain words', async () => {
    const logs: string[] = []
    calls.generateText.mockResolvedValueOnce(done(planOf(
      test_('Create an active employee', { stateId: 'employee:active' }),
      test_('Terminate an employee', {
        stateRequires: ['employee:active'],
        stateRequiresProvenance: [{ stateId: 'employee:active', source: 'heuristic', confidence: 'high', rationale: 'Terminating needs an active employee.' }],
      }),
    ), 'done-1'))

    await runPlannerPhase(plannerContext({ runDir, maxTestCases: 1, aiInstructions: 'x', log: (l, m) => { logs.push(`${l}: ${m}`) } }), mcpClient)

    // A link between tests is an internal: debug. The AI's rationale is
    // on no line.
    expect(logs).toContain('debug: "Terminate an employee" requires "employee:active", which the prerequisite test "Create an active employee" provides (found from heuristic, high confidence)')
    expect(logs.join('\n')).not.toContain('Terminating needs an active employee')
    expect(logs.join('\n')).not.toContain('state fixture')
  })

})

describe('the planner phase with "Automatically plan prerequisite tests" cleared', () => {
  const cleared = (log?: (level: string, msg: string) => void) => plannerContext({
    runDir, maxTestCases: 1, aiInstructions: 'Test terminating an employee.', planPrerequisiteTests: false, log,
  })

  it('sends back a plan with labels and saves the plan without them', async () => {
    calls.generateText
      .mockResolvedValueOnce(done(planOf(
        test_('Create an employee', { stateId: 'employee:exists' }),
        test_('Terminate an employee', { stateRequires: ['employee:exists'] }),
      ), 'done-1'))
      .mockResolvedValueOnce(done(planOf(test_('Terminate an employee')), 'done-2'))

    await runPlannerPhase(cleared(), mcpClient)

    expect(toolReply('done-1')).toContain('Prerequisite tests are turned off for this template')
    expect(saved.map(r => r.name)).toEqual(['Terminate an employee'])
    expect(saved[0].stateId).toBeUndefined()
  })

  it('saves a plan sent as text on the last step without its labels or links, and says so', async () => {
    // One step, so the loop takes plain text as the answer and `done`
    // never sees the plan.
    planner.budget = { steps: 1, perTest: 1, tests: 1, prerequisiteRoom: 0, source: 'server' }
    const warnings: string[] = []
    calls.generateText.mockResolvedValueOnce({
      toolCalls: [], finishReason: 'stop', usage, ...stepResponse([]),
      text: JSON.stringify(planOf(
        test_('Create an employee', { stateId: 'employee:exists' }),
        test_('Terminate an employee', { stateRequires: ['employee:exists'] }),
        test_('Seed a pending leave request', { type: 'fixture', role: 'admin', stateId: 'leave:pending' }),
      )),
    })

    await runPlannerPhase(cleared((level, msg) => { if (level === 'warn') warnings.push(msg) }), mcpClient)

    expect(calls.generateText).toHaveBeenCalledTimes(1)
    expect(saved.map(r => r.name)).toEqual(['Create an employee', 'Terminate an employee'])
    for (const row of saved) {
      expect(row.stateId).toBeUndefined()
      expect(row.dependencies ?? []).toEqual([])
    }
    // The data setup step is left out, not saved as a sign-in step.
    expect(repo.findFixturePlanByRole).not.toHaveBeenCalled()
    expect(repo.markBlocked).not.toHaveBeenCalled()
    expect(warnings).toContain(
      'plan · done · prerequisite tests are off for this template, so the Provides and Requires labels, any own copies, and any values handed on between tests, were taken off "Create an employee", "Terminate an employee", '
        + 'and the data setup step "Seed a pending leave request" was left out before saving · each test sets up the data it needs in its own steps',
    )
  })

  it('takes a from off a field and leaves a handOn field out when saving a plan sent as text', async () => {
    planner.budget = { steps: 1, perTest: 1, tests: 1, prerequisiteRoom: 0, source: 'server' }
    calls.generateText.mockResolvedValueOnce({
      toolCalls: [], finishReason: 'stop', usage, ...stepResponse([]),
      text: JSON.stringify(planOf(
        test_('Create an employee', { plannedDataFields: [
          { key: 'employeeFirstName', value: 'Ada', source: 'fill' },
          { key: 'employeeId', source: 'handOn' },
        ] }),
        test_('Terminate an employee', { plannedDataFields: [
          { key: 'employeeFirstName', source: 'fill', from: { stateId: 'employee:exists', key: 'employeeFirstName' } },
        ] }),
      )),
    })

    await runPlannerPhase(cleared(), mcpClient)

    const fieldsOf = (name: string) => saved.find(r => r.name === name)?.plannedDataFields
    expect(fieldsOf('Create an employee')).toEqual([{ key: 'employeeFirstName', value: 'Ada', source: 'fill' }])
    expect(fieldsOf('Terminate an employee')).toEqual([{ key: 'employeeFirstName', source: 'fill' }])
  })

  it('gives no saved test a label it would gain from a plan test sent again under its name', async () => {
    planner.budget = { steps: 1, perTest: 1, tests: 1, prerequisiteRoom: 0, source: 'server' }
    const original = TestPlanRepository.prototype.find
    TestPlanRepository.prototype.find = async () => ({ _id: 'plan-1' }) as never
    Object.assign(repo, { findByPlan: vi.fn(async () => [{ _id: 'tc-old', name: 'Create an employee', type: 'test', status: 'scripted' }]) })
    try {
      calls.generateText.mockResolvedValueOnce({
        toolCalls: [], finishReason: 'stop', usage, ...stepResponse([]),
        text: JSON.stringify(planOf(test_('Create an employee', { stateId: 'employee:exists' }))),
      })

      await runPlannerPhase(cleared(), mcpClient)

      expect(repo.addStateIdIfAbsent).not.toHaveBeenCalled()
    } finally {
      TestPlanRepository.prototype.find = original
    }
  })
})

describe('the planner phase passing the setting on, with the real limit and prompt', () => {
  /** One planning run asking for 3 tests at the org's 50 steps per test:
   * the limit the loop was given, and what the run told the planner. */
  async function plan(planPrerequisiteTests: boolean) {
    planner.budget = null
    planner.realUserPrompt = true
    // A ceiling above the org's 50, so nothing lowers it.
    vi.stubEnv('MAX_PLANNER_PER_TEST_ITERATIONS', '100')
    const logs: string[] = []
    calls.generateText.mockResolvedValueOnce(done(planOf(test_('Terminate an employee')), 'done-1'))
    const result = await runPlannerPhase(plannerContext({
      runDir, maxTestCases: 3, aiInstructions: 'Test terminating an employee.', planPrerequisiteTests, log: (_l, m) => { logs.push(m) },
    }), mcpClient)
    const { messages } = calls.generateText.mock.calls[0][0] as { messages: Array<{ role: string; content: unknown }> }
    const prompt = String(messages.find(m => m.role === 'user')?.content)
    return { steps: result.executionRecord?.maxIterations, logs, prompt }
  }

  it('selected: twice the steps, and the prompt plans prerequisite tests', async () => {
    const run = await plan(true)

    expect(run.steps).toBe(300)
    expect(run.logs).toContain("Planner limit 300 steps: 50 per test × 3 tests, plus room for 3 prerequisite tests, set in this organization's Run budgets")
    expect(run.prompt).toContain("Prerequisite tests (tests with a `stateId` that other tests require) don't count toward this number")
    expect(run.prompt).not.toContain('Prerequisite tests are off for this run')
  })

  it('cleared: per-test steps times tests, and the prompt says prerequisite tests are off', async () => {
    const run = await plan(false)

    expect(run.steps).toBe(150)
    expect(run.logs).toContain("Planner limit 150 steps: 50 per test × 3 tests, set in this organization's Run budgets")
    expect(run.prompt).toContain('**Prerequisite tests are off for this run.**')
  })
})

describe('the planner phase with cleanups', () => {
  it("saves the cleanup steps or the reason there are none, a prerequisite test's too", async () => {
    const remove = [{ perform: 'Find the employee by name and delete it', expect: [] }]
    calls.generateText.mockResolvedValueOnce(done(planOf(
      test_('Create an employee', { stateId: 'employee:exists', cleanupSteps: remove }),
      test_('Update an employee', { stateRequires: ['employee:exists'] }),
      test_('Add an employee for later tests', { stateId: 'employee:created', cleanupSteps: remove }),
      test_('Add a new employee', { cleanupSteps: remove }),
      test_('Add a leave type', { noCleanupReason: 'Leave types can only be archived.' }),
      test_('Search the employee list'),
    ), 'done-1'))

    await runPlannerPhase(context(), mcpClient)

    const byName = (name: string) => saved.find(r => r.name === name)!
    expect(byName('Add a new employee').cleanupSteps).toEqual([expect.objectContaining({ perform: 'Find the employee by name and delete it' })])
    expect(byName('Add a leave type')).toMatchObject({ cleanupSteps: [], noCleanupReason: 'Leave types can only be archived.' })
    // Sent empty, so a re-plan that drops a cleanup clears the old one.
    expect(byName('Search the employee list')).toMatchObject({ cleanupSteps: [], noCleanupReason: '' })
    // Required by "Update an employee": its cleanup is kept, and the run
    // removes its data once the pass's tests are done.
    expect(byName('Create an employee').cleanupSteps).toEqual([expect.objectContaining({ perform: 'Find the employee by name and delete it' })])
    // A label nothing requires cleans up like any other test.
    expect(byName('Add an employee for later tests').cleanupSteps).toEqual([expect.objectContaining({ perform: 'Find the employee by name and delete it' })])
  })
})

describe('the planner phase with own copies of a chain', () => {
  it('saves the copies of the labels a test is linked to, and an empty list for a test that shares', async () => {
    calls.generateText.mockResolvedValueOnce(done(planOf(
      test_('Create an employee', { stateId: 'employee:exists', plannedDataFields: [{ key: 'city', value: 'Austin', source: 'fill' }] }),
      test_('Terminate an employee', {
        stateRequires: ['employee:exists'],
        ownCopies: [{ stateId: 'employee:exists', details: [{ stateId: 'employee:exists', key: 'city', value: 'Houston' }] }],
      }),
      test_('Update an employee', { stateRequires: ['employee:exists'] }),
    ), 'done-1'))

    await runPlannerPhase(context(), mcpClient)

    const byName = (name: string) => saved.find(r => r.name === name)!
    expect(byName('Terminate an employee').ownCopies).toEqual([
      { stateId: 'employee:exists', details: [{ stateId: 'employee:exists', key: 'city', value: 'Houston' }] },
    ])
    // Sent empty, so a re-plan that stops asking for a copy clears it.
    expect(byName('Update an employee').ownCopies).toEqual([])
    expect(byName('Create an employee').ownCopies).toEqual([])
  })

  it('writes the copies sent with a saved test again under its exact name over the ones it has', async () => {
    const original = TestPlanRepository.prototype.find
    TestPlanRepository.prototype.find = async () => ({ _id: 'plan-1' }) as never
    Object.assign(repo, {
      findByPlan: vi.fn(async () => [
        { _id: 'tc-create', name: 'Create an employee', type: 'test', status: 'scripted', stateId: 'employee:exists', dependencies: [] },
        { _id: 'tc-old', name: 'Terminate an employee', type: 'test', status: 'scripted', dependencies: ['tc-create'] },
      ]),
      findProvidersForVariant: vi.fn(async () => [{
        _id: 'tc-create', name: 'Create an employee', type: 'test', stateId: 'employee:exists', dependencies: [], requires: [], fields: [],
      }]),
      setOwnCopies: vi.fn(async () => undefined),
    })
    try {
      calls.generateText.mockResolvedValueOnce(done(planOf(
        test_('Terminate an employee', { ownCopies: [{ stateId: 'employee:exists' }] }),
      ), 'done-1'))

      await runPlannerPhase(context(), mcpClient)

      expect(saved).toEqual([])
      expect(repo.setOwnCopies).toHaveBeenCalledWith('tc-old', [{ stateId: 'employee:exists' }])
    } finally {
      TestPlanRepository.prototype.find = original
      delete repo.setOwnCopies
    }
  })

  it('takes own copies off a plan sent as text with prerequisite tests off', async () => {
    planner.budget = { steps: 1, perTest: 1, tests: 1, prerequisiteRoom: 0, source: 'server' }
    calls.generateText.mockResolvedValueOnce({
      toolCalls: [], finishReason: 'stop', usage, ...stepResponse([]),
      text: JSON.stringify(planOf(test_('Terminate an employee', { ownCopies: [{ stateId: 'employee:exists' }] }))),
    })

    await runPlannerPhase(plannerContext({
      runDir, maxTestCases: 1, aiInstructions: 'Test terminating an employee.', planPrerequisiteTests: false,
    }), mcpClient)

    expect(saved).toHaveLength(1)
    expect(saved[0].ownCopies).toEqual([])
  })
})
