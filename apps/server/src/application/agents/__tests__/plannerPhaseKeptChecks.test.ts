/**
 * The planner phase with a picked proposed test made from a team's existing
 * test, through the real planner phase and agent loop. The save step's data
 * calls and the proposed-test lookup are stood in for:
 *
 *   - a plan that doesn't keep to the team's test goes back to the planner,
 *     twice at most, and a test that still doesn't isn't saved;
 *   - the saved test has the proposed test's own checks, their code and its
 *     link, and is signed in only when its source is;
 *   - a used-up one that is planned again keeps its saved checks;
 *   - an ordinary pick is planned and saved as before.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { planner, plannerContext } from './_plannerPhase.js'
import { KEPT_CHECKS_RULE } from '@server/application/scriptProcessing/index.js'
import { stepResponse } from '@server/infrastructure/llm/__tests__/_mockModel.js'

const picks = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>>, writeProblems: [] as Array<[string, Record<string, unknown>]> }))
// One stand-in vector for every test, and a judge that calls any two the
// same, for the near-duplicate case. Off unless that case turns it on.
const nearDup = vi.hoisted(() => ({ model: 'test-embedding-model' }))
vi.mock('@server/domain/testCases/retrieval/embed.js', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@server/domain/testCases/retrieval/embed.js')),
  resolveEmbeddingDimensions: () => 3,
  resolveEmbeddingModel: () => nearDup.model,
  tryEmbedTestCase: async () => ({ vector: [1, 0, 0], embeddingModel: nearDup.model, embeddingDimensions: 3, embeddedAt: new Date() }),
}))
vi.mock('../dedupJudge.js', () => ({
  buildDedupAdjudicator: () => async () => ({ verdict: 'same', reason: 'Both search the documents.' }),
}))
vi.mock('@server/domain/candidateTests/candidateTestRepository.js', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@server/domain/candidateTests/candidateTestRepository.js')),
  findManyByIds: async (ids: string[]) => picks.rows.filter(r => ids.includes(String(r._id))),
  recordWriteProblem: async (id: string, problem: Record<string, unknown>) => { picks.writeProblems.push([id, problem]) },
}))
// No retrieval log to read; the pick link itself is the real one.
vi.mock('@server/application/candidateTests/inferCandidateId.js', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@server/application/candidateTests/inferCandidateId.js')),
  loadRetrievalNameMapForRun: async () => new Map(),
}))
vi.mock('@server/domain/orgs/settings/orgSettingsRepository.js', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@server/domain/orgs/settings/orgSettingsRepository.js')),
  getOrCreateByOrgId: async () => ({ runBudgets: { iterationsPerTestCase: 50 } }),
}))

const { runPlannerPhase } = await import('../planner.js')
const { testCaseRepo } = await import('@server/domain/testCases/index.js')
const { TestPlanRepository } = await import('@server/domain/testPlans/index.js')

const calls = planner
Object.assign(TestPlanRepository.prototype, { updateOverview: async () => undefined })
planner.budget = { steps: 4, perTest: 4, tests: 1, prerequisiteRoom: 0, source: 'server' as const }

const repo = testCaseRepo as unknown as Record<string, unknown>
let saved: Array<Record<string, unknown>>
let runDir: string

const expected = (description: string) => ({ kind: 'freeform', description })
const migratedPick = {
  _id: 'cand-1', workspaceId: 'ws-1', applicationId: 'app-1', active: true,
  name: 'Finds a stopword',
  description: 'Searching for a stopword finds the documents that hold it.',
  steps: [
    { perform: 'Search for "the"', expect: [expected('The results list shows 3 documents'), expected('Each result highlights "the"')] },
    { perform: 'Open the first result', expect: [expected('The document opens at the match')] },
  ],
  sourceTest: {
    file: 'e2e/search.spec.ts', title: 'finds a stopword',
    checks: [
      { words: 'Each result highlights "the"', code: 'await expect(mark).toHaveText("the")', runs: 'always' },
      { words: 'The document opens at the match', code: 'expect(doc).toBeInViewport()' },
    ],
  },
}
const ordinaryPick = { ...migratedPick, _id: 'cand-2', name: 'Sorts by date', sourceTest: undefined }

beforeEach(() => {
  calls.generateText.mockReset()
  picks.writeProblems = []
  planner.credentialRoles = []
  // A saved sign-in step for Admin, so a test planned as Admin can run.
  planner.fixturePlans = [{ type: 'fixture', role: 'Admin', name: 'Sign in as Admin' }]
  vi.stubEnv('TESTCASE_SEMANTIC_DEDUP_ENABLED', 'false')
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'planner-kept-checks-'))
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

const visible = (target: string) => ({ kind: 'visible', target, value: true })
/** A planned test whose steps list the numbers of results they check. */
const plannedTest = (name: string, checksPerStep: number[][], extra: Record<string, unknown> = {}) => ({
  name, file: `tests/${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.spec.ts`, description: `Catches ${name} breaking.`,
  steps: checksPerStep.map((checks, i) => ({ perform: `step ${i + 1}`, expect: [], checks })),
  ...extra,
})
const planOf = (...tests: unknown[]) => ({ overview: 'o', suites: [{ name: 'Search', tests }] })

const logs: string[] = []
function context(pickedCandidateIds: string[]) {
  logs.length = 0
  const ctx = plannerContext({ runDir, maxTestCases: 1, aiInstructions: '' }) as unknown as { request: Record<string, unknown>; log: unknown }
  ctx.log = (_level: string, msg: string) => { logs.push(msg) }
  ctx.request.pickedCandidateIds = pickedCandidateIds
  return ctx as never
}

describe("the planner phase with a pick made from a team's existing test", () => {
  it('sends back a plan that keeps to it differently, and saves the fixed one with its own checks and their code', async () => {
    picks.rows = [migratedPick]
    const wrong = plannedTest('Finds a stopword', [[1], [9], []], { cleanupSteps: [{ perform: 'Delete it', expect: [] }] })
    wrong.steps[0]!.expect = [visible('the page')] as never
    calls.generateText
      .mockResolvedValueOnce(done(planOf(wrong), 'done-1'))
      .mockResolvedValueOnce(done(planOf(plannedTest('Finds a stopword', [[], [1, 2], [], [3]])), 'done-2'))

    await runPlannerPhase(context(['cand-1']), mcpClient)

    const reply = toolReply('done-1')!
    expect(reply).toContain(KEPT_CHECKS_RULE)
    expect(reply).toContain('- "Finds a stopword": no step checks result 2, "Each result highlights "the""; no step checks result 3, "The document opens at the match"; '
      + 'step 1 adds a check of its own, "the page is visible"; step 2 checks result 9, and there is no such result; step 3 comes after its last check, "step 3"; it adds cleanup steps')
    expect(logs).toContain("plan · retried · sent the plan back, try 1 of 2 · 1 test(s) don't check what the team's own test checks, in 6 place(s)")
    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({ name: 'Finds a stopword', candidateTestId: 'cand-1', keepsAllChecks: true, cleanupSteps: [] })
    const text = (words: string) => ({ kind: 'freeform', text: words })
    expect((saved[0]!.mcpSteps as Array<{ expect: unknown }>).map(s => s.expect)).toEqual([
      [], [text('The results list shows 3 documents'), text('Each result highlights "the"')], [], [text('The document opens at the match')],
    ])
    expect(saved[0]!.sourceChecks).toEqual([
      { words: 'Each result highlights "the"', code: 'await expect(mark).toHaveText("the")', runs: 'always' },
      { words: 'The document opens at the match', code: 'await expect(doc).toBeInViewport()' },
    ])
    expect(picks.writeProblems).toEqual([])
  })

  it("saves only the data its steps type or pick, and says so when there is none, so a test planned again loses the old", async () => {
    const fields = [{ key: 'term', value: 'the', source: 'fill' }, { key: 'count', value: '3', source: 'assertion' }]
    for (const [given, kept] of [[fields, [fields[0]]], [[fields[1]], []], [undefined, []]]) {
      saved.length = 0
      picks.rows = [migratedPick]
      calls.generateText.mockResolvedValueOnce(done(planOf(plannedTest('Finds a stopword', [[1, 2, 3]], given ? { plannedDataFields: given } : {})), 'done-1'))
      await runPlannerPhase(context(['cand-1']), mcpClient)
      expect(saved[0]!.plannedDataFields).toEqual(kept)
    }
    // Any other test keeps what the plan gives it.
    saved.length = 0
    calls.generateText.mockResolvedValueOnce(done(planOf({ name: 'Sorts', file: 'tests/sorts.spec.ts', description: 'd', steps: [{ perform: 'Sort', expect: [visible('the list')] }], plannedDataFields: [fields[1]] }), 'done-2'))
    await runPlannerPhase(context([]), mcpClient)
    expect(saved[0]!.plannedDataFields).toEqual([fields[1]])
  })

  it('sends it back twice, then takes the plan and leaves out the test that still does not, with why, and blocks the one that needs it', async () => {
    picks.rows = [migratedPick]
    const still = () => planOf(
      plannedTest('Finds a stopword', [[1], [2]], { stateId: 'document:found' }),
      { name: 'Prints it', file: 'tests/prints.spec.ts', description: 'd', stateRequires: ['document:found'], steps: [{ perform: 'Print', expect: [visible('the print')] }] },
    )
    planner.budget = { ...planner.budget!, steps: 6 }
    try {
      calls.generateText
        .mockResolvedValueOnce(done(still(), 'done-1'))
        .mockResolvedValueOnce(done(still(), 'done-2'))
        .mockResolvedValueOnce(done(still(), 'done-3'))

      await runPlannerPhase(context(['cand-1']), mcpClient)
    } finally {
      planner.budget = { ...planner.budget!, steps: 4 }
    }

    expect(calls.generateText).toHaveBeenCalledTimes(3)
    expect(saved.map(s => s.name)).toEqual(['Prints it'])
    expect(repo.markBlocked).toHaveBeenCalledWith('tc-1', expect.stringContaining('This test requires "document:found", but no test provides it.'), 'generation')
    expect(picks.writeProblems).toEqual([['cand-1', {
      reason: "The plan for this test didn't check what your own test checks, so it wasn't saved.",
      steps: ['No step checks result 3, "The document opens at the match".'],
      runId: 'run-1',
    }]])
    // The log gives the reason and a count; the problems quote the team's
    // checks, which are recorded on the pick, not logged.
    expect(logs).toContain("plan · not-written · test: Finds a stopword · The plan for this test didn't check what your own test checks, so it wasn't saved · 1 problem")
    expect(logs.join('\n')).not.toContain('The document opens at the match')
  })

  it("names the proposed test's own step in the reason it is sent back with, and tells the planner the plan's", async () => {
    picks.rows = [migratedPick]
    const withOwn = plannedTest('Finds a stopword', [[1], [2], [], [3]])
    withOwn.steps[2]!.expect = [visible('an extra')] as never
    const still = () => planOf(withOwn, { name: 'Prints it', file: 'tests/prints.spec.ts', description: 'd', steps: [{ perform: 'Print', expect: [visible('the print')] }] })
    planner.budget = { ...planner.budget!, steps: 6 }
    try {
      calls.generateText
        .mockResolvedValueOnce(done(still(), 'done-1'))
        .mockResolvedValueOnce(done(still(), 'done-2'))
        .mockResolvedValueOnce(done(still(), 'done-3'))
      await runPlannerPhase(context(['cand-1']), mcpClient)
      expect(toolReply('done-2')).toContain('step 3 adds a check of its own, "an extra is visible"')
    } finally {
      planner.budget = { ...planner.budget!, steps: 4 }
    }

    expect(picks.writeProblems.map(([id, p]) => [id, p.steps])).toEqual([['cand-1', ['Step 2 ("Open the first result") adds a check of its own, "an extra is visible".']]])
    expect(logs).toContain("plan · not-written · test: Finds a stopword · The plan for this test didn't check what your own test checks, so it wasn't saved · 1 problem")
    expect(logs.join('\n')).not.toContain('an extra is visible')
  })

  it('holds a plan sent as plain text on the last step to it too', async () => {
    picks.rows = [migratedPick]
    planner.budget = { ...planner.budget!, steps: 1 }
    try {
      const plan = { plan: planOf(plannedTest('Finds a stopword', [[1, 2]])) }
      calls.generateText.mockResolvedValueOnce({
        toolCalls: [], text: JSON.stringify(plan), finishReason: 'stop', usage,
        ...stepResponse([{ role: 'assistant', content: [{ type: 'text', text: JSON.stringify(plan) }] }]),
      })
      await runPlannerPhase(context(['cand-1']), mcpClient)
    } finally {
      planner.budget = { ...planner.budget!, steps: 4 }
    }
    expect(saved).toEqual([])
    expect(picks.writeProblems.map(([id, p]) => [id, p.steps])).toEqual([['cand-1', ['No step checks result 3, "The document opens at the match".']]])
  })

  it('says why a pick the plan leaves out was not made, and that a signed-out one may have been asked to sign in', async () => {
    picks.rows = [migratedPick, { ...migratedPick, _id: 'cand-3', name: 'Opens the help', sourceTest: { file: 'e2e/help.spec.ts', signsIn: false } }, ordinaryPick]
    calls.generateText.mockResolvedValueOnce(done(planOf({ ...plannedTest('Sorts by date', []), steps: [{ perform: 'Sort', expect: [visible('the list')] }] }), 'done-1'))

    await runPlannerPhase(context(['cand-1', 'cand-3', 'cand-2']), mcpClient)

    expect(picks.writeProblems).toEqual([
      ['cand-1', { reason: 'The plan left this test out, so nothing was saved. Its steps may not work in the app.', steps: [], runId: 'run-1' }],
      ['cand-3', { reason: 'The plan left this test out, so nothing was saved. Your own test runs signed out, and the app may have asked it to sign in.', steps: [], runId: 'run-1' }],
    ])
    expect(saved.map(s => s.name)).toEqual(['Sorts by date'])
  })

  it.each([
    ['signed in', true, undefined, "it isn't signed in, and the test it is made from is"],
    ['signed out', false, 'Admin', 'it signs in, and the test it is made from runs signed out'],
  ])('sends back a plan of a source that is %s, planned the other way', async (_, signsIn, role, said) => {
    picks.rows = [{ ...migratedPick, sourceTest: { ...migratedPick.sourceTest, signsIn } }]
    planner.credentialRoles = ['Admin']
    const right = [[1], [2], [3]]
    calls.generateText
      .mockResolvedValueOnce(done(planOf(plannedTest('Finds a stopword', right, role ? { role } : {})), 'done-1'))
      .mockResolvedValueOnce(done(planOf(plannedTest('Finds a stopword', right, role ? {} : { role: 'Admin' })), 'done-2'))

    await runPlannerPhase(context(['cand-1']), mcpClient)

    expect(toolReply('done-1')).toContain(`- "Finds a stopword": ${said}`)
    expect(saved.map(s => s.role)).toEqual([signsIn ? 'Admin' : undefined])
  })

  it('tells the planner the numbers, the preconditions and whether it is signed in', async () => {
    picks.rows = [{ ...migratedPick, preconditions: ['Signed in as an editor'], sourceTest: { ...migratedPick.sourceTest, signsIn: true } }]
    planner.realUserPrompt = true
    try {
      calls.generateText.mockResolvedValueOnce(done(planOf(plannedTest('Finds a stopword', [[1, 2, 3]], { role: 'Admin' })), 'done-1'))
      await runPlannerPhase(context(['cand-1']), mcpClient)
    } finally {
      planner.realUserPrompt = false
    }
    const prompt = JSON.stringify(calls.generateText.mock.calls[0])
    expect(prompt).toContain("**Made from the team's own test.** Signed in: yes.")
    expect(prompt).toContain('- Signed in as an editor')
    expect(prompt).toContain('- result 3: The document opens at the match')
  })

  it.each([['a role', { role: 'Admin' }], ['none', {}]])('takes %s for a source that does not say', async (_, extra) => {
    picks.rows = [migratedPick]
    planner.credentialRoles = ['Admin']
    calls.generateText.mockResolvedValueOnce(done(planOf(plannedTest('Finds a stopword', [[1, 2, 3]], extra)), 'done-1'))
    await runPlannerPhase(context(['cand-1']), mcpClient)
    expect(calls.generateText).toHaveBeenCalledTimes(1)
    expect(saved).toHaveLength(1)
  })

  it('plans any other used-up test as freely as before', async () => {
    const original = TestPlanRepository.prototype.find
    TestPlanRepository.prototype.find = async () => ({ _id: 'plan-1' }) as never
    Object.assign(repo, {
      findByPlan: vi.fn(async () => [{ _id: 'tc-used', name: 'Adds a user', type: 'test', status: 'scripted', wasConsumed: true, mcpSteps: [{ perform: 'Save', expect: [visible('the toast')] }] }]),
      clearWasConsumed: vi.fn(async () => undefined),
    })
    picks.rows = []
    try {
      calls.generateText.mockResolvedValueOnce(done(planOf({ ...plannedTest('Adds a user', []), steps: [{ perform: 'Save it', expect: [visible('the row')] }] }), 'done-1'))
      await runPlannerPhase(context([]), mcpClient)
    } finally {
      TestPlanRepository.prototype.find = original
      delete repo.clearWasConsumed
    }
    expect(calls.generateText).toHaveBeenCalledTimes(1)
    expect((saved[0]!.mcpSteps as Array<{ expect: unknown[] }>).map(s => s.expect)).toEqual([[visible('the row')]])
    expect(saved[0]!.sourceChecks).toBeUndefined()
  })

  it('gives it no role from its words, and keeps it a test whatever its name says', async () => {
    planner.credentialRoles = ['Admin']
    picks.rows = [{ ...migratedPick, name: 'Sign in as Admin', steps: [{ perform: 'Open the page', expect: [expected('The "Sign in" link is there for the Admin')] }], sourceTest: { file: 'a.spec.ts' } }]
    calls.generateText.mockResolvedValueOnce(done(planOf(plannedTest('Sign in as Admin', [[1]], { type: 'fixture' })), 'done-1'))
    await runPlannerPhase(context(['cand-1']), mcpClient)
    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({ name: 'Sign in as Admin', type: 'test', keepsAllChecks: true })
    expect(saved[0]!.role).toBeUndefined()
  })

  it('takes no sign-in from its words when its source runs signed out', async () => {
    planner.credentialRoles = ['Admin']
    picks.rows = [{ ...migratedPick, steps: [{ perform: 'Open the page', expect: [expected('The "Sign in" link is there')] }], sourceTest: { file: 'a.spec.ts', signsIn: false } }]
    calls.generateText.mockResolvedValueOnce(done(planOf({ ...plannedTest('Finds a stopword', [[1]]), steps: [{ perform: 'Open the Sign in page as Admin', expect: [], checks: [1] }] }), 'done-1'))
    await runPlannerPhase(context(['cand-1']), mcpClient)
    expect(calls.generateText).toHaveBeenCalledTimes(1)
    expect(saved).toHaveLength(1)
    expect(saved[0]!.role).toBeUndefined()
  })

  it('still reads an ordinary pick\'s role from its words, and takes no mark from the planner', async () => {
    planner.credentialRoles = ['Admin']
    picks.rows = [ordinaryPick]
    calls.generateText.mockResolvedValueOnce(done(planOf({
      ...plannedTest('Sorts by date', []), keepsAllChecks: true, steps: [{ perform: 'Sign in as Admin and sort', expect: [visible('the list')] }],
    }), 'done-1'))
    await runPlannerPhase(context(['cand-2']), mcpClient)
    expect(saved[0]).toMatchObject({ name: 'Sorts by date', role: 'Admin' })
    expect(saved[0]!.keepsAllChecks).toBeUndefined()
  })

  it('keeps the saved checks, role and cleanup of a used-up one that is planned again, a person\'s edits among them', async () => {
    const original = TestPlanRepository.prototype.find
    TestPlanRepository.prototype.find = async () => ({ _id: 'plan-1' }) as never
    const saves = [
      { kind: 'text_equals', target: 'the toast', value: 'Saved' },
      { kind: 'freeform', text: 'The row is there, as I changed it' },
    ]
    const cleanupSteps = [{ perform: 'Delete the user', expect: [] }]
    Object.assign(repo, {
      findByPlan: vi.fn(async () => [{
        _id: 'tc-used', name: 'Adds a user', type: 'test', status: 'scripted', wasConsumed: true, keepsAllChecks: true, role: 'Admin', cleanupSteps,
        mcpSteps: [{ perform: 'Save', expect: [saves[0]] }, { expect: [saves[1]] }],
        sourceChecks: [{ words: 'the toast has text "Saved"', code: "expect(toast).toHaveText('Saved')" }, { words: 'The row is there', code: 'expect(row).toBeVisible()' }],
      }]),
      clearWasConsumed: vi.fn(async () => undefined),
    })
    picks.rows = []
    planner.realUserPrompt = true
    try {
      calls.generateText
        .mockResolvedValueOnce(done(planOf(plannedTest('Adds a user', [[1]])), 'done-1'))
        // Its cleanup stays, with no reason for having none beside it.
        .mockResolvedValueOnce(done(planOf(plannedTest('Adds a user', [[], [1], [2]], { cleanupSteps: [], noCleanupReason: 'nothing to clean up' })), 'done-2'))
      await runPlannerPhase(context([]), mcpClient)
    } finally {
      TestPlanRepository.prototype.find = original
      delete repo.clearWasConsumed
      planner.realUserPrompt = false
    }
    const prompt = JSON.stringify(calls.generateText.mock.calls[0])
    expect(prompt).toContain('result 2: The row is there, as I changed it')
    expect(toolReply('done-1')).toContain('- "Adds a user": no step checks result 2, "The row is there, as I changed it"')
    expect((saved[0]!.mcpSteps as Array<{ expect: unknown[] }>).flatMap(s => s.expect)).toEqual(saves)
    expect(saved[0]).toMatchObject({ cleanupSteps, noCleanupReason: '' })
    expect(saved[0]!.sourceChecks).toEqual([{ words: 'the toast has text "Saved"', code: "await expect(toast).toHaveText('Saved')" }])
  })

  it('saves it even when the near-duplicate checks judge it the same as a saved test, a prerequisite one included', async () => {
    vi.stubEnv('TESTCASE_SEMANTIC_DEDUP_ENABLED', 'true')
    planner.dedupJudgeEnabled = true
    const original = TestPlanRepository.prototype.find
    TestPlanRepository.prototype.find = async () => ({ _id: 'plan-1' }) as never
    Object.assign(repo, { findByPlan: vi.fn(async () => [{
      _id: 'tc-old', name: 'Search the documents', type: 'test', status: 'scripted',
      vector: [1, 0, 0], embeddingModel: nearDup.model, embeddingDimensions: 3,
    }]) })
    picks.rows = [migratedPick]
    try {
      calls.generateText.mockResolvedValueOnce(done(planOf(plannedTest('Finds a stopword', [[1, 2], [3]], { stateId: 'document:found' })), 'done-1'))

      await runPlannerPhase(context(['cand-1']), mcpClient)

      // Accepted at the first done: the prerequisite near-duplicate check
      // left it out, and so did the pass after planning.
      expect(calls.generateText).toHaveBeenCalledTimes(1)
      expect(saved).toHaveLength(1)
      expect(saved[0]).toMatchObject({ name: 'Finds a stopword', keepsAllChecks: true, stateId: 'document:found' })
    } finally {
      TestPlanRepository.prototype.find = original
    }
  })

  it('sends the pick back to Proposed tests with the reason when a test of its name already exists, and saves nothing over it', async () => {
    const original = TestPlanRepository.prototype.find
    TestPlanRepository.prototype.find = async () => ({ _id: 'plan-1' }) as never
    Object.assign(repo, { findByPlan: vi.fn(async () => [{ _id: 'tc-hand', name: 'Finds a stopword', type: 'test', status: 'scripted' }]) })
    picks.rows = [migratedPick]
    try {
      calls.generateText.mockResolvedValueOnce(done(planOf(plannedTest('Finds a stopword', [[1, 2], [3]])), 'done-1'))

      await runPlannerPhase(context(['cand-1']), mcpClient)

      // Planned, since only a test linked to the pick covers it, then not
      // saved over the hand-written test of the same name.
      expect(saved).toEqual([])
      expect(picks.writeProblems).toEqual([['cand-1', {
        reason: `A test named "Finds a stopword" already exists on this variant, so OttoTester didn't save a second one. Rename this proposed test or the existing test, then create it again.`,
        steps: [],
        runId: 'run-1',
      }]])
    } finally {
      TestPlanRepository.prototype.find = original
    }
  })

  it('plans and saves an ordinary pick as before, without the rule', async () => {
    picks.rows = [ordinaryPick]
    calls.generateText.mockResolvedValueOnce(done(planOf({ ...plannedTest('Sorts by date', []), steps: [{ perform: 'Sort', expect: [visible('the list')] }] }), 'done-1'))

    await runPlannerPhase(context(['cand-2']), mcpClient)

    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({ name: 'Sorts by date', candidateTestId: 'cand-2' })
    expect(saved[0].keepsAllChecks).toBeUndefined()
  })
})
