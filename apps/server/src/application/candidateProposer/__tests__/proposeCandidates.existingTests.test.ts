/**
 * A document of existing tests: one proposed test per part, every check
 * kept. Its own prompt and reply; the kind filter, the refiner and the
 * one-step floor never run; a part without exactly one candidate is asked
 * for again once, then listed with a plain reason so every test is
 * accounted for. The model call is replaced.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const hoisted = vi.hoisted(() => ({
  callLlm: vi.fn(),
  buildProposerUserPrompt: vi.fn((_input: Record<string, unknown>) => 'user'),
  refineCandidates: vi.fn(),
}))

vi.mock('@server/infrastructure/llm/index.js', () => ({ callLlm: hoisted.callLlm }))
vi.mock('@server/application/agents/resolveAgentConfig.js', () => ({
  resolveAgentConfig: vi.fn(() => ({ model: 'test-model', temperature: 0 })),
}))
vi.mock('@server/application/candidateProposer/proposerPrompt.js', () => ({
  buildProposerSystemPrompt: vi.fn(async () => ({ body: 'sys', version: 1, versionId: 'v1', additionalSources: [] })),
  buildExistingTestsSystemPrompt: vi.fn(async () => ({ body: 'existing-tests sys', version: 1, versionId: 'e1', additionalSources: [] })),
  buildProposerUserPrompt: hoisted.buildProposerUserPrompt,
  buildProposerPartsPrompt: vi.fn(async () => ({ body: 'parts', version: 1, versionId: 'v1', additionalSources: [] })),
  PROPOSER_VERSION: 'propose-candidates@2',
}))
vi.mock('@server/application/candidateProposer/refineCandidates.js', () => ({ refineCandidates: hoisted.refineCandidates }))

const { proposeCandidates, partsNotProposedOnce, existingTestCheckProblems, existingTestAnswerProblems, NOT_PROPOSED_REASON } = await import(
  '@server/application/candidateProposer/proposeCandidates.js'
)

const step = { perform: 'Open the page', expect: [{ kind: 'freeform' as const, description: 'the heading shows' }] }
const candidate = (name: string, partIndex: number, intent: 'happy-path' | 'negative' = 'happy-path') => ({
  name,
  description: 'd',
  intent,
  tags: [],
  // One step: the one-step floor would drop it from an ordinary document.
  steps: [step],
  partIndex,
})
const PARTS = ['login.spec.ts · "signs in"', 'login.spec.ts · "refuses a wrong password"', 'search.spec.ts · "finds a grant"']
const run = () => proposeCandidates({
  filename: 'suite.zip',
  extractedText: 'the round code',
  billing: { orgId: 'org-test' },
  existingTests: true,
  fixedParts: PARTS,
  partRound: { start: 0, end: 3 },
  // A narrowed document would drop the negative test; this kind keeps it.
  allowedIntents: ['happy-path'],
})

beforeEach(() => {
  vi.clearAllMocks()
})

describe('proposing from existing tests', () => {
  it('keeps one proposed test per part, the negative and one-step ones included, without the refiner, and returns the unreadable parts', async () => {
    hoisted.callLlm.mockResolvedValueOnce({ object: {
      candidates: [candidate('Signs in', 0), candidate('Refuses a wrong password', 1, 'negative')],
      unreadable: [{ partIndex: 2, reason: 'It builds its steps from a list when it runs, so they can\'t be read.' }],
      backgroundContext: '',
    } })

    const result = await run()

    expect(result.output.candidates.map(c => c.name)).toEqual(['Signs in', 'Refuses a wrong password'])
    expect(result.unreadableParts).toEqual([{ partIndex: 2, reason: 'It builds its steps from a list when it runs, so they can\'t be read.' }])
    expect(result.skippedByKindCount).toBeUndefined()
    expect(hoisted.refineCandidates).not.toHaveBeenCalled()
    expect(result.grading?.refinerUsed).toBe(false)
    expect(result.proposerVersion).toBe('propose-candidates@2+prompt:e1')
    const call = hoisted.callLlm.mock.calls[0]![0]
    expect(call).toMatchObject({ systemPrompt: 'existing-tests sys', agent: 'agent:candidate-proposer:existing-tests' })
    // The kinds a document allows aren't sent for this kind.
    expect(hoisted.buildProposerUserPrompt.mock.calls[0]![0]).not.toHaveProperty('allowedIntents')
  })

  it('folds a step that only acts into the next one that checks something, and adds no check of its own', async () => {
    const acts = (perform: string) => ({ perform, expect: [] })
    hoisted.callLlm.mockResolvedValueOnce({ object: {
      candidates: [
        { ...candidate('Returns to the top', 0), steps: [acts('Open the search page'), acts('Scroll to the bottom'), { perform: 'Select Return to top', expect: [{ kind: 'freeform', description: 'The page is at the top' }] }] },
        { ...candidate('Prints the form', 1), steps: [acts('Open the form'), acts('Select Print')] },
      ],
      unreadable: [{ partIndex: 2, reason: 'It builds its steps from a list when it runs, so they can\'t be read.' }],
      backgroundContext: '',
    } })

    const result = await run()

    expect(result.output.candidates.map(c => c.steps)).toEqual([
      [{ perform: 'Open the search page, then scroll to the bottom, then select Return to top', expect: [{ kind: 'freeform', description: 'The page is at the top' }] }],
      [{ perform: 'Open the form, then select Print', expect: [{ kind: 'freeform', description: 'The steps finish without an error' }] }],
    ])
  })

  it('hands the grade the tests as they are saved for both versions, a stripped page selector included', async () => {
    const selector = { perform: 'Click the Login button (`#login`)', expect: step.expect }
    hoisted.callLlm.mockResolvedValueOnce({ object: {
      candidates: [{ ...candidate('Signs in', 0), steps: [selector] }, candidate('Refuses a wrong password', 1, 'negative'), candidate('Finds a grant', 2)],
      backgroundContext: '',
    } })

    const result = await run()

    expect(result.output.candidates[0]!.steps![0]!.perform).toBe('Click the Login button')
    expect(result.grading!.kept).toEqual(result.output.candidates)
    expect(result.grading!.refinedSourceOrdinals).toEqual([0, 1, 2])
  })

  it('asks once more, naming the parts, when a part has two candidates or none', async () => {
    hoisted.callLlm
      .mockResolvedValueOnce({ object: { candidates: [candidate('A', 0), candidate('A again', 0), candidate('B', 1)], unreadable: [], backgroundContext: '' } })
      .mockResolvedValueOnce({ object: { candidates: [candidate('A', 0), candidate('B', 1), candidate('C', 2)], unreadable: [], backgroundContext: '' } })

    const result = await run()

    expect(hoisted.callLlm).toHaveBeenCalledTimes(2)
    expect(hoisted.buildProposerUserPrompt.mock.calls[1]![0]).toMatchObject({
      retryNote: expect.stringContaining('Parts 0, 2 did not get exactly one candidate'),
    })
    expect(result.output.candidates.map(c => c.name)).toEqual(['A', 'B', 'C'])
    expect(result.unreadableParts).toEqual([])
  })

  it('lists a part still without exactly one candidate after the retry, with a plain reason, and saves none of its candidates', async () => {
    const twice = { object: { candidates: [candidate('A', 0), candidate('A again', 0), candidate('B', 1)], unreadable: [], backgroundContext: '' } }
    hoisted.callLlm.mockResolvedValueOnce(twice).mockResolvedValueOnce(twice)

    const result = await run()

    expect(result.output.candidates.map(c => c.name)).toEqual(['B'])
    expect(result.unreadableParts).toEqual([
      { partIndex: 0, reason: NOT_PROPOSED_REASON },
      { partIndex: 2, reason: NOT_PROPOSED_REASON },
    ])
  })

  it('finds the parts without exactly one candidate or a reason', () => {
    const round = { start: 0, end: 3 }
    expect(partsNotProposedOnce([{ partIndex: 0 }, { partIndex: 1 }], [{ partIndex: 2, reason: 'r' }], round)).toEqual([])
    expect(partsNotProposedOnce([{ partIndex: 0 }, { partIndex: 0 }], [], round)).toEqual([0, 1, 2])
    // A part listed as unreadable that also got a candidate is wrong too.
    expect(partsNotProposedOnce([{ partIndex: 0 }, { partIndex: 1 }, { partIndex: 2 }], [{ partIndex: 2, reason: 'r' }], round)).toEqual([2])
  })
})

describe('the checks of existing tests', () => {
  const code = (matcher: string, rest: Record<string, unknown> = {}, optional = false, runs?: string) => ({
    start: 0, end: 1, code: `expect(x).${matcher}()`, optional, assertion: { matcher, not: false, plain: true, onPage: false, ...rest }, ...(runs ? { runs } : {}),
  })
  const WAIT = { start: 0, end: 1, code: 'page.waitForURL(u)', optional: true }
  /** Part 0's own checks are 1 and 2; 3 runs sometimes, 8 is a helper's and 9 a wait. */
  const own = new Map([[1, code('toBeChecked', {}, false, 'always')], [2, code('toBeInViewport', {}, false, 'sometimes')], [3, code('toBeVisible', {}, true)]])
  const PART = { own, known: new Map([...own, [8, code('toHaveValue', { value: { other: true } })], [9, WAIT]]) }
  const OTHER = { own: new Map(), known: new Map() }
  const result = (description: string, check?: number, more: Record<string, unknown> = {}) => ({ kind: 'freeform' as const, description, ...(check !== undefined ? { check } : {}), ...more })
  const answer = (expects: unknown[], more: Record<string, unknown> = {}) => ({ object: {
    candidates: [
      { ...candidate('Defaults', 0), steps: [{ perform: 'Open the page', expect: expects }], ...more },
      { ...candidate('B', 1), steps: [{ perform: 'Go', expect: [] }] },
      { ...candidate('C', 2), steps: [{ perform: 'Go', expect: [] }] },
    ],
    unreadable: [],
    backgroundContext: '',
  } })
  const log = vi.fn()
  const read = (configRead = true) => proposeCandidates({
    log,
    filename: 'suite.zip', extractedText: 'the round code', billing: { orgId: 'org-test' }, existingTests: true,
    roundChecks: new Map([[0, PART], [1, OTHER], [2, OTHER]]) as never, configRead,
    fixedParts: PARTS, partRound: { start: 0, end: 3 },
  })
  const RIGHT = [result('the box is checked by default', 1, { target: 'the Forecasted filter' }), result('The heading is in view', 2)]

  // Counted on the settled words, the team's own check, not the model's
  // description: here the description passes and the settled check can't.
  it("counts a team test whose settled check can't fail, keeps it as it is, and asks nothing again", async () => {
    hoisted.callLlm.mockResolvedValueOnce(answer([...RIGHT, result('The search results show', 3, { target: 'the page body' })], { signsIn: 'yes' }))
    const r = await read()
    expect(hoisted.callLlm).toHaveBeenCalledTimes(1)
    expect(r.stepCheckDroppedCount).toBeUndefined()
    expect(r.output.candidates.map(c => c.name)).toEqual(['Defaults', 'B', 'C'])
    expect(r.output.candidates[0]!.steps![0]!.expect.map(e => e.description)).not.toContain('The search results show')
    expect(String(log.mock.calls.at(-1)?.[1])).toContain("that couldn't fail 3")
  })

  it('keeps the code of each result, and says it in the typed check\'s words where one says the same', async () => {
    hoisted.callLlm.mockResolvedValueOnce(answer([...RIGHT, result('It holds grants', 8, { target: 'the search box', value: 'grants' }), result('The address is /search', 9)], { signsIn: 'no' }))

    const r = await read()

    expect(hoisted.callLlm).toHaveBeenCalledTimes(1)
    expect(r.output.candidates[0]!.steps).toEqual([{ perform: 'Open the page', expect: [
      { kind: 'freeform', description: 'The Forecasted filter is checked' },
      { kind: 'freeform', description: 'The heading is in view' },
      { kind: 'freeform', description: 'The search box has value "grants"' },
      { kind: 'freeform', description: 'The address is /search' },
    ] }])
    expect(r.readExistingTests![0]).toEqual({ checksIncomplete: false, signsIn: false, checks: [
      { words: 'The Forecasted filter is checked', code: 'expect(x).toBeChecked()', check: { kind: 'checked', target: 'the Forecasted filter', value: true }, runs: 'always' },
      { words: 'The heading is in view', code: 'expect(x).toBeInViewport()', runs: 'sometimes' },
      { words: 'The search box has value "grants"', code: 'expect(x).toHaveValue()', check: { kind: 'value_equals', target: 'the search box', value: 'grants' } },
      { words: 'The address is /search', code: 'page.waitForURL(u)' },
    ] })
    // A test with nothing to check keeps the one check every action has, with no code.
    expect(r.output.candidates[1]!.steps).toEqual([{ perform: 'Go', expect: [{ kind: 'freeform', description: 'The steps finish without an error' }] }])
    expect(r.readExistingTests![1]).toEqual({ checks: [], checksIncomplete: false })
    // What only the reader needed isn't saved, or graded.
    expect(JSON.stringify(r.output.candidates)).not.toMatch(/"target"|"check"|signsIn/)
    expect(r.grading!.kept).toEqual(r.output.candidates)
    expect(hoisted.buildProposerUserPrompt.mock.calls[0]![0]).toMatchObject({ existingTests: true })
  })

  it("writes a pattern's backslash once, as the code has it, and twice where the code does", async () => {
    const known = new Map<number, unknown>([
      [1, { ...code('toBeChecked', {}, false, 'always'), code: 'expect(x).toBeChecked()' }],
      [2, { ...WAIT, code: 'page.waitForURL(/\\/search(\\?|$)/)' }],
      [3, { ...WAIT, code: "page.waitForURL(new RegExp('\\\\d'))" }],
      [4, code('toHaveValue', { value: { other: true } })],
    ])
    const saved = async (...expects: unknown[]) => {
      hoisted.callLlm.mockResolvedValueOnce(answer(expects))
      const r = await proposeCandidates({
        log, filename: 'suite.zip', extractedText: 'the round code', billing: { orgId: 'org-test' }, existingTests: true,
        roundChecks: new Map([[0, { own: new Map(), known }], [1, OTHER], [2, OTHER]]) as never, configRead: true,
        fixedParts: PARTS, partRound: { start: 0, end: 3 },
      })
      const words = r.readExistingTests![0]!.checks.map(c => c.words)
      expect(r.output.candidates[0]!.steps![0]!.expect.map(e => e.description)).toEqual(words)
      return words
    }
    expect(await saved(result('The address matches "/search(\\\\?|$)".', 2), result('It matches "\\\\d".', 3), result('It has \\\\\\\\ in it', 2)))
      .toEqual(['The address matches "/search(\\?|$)".', 'It matches "\\\\d".', 'It has \\ in it'])
    expect(await saved(result('checked', 1, { target: 'the \\\\d box' }), result('holds', 4, { target: 'the box', value: 'a\\\\b' })))
      .toEqual(['The \\d box is checked', 'The box has value "a\\b"'])
  })

  it('asks once more when a check is left out or a result is none of them, naming both', async () => {
    hoisted.callLlm
      .mockResolvedValueOnce(answer([result('checked', 1, { target: 'the box' }), result('Two chips show'), result('A far one', 77)]))
      .mockResolvedValueOnce(answer(RIGHT))

    const r = await read()

    expect(hoisted.buildProposerUserPrompt.mock.calls[1]![0]).toMatchObject({ retryNote:
      'Part 0: check 2 of its own code is in no `expect` entry. Give each one its entry, at the step it follows. '
      + '"Two chips show", "A far one" name no numbered place in the code it runs. Give each its number, or leave it out.' })
    expect(r.readExistingTests![0]!.checksIncomplete).toBe(false)
  })

  it('leaves out what is still no check after that, keeps the rest, and marks only that test', async () => {
    const wrong = answer([result('checked', 1, { target: 'the box' }), result('Two chips show'), result('A far one', 77)])
    hoisted.callLlm.mockResolvedValueOnce(wrong).mockResolvedValueOnce(wrong)

    const r = await read()

    expect(hoisted.callLlm).toHaveBeenCalledTimes(2)
    expect(r.output.candidates[0]!.steps).toEqual([{ perform: 'Open the page', expect: [{ kind: 'freeform', description: 'The box is checked' }] }])
    expect(r.readExistingTests!.map(t => t.checksIncomplete)).toEqual([true, false, false])
  })

  it('logs each round once, with counts and none of the customer\'s words', async () => {
    hoisted.callLlm.mockResolvedValueOnce(answer(RIGHT, { signsIn: 'yes' }))
    await read()
    expect(log.mock.calls).toEqual([['info',
      '[existing-tests] tests 1 to 3: asked once; kept 3, results with code 2, typed 1; '
      + 'still wrong: tests with wrong checks 0, checks left out 0, results that are no check 0; '
      + 'may be missing checks 0, signed in 1, signed out 0, split in two 0, that couldn\'t fail 2']])

    log.mockClear()
    const wrong = answer([result('checked', 1, { target: 'the box' }), result('Two chips show'), result('A far one', 77)])
    hoisted.callLlm.mockResolvedValueOnce(wrong).mockResolvedValueOnce(answer([result('checked', 1, { target: 'the box' })]))
    await read()
    expect(log.mock.calls).toEqual([['info',
      '[existing-tests] tests 1 to 3: asked again (no part 0, not one test 0, tests with wrong checks 1, checks left out 1, results that are no check 2, '
      + "two that aren't both ways 0, in the wrong state 0); "
      + 'kept 3, results with code 1, typed 1; still wrong: tests with wrong checks 1, checks left out 1, results that are no check 0; '
      + 'may be missing checks 1, signed in 0, signed out 0, split in two 0, that couldn\'t fail 2']])
  })

  it('a step left with no check joins the next, as any action does', async () => {
    const wrong = { object: { ...answer([]).object, candidates: [
      { ...candidate('Defaults', 0), steps: [{ perform: 'Open the page', expect: [result('made up')] }, { perform: 'Look', expect: RIGHT }] },
      ...answer([]).object.candidates.slice(1),
    ] } }
    hoisted.callLlm.mockResolvedValueOnce(wrong).mockResolvedValueOnce(wrong)
    expect((await read()).output.candidates[0]!.steps!.map(s => [s.perform, s.expect.length])).toEqual([['Open the page, then look', 2]])
  })

  it.each([
    ['yes', true, true], ['yes', false, true], ['no', true, false], ['no', false, undefined], ['unknown', true, undefined], [undefined, true, undefined],
  ])('signed in: %s, with the config read %s, is %s', async (signsIn, configRead, kept) => {
    hoisted.callLlm.mockResolvedValueOnce(answer(RIGHT, signsIn ? { signsIn } : {}))
    expect((await read(configRead as boolean)).readExistingTests![0]!.signsIn).toBe(kept)
  })

  it('finds what one answer left out or made up', () => {
    const problems = (expects: unknown[]) => existingTestCheckProblems({ steps: [{ expect: [] }, { expect: expects as never }] }, PART as never)
    expect(problems([result('a', 1), result('b', 2)])).toEqual({ missing: [], added: [] })
    // Twice, one that runs sometimes, a helper's and a wait are all the test's.
    expect(problems([result('a', 1), result('a', 1), result('b', 2), result('c', 3), result('d', 8), result('e', 9)])).toEqual({ missing: [], added: [] })
    expect(problems([result('x'), result('y', 4)])).toEqual({ missing: [1, 2], added: [{ step: 1, result: 0, words: 'x' }, { step: 1, result: 1, words: 'y' }] })
    expect(existingTestCheckProblems({}, PART as never).missing).toEqual([1, 2])
  })

  it('says nothing about checks when the round has none to say it by', async () => {
    hoisted.callLlm.mockResolvedValueOnce({ object: { candidates: [candidate('A', 0), candidate('B', 1), candidate('C', 2)], unreadable: [], backgroundContext: '' } })
    const r = await run()
    expect(hoisted.callLlm).toHaveBeenCalledTimes(1)
    expect(r.readExistingTests).toBeUndefined()
    expect(r.output.candidates[0]!.steps![0]!.expect[0]!.description).toBe('the heading shows')
  })
})

describe('a test that runs signed in and signed out', () => {
  const check = (n: number) => [n, { start: 0, end: 1, code: `expect(c${n}).toBeVisible()`, optional: false, assertion: { matcher: 'toBeVisible', not: false, plain: true, onPage: false } }] as const
  /** Part 0's own checks: 1 in a test in a loop, 2 made signed in, 4 made signed out. */
  const PART = { own: new Map([check(1), check(2), check(4)]), known: new Map([check(1), check(2), check(4)]), looped: new Set([1]) }
  const OTHER = { own: new Map(), known: new Map() }
  const result = (n: number) => ({ kind: 'freeform' as const, description: `the c${n} shows`, check: n })
  const half = (name: string, signsIn: string, ...checks: number[]) => ({ ...candidate(name, 0), signsIn, steps: [{ perform: 'Open the drawer', expect: checks.map(result) }] })
  const reply = (...parts0: unknown[]) => ({ object: {
    candidates: [...parts0, { ...candidate('B', 1), steps: [{ perform: 'Go', expect: [] }] }, { ...candidate('C', 2), steps: [{ perform: 'Go', expect: [] }] }],
    unreadable: [], backgroundContext: '',
  } })
  const read = (splits: { mayBeTwo?: number[]; halves?: Array<[number, boolean]> } = { mayBeTwo: [0] }, configRead = false) => proposeCandidates({
    filename: 'suite.zip', extractedText: 'the round code', billing: { orgId: 'org-test' }, existingTests: true,
    roundChecks: new Map([[0, PART], [1, OTHER], [2, OTHER]]) as never, configRead,
    splits: { mayBeTwo: new Set(splits.mayBeTwo ?? []), halves: new Map(splits.halves ?? []) },
    fixedParts: PARTS, partRound: { start: 0, end: 3 },
  })
  const retryNote = () => hoisted.buildProposerUserPrompt.mock.calls[1]![0].retryNote as string
  const IN = half('Opens the drawer (signed in)', 'yes', 1, 2)
  const OUT = half('Opens the drawer (signed out)', 'no', 1, 4)

  it('takes two for a part that may be split, one signed in and one signed out, each with its own checks, and "no" needs no config', async () => {
    hoisted.callLlm.mockResolvedValueOnce(reply(IN, OUT))
    const r = await read()
    expect(hoisted.callLlm).toHaveBeenCalledTimes(1)
    expect(r.output.candidates.map(c => [c.name, c.partIndex])).toEqual([['Opens the drawer (signed in)', 0], ['Opens the drawer (signed out)', 0], ['B', 1], ['C', 2]])
    expect(r.readExistingTests!.slice(0, 2).map(t => [t.split, t.signsIn, t.checksIncomplete, t.checks.length])).toEqual([[true, true, false, 2], [false, false, false, 2]])
    expect(r.unreadableParts).toEqual([])
  })

  it('asks once more, naming the part, when the two are not one of each or leave out a check between them', async () => {
    hoisted.callLlm.mockResolvedValueOnce(reply(IN, half('Again', 'yes', 1))).mockResolvedValueOnce(reply(IN, OUT))
    const r = await read()
    expect(retryNote()).toContain('Part 0 has two candidates: give one `signsIn` "yes" and the other "no". Check 4 of its own code is in neither: give each to the one whose tests make it.')
    expect(r.readExistingTests!.slice(0, 2).map(t => t.split)).toEqual([true, false])
  })

  it("asks once more when one of each leaves out a check between them, and doesn't split the part if that comes again", async () => {
    const short = reply(IN, half('Opens the drawer (signed out)', 'no', 1))
    hoisted.callLlm.mockResolvedValueOnce(short).mockResolvedValueOnce(short)
    const r = await read()
    expect(retryNote()).toBe('Part 0 has two candidates: Check 4 of its own code is in neither: give each to the one whose tests make it.')
    expect(r.output.candidates.map(c => c.name)).toEqual(['Opens the drawer (signed in)', 'B', 'C'])
    expect(r.readExistingTests![0]).toMatchObject({ signsIn: true, checksIncomplete: true })
  })

  it("keeps the first and doesn't split the part when the second answer is no better, and grades only what it keeps", async () => {
    const wrong = reply(IN, half('Again', 'yes', 1, 4))
    hoisted.callLlm.mockResolvedValueOnce(wrong).mockResolvedValueOnce(wrong)
    const r = await read()
    expect(r.output.candidates.map(c => c.name)).toEqual(['Opens the drawer (signed in)', 'B', 'C'])
    expect(r.readExistingTests![0]).toMatchObject({ signsIn: true, checksIncomplete: true })
    expect(r.readExistingTests![0]).not.toHaveProperty('split')
    expect(r.grading!.kept.map(c => c.name)).toEqual(['Opens the drawer (signed in)', 'B', 'C'])
  })

  it("takes both when one only lacks a check of a test in a loop, naming that one's state, and marks only it", async () => {
    const lacking = reply(IN, half('Opens the drawer (signed out)', 'no', 4))
    hoisted.callLlm.mockResolvedValueOnce(lacking).mockResolvedValueOnce(lacking)
    const r = await read()
    expect(retryNote()).toBe('Part 0, signed out: check 1 of its own code is in no `expect` entry. Give each one its entry, at the step it follows.')
    expect(r.readExistingTests!.slice(0, 2).map(t => [t.split, t.checksIncomplete])).toEqual([[true, false], [false, true]])
  })

  it("leaves out each answer's own results that are no check, and marks only that answer", async () => {
    const made = { ...OUT, steps: [{ perform: 'Open the drawer', expect: [result(1), result(4), { kind: 'freeform', description: 'made up' }] }] }
    hoisted.callLlm.mockResolvedValueOnce(reply(IN, made)).mockResolvedValueOnce(reply(IN, made))
    const r = await read()
    expect(retryNote()).toBe('Part 0, signed out: "made up" names no numbered place in the code it runs. Give each its number, or leave it out.')
    expect(r.output.candidates[1]!.steps![0]!.expect.map(e => e.description)).toEqual(['the c1 shows', 'the c4 shows'])
    expect(r.readExistingTests!.slice(0, 2).map(t => t.checksIncomplete)).toEqual([false, true])
  })

  it.each([
    ['a part that may be split', [0], "Part 0: one candidate can't be both signed in and signed out. Give it two, one with `signsIn` \"yes\" and one with \"no\"."],
    ['any other', [], 'Part 0: say whether this test is signed in with `signsIn` "yes", "no" or "unknown".'],
  ])('asks once more for "both" from %s, and then takes it as unknown', async (_, mayBeTwo, note) => {
    const both = reply(half('Opens the drawer', 'both', 1, 2, 4))
    hoisted.callLlm.mockResolvedValueOnce(both).mockResolvedValueOnce(both)
    const r = await read({ mayBeTwo })
    expect(retryNote()).toBe(note)
    expect(r.readExistingTests![0]).not.toHaveProperty('signsIn')
  })

  it('asks every reason in its one retry, whose answer replaces the first', async () => {
    const first = reply(IN, half('Again', 'yes', 1), { ...candidate('B again', 1), steps: [] })
    hoisted.callLlm.mockResolvedValueOnce(first).mockResolvedValueOnce(reply(IN, OUT))
    const r = await read()
    expect(hoisted.callLlm).toHaveBeenCalledTimes(2)
    expect(retryNote()).toMatch(/^Parts 1 did not get exactly one candidate, or two where a part may be two\. .*Part 0 has two candidates/)
    expect(r.output.candidates.map(c => c.name)).toEqual(['Opens the drawer (signed in)', 'Opens the drawer (signed out)', 'B', 'C'])
  })

  it('gives a part that may not be split one candidate only, as today', async () => {
    hoisted.callLlm.mockResolvedValueOnce(reply(IN, OUT)).mockResolvedValueOnce(reply(IN, OUT))
    const r = await read({ mayBeTwo: [] })
    expect(retryNote()).toContain('Parts 0 did not get exactly one candidate. Give every part')
    expect(r.unreadableParts).toEqual([{ partIndex: 0, reason: NOT_PROPOSED_REASON }])
  })

  describe('a half of a part split before', () => {
    it('holds it to its state and only to the checks of a test in a loop, the others being its other half\'s', async () => {
      hoisted.callLlm.mockResolvedValueOnce(reply(half('Opens the drawer (signed out)', 'no', 1, 4)))
      const r = await read({ halves: [[0, false]] }, false)
      expect(hoisted.callLlm).toHaveBeenCalledTimes(1)
      expect(r.readExistingTests![0]).toMatchObject({ signsIn: false, checksIncomplete: false })
      expect(r.readExistingTests![0]).not.toHaveProperty('split')
    })

    it('asks once more for an answer in the other state, and gives the half no test this time if it comes again, keeping the rest', async () => {
      const other = reply(half('Opens the drawer', 'yes', 1, 2))
      hoisted.callLlm.mockResolvedValueOnce(other).mockResolvedValueOnce(other)
      const r = await read({ halves: [[0, false]] })
      expect(retryNote()).toBe('Part 0 is only as it runs signed out: give it one candidate with `signsIn` "no".')
      expect(r.unreadableParts).toEqual([{ partIndex: 0, reason: NOT_PROPOSED_REASON }])
      expect(r.output.candidates.map(c => c.name)).toEqual(['B', 'C'])
    })

    it('reads both halves in one round, each in its own state', async () => {
      hoisted.callLlm.mockResolvedValueOnce({ object: {
        candidates: [IN, { ...OUT, partIndex: 1 }, { ...candidate('C', 2), steps: [{ perform: 'Go', expect: [] }] }], unreadable: [], backgroundContext: '',
      } })
      const r = await proposeCandidates({
        filename: 'suite.zip', extractedText: 'the round code', billing: { orgId: 'org-test' }, existingTests: true,
        roundChecks: new Map([[0, PART], [1, PART], [2, OTHER]]) as never, configRead: false,
        splits: { mayBeTwo: new Set(), halves: new Map([[0, true], [1, false]]) },
        fixedParts: PARTS, partRound: { start: 0, end: 3 },
      })
      expect(hoisted.callLlm).toHaveBeenCalledTimes(1)
      expect(r.readExistingTests!.map(t => t.signsIn)).toEqual([true, false, undefined])
    })
  })

  it('finds the problems by answer', () => {
    const found = existingTestAnswerProblems([IN, half('Again', 'yes', 2, 9)] as never, i => (i === 0 ? PART : undefined) as never, { mayBeTwo: new Set([0]), halves: new Map() })
    expect(found).toEqual({
      checks: [{ answer: 1, partIndex: 0, state: true, missing: [1], added: [{ step: 0, result: 1, words: 'the c9 shows' }] }],
      pairs: [{ partIndex: 0, states: false, missing: [4] }],
      states: [],
    })
  })
})
