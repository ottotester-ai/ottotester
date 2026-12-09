/**
 * The planner phase with the shared step checks (`checkTestSteps`), through
 * the real planner phase, its `done` handler and the agent loop. The save
 * step's data calls are stood in for:
 *
 *   - a test that checks nothing, or only that the page is there, or runs
 *     as a role nothing signs in as, goes back to the planner;
 *   - those refusals and the kept-test ones share two per run, and once
 *     they are spent the tests that still fail are left out of the save;
 *   - the same checks run on a plan sent as plain text;
 *   - the logs hold fixed reasons and counts, never a check's words.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { planner, plannerContext } from './_plannerPhase.js'
import { stepResponse } from '@server/infrastructure/llm/__tests__/_mockModel.js'

const picks = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>>, writeProblems: [] as Array<[string, Record<string, unknown>]> }))
vi.mock('@server/domain/candidateTests/candidateTestRepository.js', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@server/domain/candidateTests/candidateTestRepository.js')),
  findManyByIds: async (ids: string[]) => picks.rows.filter(r => ids.includes(String(r._id))),
  recordWriteProblem: async (id: string, problem: Record<string, unknown>) => { picks.writeProblems.push([id, problem]) },
}))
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

const repo = testCaseRepo as unknown as Record<string, unknown>
let saved: Array<Record<string, unknown>>
let runDir: string

beforeEach(() => {
  calls.generateText.mockReset()
  picks.rows = []
  picks.writeProblems = []
  planner.credentialRoles = ['Admin']
  planner.fixturePlans = []
  planner.budget = { steps: 6, perTest: 6, tests: 6, prerequisiteRoom: 0, source: 'server' as const }
  vi.stubEnv('TESTCASE_SEMANTIC_DEDUP_ENABLED', 'false')
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'planner-step-checks-'))
  saved = []
  Object.assign(repo, {
    upsertByName: vi.fn(async (row: Record<string, unknown>) => {
      const persisted = { _id: `tc-${saved.length + 1}`, status: 'planned', ...row }
      saved.push(persisted)
      return persisted
    }),
    findProviderByStateId: vi.fn(async () => null),
    findFixturePlanByRole: vi.fn(async () => null),
    upsertFixturePlanByRole: vi.fn(async (row: Record<string, unknown>) => {
      const persisted = { _id: `fx-${saved.length + 1}`, status: 'planned', ...row, type: 'fixture' }
      saved.push(persisted)
      return persisted
    }),
    setSignInWalkByRole: vi.fn(async () => true),
    addStateIdIfAbsent: vi.fn(async () => true),
    markBlocked: vi.fn(async () => undefined),
    findProvidersForVariant: vi.fn(async () => []),
    findByPlan: vi.fn(async () => []),
  })
})

afterEach(() => {
  vi.unstubAllEnvs()
  planner.fixturePlans = []
  planner.credentialRoles = []
  for (const k of ['upsertByName', 'findProviderByStateId', 'findFixturePlanByRole', 'upsertFixturePlanByRole', 'setSignInWalkByRole', 'addStateIdIfAbsent', 'markBlocked']) delete repo[k]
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
/** What the model was told in answer to a `done` call. */
function toolReply(toolCallId: string): string | undefined {
  const { messages } = calls.generateText.mock.calls.at(-1)![0] as {
    messages: Array<{ role: string; content: Array<{ toolCallId?: string; output?: { value: string } }> }>
  }
  return messages.filter(m => m.role === 'tool').flatMap(m => m.content).find(p => p.toolCallId === toolCallId)?.output?.value
}

const visible = (target: string) => ({ kind: 'visible', target, value: true })
const test = (name: string, expect: unknown[][], extra: Record<string, unknown> = {}) => ({
  name, file: `tests/${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.spec.ts`, description: `Catches ${name} breaking.`,
  steps: expect.map((e, i) => ({ perform: `step ${i + 1}`, expect: e })),
  ...extra,
})
const good = (name: string, extra: Record<string, unknown> = {}) => test(name, [[visible(`the ${name} result`)]], extra)
const weak = (name: string) => test(name, [[visible('the page body')]])
const planOf = (...tests: unknown[]) => ({ overview: 'o', suites: [{ name: 'Search', tests }] })

const logs: string[] = []
function context(opts: { picked?: string[]; trace?: boolean; aiInstructions?: string; replaceWeakChecks?: boolean } = {}) {
  logs.length = 0
  const ctx = plannerContext({ runDir, maxTestCases: 10, aiInstructions: opts.aiInstructions ?? '' }) as unknown as { request: Record<string, unknown>; log: unknown }
  if (opts.replaceWeakChecks !== undefined) ctx.request.replaceWeakChecks = opts.replaceWeakChecks
  ctx.log = (_level: string, msg: string) => { logs.push(msg) }
  if (opts.picked) ctx.request.pickedCandidateIds = opts.picked
  if (opts.trace) ctx.request.logLevel = 'trace'
  return ctx as never
}
const savedNames = () => saved.filter(s => s.type !== 'fixture').map(s => s.name)

describe('the planner phase with the shared step checks', () => {
  it('sends back a test whose only check is that the page body is visible, naming it and what to change', async () => {
    calls.generateText
      .mockResolvedValueOnce(done(planOf(weak('Opens search')), 'done-1'))
      .mockResolvedValueOnce(done(planOf(good('Opens search')), 'done-2'))
    await runPlannerPhase(context(), mcpClient)
    expect(toolReply('done-1')).toContain('"Opens search": step 1 checks "the page body is visible", which passes on any page that loads.')
    expect(savedNames()).toEqual(['Opens search'])
  })

  // Each plan wording that only says the page loaded, or names the app's
  // shell, sent back through the real `done`. The audit's parity for the
  // same wordings is in the finish-step checks' own tests.
  const LOAD_WORDINGS: Array<[string, unknown]> = [
    ['page loads successfully', { kind: 'freeform', text: 'page loads successfully' }],
    ['The PIM page loads', { kind: 'freeform', text: 'The PIM page loads' }],
    ['The page has loaded', { kind: 'freeform', text: 'The page has loaded' }],
    ['no error appears', { kind: 'freeform', text: 'no error appears' }],
    ['no errors appear', { kind: 'freeform', text: 'no errors appear' }],
    ['typed visible "main content"', visible('main content')],
    ['typed visible "#app"', visible('#app')],
    ['main content is visible', { kind: 'freeform', text: 'main content is visible' }],
    ['the #app element is visible', { kind: 'freeform', text: 'the #app element is visible' }],
    ['the `#app` element is visible', { kind: 'freeform', text: 'the `#app` element is visible' }],
  ]
  it.each(LOAD_WORDINGS)('sends back "%s" as a check that proves nothing', async (_, check) => {
    const plan = planOf(test('Opens PIM', [[check]]))
    calls.generateText
      .mockResolvedValueOnce(done(plan, 'done-1'))
      .mockResolvedValueOnce(done(planOf(good('Opens PIM')), 'done-2'))
    await runPlannerPhase(context(), mcpClient)
    expect(toolReply('done-1')).toContain('"Opens PIM": step 1 checks')
    expect(toolReply('done-1')).toContain('which passes on any page that loads.')
    expect(savedNames()).toEqual(['Opens PIM'])
  })

  it('sends back a test with no checks, one whose last step checks nothing, and one whose only check is "The steps finish without an error"', async () => {
    const plan = planOf(
      test('Checks nothing', [[]]),
      test('Ends unchecked', [[visible('the form')], []]),
      test('Only finishes', [[{ kind: 'freeform', text: 'The steps finish without an error' }]]),
    )
    calls.generateText
      .mockResolvedValueOnce(done(plan, 'done-1'))
      .mockResolvedValueOnce(done(planOf(good('Checks nothing'), good('Ends unchecked'), good('Only finishes')), 'done-2'))
    await runPlannerPhase(context(), mcpClient)
    const reply = toolReply('done-1')!
    expect(reply).toContain('"Checks nothing": it checks nothing.')
    expect(reply).toContain('"Ends unchecked": its last step checks nothing.')
    expect(reply).toContain('"Only finishes": it checks nothing.')
    expect(savedNames()).toEqual(['Checks nothing', 'Ends unchecked', 'Only finishes'])
  })

  describe('a role nothing signs in as', () => {
    it('is sent back', async () => {
      calls.generateText
        .mockResolvedValueOnce(done(planOf(good('Opens the settings page', { role: 'Admin' })), 'done-1'))
        .mockResolvedValueOnce(done(planOf(good('Opens the settings page')), 'done-2'))
      await runPlannerPhase(context(), mcpClient)
      expect(toolReply('done-1')).toContain('it runs as "Admin", and no sign-in step in this plan or saved signs in as that role.')
    })

    it.each([
      ['a saved sign-in step under other capitals', () => { planner.fixturePlans = [{ type: 'fixture', role: 'admin' }] }, [good('Opens the settings page', { role: 'Admin' })]],
      ['a signed-out word', () => undefined, [good('Opens the settings page', { role: 'guest' })]],
      ['a sign-in step the save infers without `type`', () => undefined, [test('Log in as Admin', [[]], { role: 'Admin' }), good('Opens the settings page', { role: 'Admin' })]],
    ])('is taken when covered by %s', async (_, setUp, tests) => {
      setUp()
      calls.generateText.mockResolvedValueOnce(done(planOf(...tests), 'done-1'))
      await runPlannerPhase(context(), mcpClient)
      expect(calls.generateText).toHaveBeenCalledTimes(1)
    })

    it('is not covered by a saved setup step for a state', async () => {
      planner.fixturePlans = [{ type: 'fixture', role: 'Admin', stateId: 'draft:made' }]
      calls.generateText
        .mockResolvedValueOnce(done(planOf(good('Opens the settings page', { role: 'Admin' })), 'done-1'))
        .mockResolvedValueOnce(done(planOf(good('Opens the settings page')), 'done-2'))
      await runPlannerPhase(context(), mcpClient)
      expect(toolReply('done-1')).toContain('it runs as "Admin"')
    })
  })

  it('sends back a test naming a Test Data Set that was not picked, through the same budget', async () => {
    calls.generateText
      .mockResolvedValueOnce(done(planOf(good('Fills the form', { testDataSetId: 'set-x' })), 'done-1'))
      .mockResolvedValueOnce(done(planOf(good('Fills the form')), 'done-2'))
    await runPlannerPhase(context(), mcpClient)
    expect(toolReply('done-1')).toContain("These tests name a testDataSetId that isn't one of the picked Test Data Sets")
    expect(logs).toContain("plan · retried · sent the plan back, try 1 of 2 · names a Test Data Set that wasn't picked")
  })

  it('takes a mixed plan after two refusals of different kinds, and leaves out by place only the tests that still fail', async () => {
    // A kept test whose team checks include a whole-page one.
    picks.rows = [{
      _id: 'cand-1', workspaceId: 'ws-1', applicationId: 'app-1', active: true,
      name: 'Kept search', description: 'd',
      steps: [{ perform: 'Search', expect: [{ kind: 'freeform', description: 'The page body is visible' }, { kind: 'freeform', description: 'The results list shows 3 rows' }] }],
      sourceTest: { file: 'e2e/s.spec.ts', title: 'kept', checks: [
        { words: 'The page body is visible', code: "await expect(page.locator('body')).toBeVisible()", runs: 'always' },
        { words: 'The results list shows 3 rows', code: 'await expect(rows).toHaveCount(3)', runs: 'always' },
      ] },
    }]
    const kept = (checks: number[]) => ({ name: 'Kept search', file: 'tests/kept-search.spec.ts', description: 'd', steps: [{ perform: 'Search', expect: [], checks }] })
    const urlData = test('Opens a record', [[{ kind: 'url_matches', pattern: 'record=abc123' }]], {
      plannedDataFields: [{ key: 'recordId', kind: 'fill', value: 'abc123', source: 'planned' }],
    })
    const twinGood = good('Twin')
    const twinBad = test('Twin', [[]])
    calls.generateText
      // 1st: a URL check holding a data value.
      .mockResolvedValueOnce(done(planOf(good('Valid'), urlData, kept([1, 2]), twinGood, twinBad), 'done-1'))
      // 2nd: the kept test drops a result.
      .mockResolvedValueOnce(done(planOf(good('Valid'), good('Opens a record'), kept([1]), twinGood, twinBad, weak('Weak')), 'done-2'))
      // 3rd: the budget is spent, so the plan is taken.
      .mockResolvedValueOnce(done(planOf(good('Valid'), weak('Weak'), kept([1, 2]), twinGood, twinBad), 'done-3'))
    await runPlannerPhase(context({ picked: ['cand-1'] }), mcpClient)

    expect(calls.generateText).toHaveBeenCalledTimes(3)
    expect(toolReply('done-1')).toContain('Fix the URL checks below')
    expect(toolReply('done-2')).toContain("A test made from the team's own test")
    expect(savedNames()).toEqual(['Valid', 'Kept search', 'Twin'])
    // The kept test's inherited whole-page check is saved as it is.
    const keptRow = saved.find(s => s.name === 'Kept search') as { mcpSteps: Array<{ expect: Array<{ text?: string }> }> }
    expect(JSON.stringify(keptRow.mcpSteps)).toContain('The page body is visible')
    expect(logs.some(l => l.startsWith('plan · not-written · left 2 tests out of the plan that still failed a check after 2 tries · '))).toBe(true)
  })

  it('gives no exemption to a `keepsAllChecks` the model sends', async () => {
    calls.generateText
      .mockResolvedValueOnce(done(planOf({ ...weak('Opens search'), keepsAllChecks: true }), 'done-1'))
      .mockResolvedValueOnce(done(planOf(good('Opens search')), 'done-2'))
    await runPlannerPhase(context(), mcpClient)
    expect(toolReply('done-1')).toContain('which passes on any page that loads')
  })

  it('runs the same checks on a plan sent as plain text, and leaves out the failing tests', async () => {
    const plan = planOf(good('Valid'), weak('Weak'))
    // On its last step the loop takes plain text as the finished answer.
    planner.budget = { ...planner.budget!, steps: 1 }
    calls.generateText.mockResolvedValueOnce({
      toolCalls: [], text: JSON.stringify(plan), finishReason: 'stop', usage,
      ...stepResponse([{ role: 'assistant', content: [{ type: 'text', text: JSON.stringify(plan) }] }]),
    })
    await runPlannerPhase(context(), mcpClient)
    expect(savedNames()).toEqual(['Valid'])
  })

  it('leaves out a test whose sign-in step was left out, checking what is left again', async () => {
    // The sign-in step itself fails a check, so the test that runs as its
    // role would be left with no sign-in.
    const plan = planOf(
      test('Sign in as Admin', [[visible('the page body')]], { type: 'fixture', role: 'Admin' }),
      good('Opens the settings page', { role: 'Admin' }),
      good('Opens the help page'),
    )
    planner.budget = { ...planner.budget!, steps: 1 }
    calls.generateText.mockResolvedValueOnce({
      toolCalls: [], text: JSON.stringify(plan), finishReason: 'stop', usage,
      ...stepResponse([{ role: 'assistant', content: [{ type: 'text', text: JSON.stringify(plan) }] }]),
    })
    await runPlannerPhase(context(), mcpClient)
    expect(saved.map(s => s.name)).toEqual(['Opens the help page'])
  })

  it('gives the audit the sign-in steps the save read, a helper installed while the planner explored included', async () => {
    // Nothing is saved when planning starts; a curated helper for Admin is
    // installed before the planner calls done.
    calls.generateText.mockImplementationOnce(async () => {
      planner.fixturePlans = [{ type: 'fixture', role: 'Admin', name: 'Sign in as Admin' }]
      return done(planOf(good('Opens the settings page', { role: 'Admin' })), 'done-1')
    })
    const result = await runPlannerPhase(context(), mcpClient) as { auditInputs?: { existingFixtureRoles: string[]; plan: never; availableRoles?: string[] } }
    expect(calls.generateText).toHaveBeenCalledTimes(1)
    expect(result.auditInputs?.existingFixtureRoles).toEqual(['Admin'])
    const { scanPlannerPlan } = await import('../auditor/stages/planner.preScan.js')
    const audit = scanPlannerPlan({ plan: result.auditInputs!.plan, context: { existingFixtureRoles: result.auditInputs!.existingFixtureRoles, availableRoles: ['Admin'] } })
    expect(audit.missingFixtureForRole.matched).toBe(false)
  })

  it('saves a test whose left-out prerequisite it requires as blocked', async () => {
    const plan = () => planOf({ ...weak('Makes a draft'), stateId: 'draft:made' }, good('Prints the draft', { stateRequires: ['draft:made'] }))
    calls.generateText
      .mockResolvedValueOnce(done(plan(), 'done-1'))
      .mockResolvedValueOnce(done(plan(), 'done-2'))
      .mockResolvedValueOnce(done(plan(), 'done-3'))
    await runPlannerPhase(context(), mcpClient)
    expect(savedNames()).toEqual(['Prints the draft'])
    expect(repo.markBlocked).toHaveBeenCalledWith('tc-1', expect.stringContaining('This test requires "draft:made", but no test provides it.'), 'generation')
  })

  it('keeps a check\'s words out of the run log, the debug file and trace output, while the model reads them', async () => {
    const phrase = 'zanzibar-quokka-ledger'
    const withPhrase = test('Opens a record', [[{ kind: 'url_matches', pattern: `record=${phrase}` }]], {
      plannedDataFields: [{ key: 'recordId', kind: 'fill', value: phrase, source: 'planned' }],
    })
    // The second answer repeats the refused check in the model's own text.
    const echoing = { ...done(planOf(withPhrase), 'done-2'), text: `I will keep "record=${phrase}" as it is.` }
    calls.generateText
      .mockResolvedValueOnce(done(planOf(withPhrase), 'done-1'))
      .mockResolvedValueOnce(echoing)
      .mockResolvedValueOnce(done(planOf(withPhrase), 'done-3'))
    await runPlannerPhase(context({ trace: true }), mcpClient)
    expect(toolReply('done-2')).toContain(phrase)
    expect(logs.join('\n')).not.toContain(phrase)
    for (const file of fs.readdirSync(runDir).filter(f => f.endsWith('.log'))) {
      expect(fs.readFileSync(path.join(runDir, file), 'utf8'), file).not.toContain(phrase)
    }
    expect(savedNames()).toEqual([])
  })
})

describe('the planner phase with a weak check typed in the request', () => {
  const PROMPT = 'Write a test that opens search.\nExpect: the page body is visible'
  /** What the model was given as its user prompt. */
  const userPrompt = () => JSON.stringify(calls.generateText.mock.calls.at(-1)![0])

  // The real user prompt, so the test reads what the model is told.
  beforeEach(() => { planner.realUserPrompt = true })
  afterEach(() => { planner.realUserPrompt = false })

  it('keeps it as written with "Automatically replace weak checks" off, marked as the person\'s', async () => {
    calls.generateText.mockResolvedValueOnce(done(planOf(weak('Opens search')), 'done-1'))
    await runPlannerPhase(context({ aiInstructions: PROMPT, replaceWeakChecks: false }), mcpClient)
    expect(userPrompt()).toContain('Checks to keep as written')
    expect(savedNames()).toEqual(['Opens search'])
    const row = saved.find(s => s.name === 'Opens search') as { mcpSteps: Array<{ expect: Array<{ requested?: boolean }> }> }
    expect(row.mcpSteps[0]!.expect[0]!.requested).toBe(true)
  })

  it('still sends back a weak check the planner adds itself', async () => {
    calls.generateText
      .mockResolvedValueOnce(done(planOf(test('Opens search', [[visible('the page body')], [{ kind: 'freeform', text: 'The page loads' }]])), 'done-1'))
      .mockResolvedValueOnce(done(planOf(test('Opens search', [[visible('the page body')], [visible('the results')]])), 'done-2'))
    await runPlannerPhase(context({ aiInstructions: PROMPT, replaceWeakChecks: false }), mcpClient)
    expect(toolReply('done-1')).toContain('step 2 checks "The page loads"')
    expect(toolReply('done-1')).not.toContain('step 1 checks')
  })

  it('sends it back, marking nothing, with the setting on', async () => {
    calls.generateText
      .mockResolvedValueOnce(done(planOf(weak('Opens search')), 'done-1'))
      .mockResolvedValueOnce(done(planOf(good('Opens search')), 'done-2'))
    await runPlannerPhase(context({ aiInstructions: PROMPT, replaceWeakChecks: true }), mcpClient)
    expect(userPrompt()).not.toContain('Checks to keep as written')
    expect(toolReply('done-1')).toContain('"Opens search": step 1 checks "the page body is visible"')
    const row = saved.find(s => s.name === 'Opens search') as { mcpSteps: Array<{ expect: Array<{ requested?: boolean }> }> }
    expect(row.mcpSteps.flatMap(st => st.expect.map(a => a.requested))).toEqual([undefined])
  })
})

describe('the planner phase with a step that expects the opposite of its proposed test', () => {
  const freeform = (text: string) => ({ kind: 'freeform', text })
  const pick = (outcome: string, extra: Record<string, unknown> = {}) => ({
    _id: 'cand-9', workspaceId: 'ws-1', applicationId: 'app-1', active: true,
    name: 'Searches employees', description: 'Searching by name lists the employees.',
    steps: [{ perform: 'Search for Jo', expect: [{ kind: 'freeform', description: outcome }] }],
    ...extra,
  })
  const searchTest = (check: string) => test('Searches employees', [[freeform(check)]])

  it.each([
    ['results show, against an empty-results message', 'The matching employee results show', 'No Records Found is shown'],
    ['an empty-results message, against results shown', 'No Records Found appears', 'The employee rows are listed'],
    ['"the list" shows, against an empty-results message', 'The employee list shows', 'No Records Found is shown'],
    ['"employees" are listed, against an empty-results message', 'Employees are listed', 'No Records Found is shown'],
  ])('sends back %s', async (_, outcome, check) => {
    picks.rows = [pick(outcome)]
    calls.generateText
      .mockResolvedValueOnce(done(planOf(searchTest(check)), 'done-1'))
      .mockResolvedValueOnce(done(planOf(good('Searches employees')), 'done-2'))
    await runPlannerPhase(context({ picked: ['cand-9'] }), mcpClient)
    expect(toolReply('done-1')).toContain(`step 1 expects "${check}", but its proposed test says "${outcome}"`)
    expect(logs).toContain('plan · retried · sent the plan back, try 1 of 2 · a check expects the opposite of its proposed test')
  })

  it.each([
    ['says both', 'The results show, or No Records Found when none match', 'No Records Found is shown'],
    ['says neither', 'The page title reads Employees', 'No Records Found is shown'],
    ['is a negated mention', 'The matching employee results show', 'No Records Found is not visible'],
    ['names another plural', 'Errors are shown', 'No Records Found is shown'],
  ])('takes a step whose source %s', async (_, outcome, check) => {
    picks.rows = [pick(outcome)]
    calls.generateText.mockResolvedValueOnce(done(planOf(searchTest(check)), 'done-1'))
    await runPlannerPhase(context({ picked: ['cand-9'] }), mcpClient)
    expect(calls.generateText).toHaveBeenCalledTimes(1)
  })

  it('judges a proposed test without steps by its description, and a plan test with no pick not at all', async () => {
    picks.rows = [pick('', { steps: undefined, description: 'The matching employee results show.' })]
    calls.generateText
      .mockResolvedValueOnce(done(planOf(searchTest('No Records Found is shown'), test('Other', [[freeform('No Records Found is shown')]])), 'done-1'))
      .mockResolvedValueOnce(done(planOf(good('Searches employees'), test('Other', [[freeform('No Records Found is shown')]])), 'done-2'))
    await runPlannerPhase(context({ picked: ['cand-9'] }), mcpClient)
    expect(toolReply('done-1')).toContain('"Searches employees": step 1 expects')
    expect(toolReply('done-1')).not.toContain('"Other"')
  })

  it("finds the same step in the audit's pre-scan, given the same picks", async () => {
    const { scanPlannerPlan } = await import('../auditor/stages/planner.preScan.js')
    const p = pick('The matching employee results show')
    const plan = planOf(searchTest('No Records Found is shown')) as never
    const scan = scanPlannerPlan({ plan, context: { pickedCandidates: [p as never] } })
    expect(scan.oppositeOutcome).toEqual({ matched: true, locations: [{ testName: 'Searches employees', suite: 'Search', stepIndex: 0 }] })
  })
})

describe('a kept test whose team check expects the opposite of its proposed test', () => {
  it('is saved with its checks as they are, and counted, not sent back', async () => {
    // The plan step checks results 1 and 2. Its source is the proposed step
    // of its first own check, which says results show, and result 2 is the
    // empty-results message: opposite, but the team's own.
    picks.rows = [{
      _id: 'cand-k', workspaceId: 'ws-1', applicationId: 'app-1', active: true,
      name: 'Kept search', description: 'd',
      steps: [
        { perform: 'Search for Jo', expect: [{ kind: 'freeform', description: 'The matching results show' }] },
        { perform: 'Search for Zz', expect: [{ kind: 'freeform', description: 'No Records Found appears' }] },
      ],
      sourceTest: { file: 'e2e/s.spec.ts', title: 'kept', checks: [
        { words: 'The matching results show', code: 'await expect(rows).toHaveCount(3)', runs: 'always' },
        { words: 'No Records Found appears', code: "await expect(page.getByText('No Records Found')).toBeVisible()", runs: 'always' },
      ] },
    }]
    const kept = { name: 'Kept search', file: 'tests/kept-search.spec.ts', description: 'd', steps: [{ perform: 'Search', expect: [], checks: [1, 2] }] }
    calls.generateText.mockResolvedValueOnce(done(planOf(kept), 'done-1'))
    await runPlannerPhase(context({ picked: ['cand-k'] }), mcpClient)
    expect(calls.generateText).toHaveBeenCalledTimes(1)
    const row = saved.find(s => s.name === 'Kept search') as { mcpSteps: unknown }
    expect(JSON.stringify(row.mcpSteps)).toContain('No Records Found appears')
    expect(logs).toContain("Kept 1 check(s) of tests made from a team's own as the team wrote them, though they expect the opposite of their proposed test")
  })
})
