/**
 * What happens to a written spec whose steps the writer could not all see
 * working: the spec is deleted, a test with no saved script is removed
 * (so its proposed test returns to Proposed), a test that had a script
 * keeps it and is blocked, and the proposed test records the reason. A
 * setup step is never removed, since other tests link to it by id.
 *
 * Each reason shown on the proposed test names the step, then what the
 * app did instead, never only the writer's own notes, which often say how
 * it repaired the script. The saved test and the log keep those notes.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

const repo = vi.hoisted(() => ({
  deleteById: vi.fn(async () => undefined),
  markBlocked: vi.fn(async () => undefined),
  recordWriteProblem: vi.fn(async () => undefined),
  findById: vi.fn(async (): Promise<unknown> => null),
}))
vi.mock('@server/domain/testCases/index.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  testCaseRepo: { deleteById: repo.deleteById, markBlocked: repo.markBlocked },
}))
vi.mock('@server/domain/candidateTests/index.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  recordWriteProblem: repo.recordWriteProblem,
  findById: repo.findById,
}))

const { sendBackNotSeenWorking } = await import('@server/application/agents/generator.js')

const unseen = [{
  id: 'p4', category: 'navigation', status: 'tried', mcpVerifiedDuringExploration: false,
  hypothesis: 'Preview opens the document viewer',
  approach: 'click Preview',
  outcomeNotes: 'Preview only shows a thumbnail; the Open text link opens the document.',
}] as never

function specFile(): string {
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'notseen-')), 'a.spec.ts')
  fs.writeFileSync(p, 'test()')
  return p
}

beforeEach(() => {
  Object.values(repo).forEach(f => f.mockClear())
  repo.findById.mockImplementation(async () => null)
})

describe("the step a sent-back reason names", () => {
  const freeform = (text: string) => ({ kind: 'freeform', text })
  /** A proposed test of two steps, and the five the writer was given for it. */
  const proposed = {
    _id: 'cand-1', name: 'Finds a stopword',
    steps: [
      { perform: 'Search for "the"', expect: [{ kind: 'freeform', description: 'Three results show' }] },
      { perform: 'Open the first result and read the highlighted match there', expect: [{ kind: 'freeform', description: 'The match is highlighted' }] },
    ],
  }
  const testCase = {
    _id: 'tc-1', name: 'Finds a stopword', candidateTestId: 'cand-1',
    mcpSteps: [
      { perform: 'Type "the"', expect: [] },
      { perform: 'Press Enter', expect: [freeform('Three results show')] },
      { perform: 'Click the first result', expect: [] },
      { perform: 'Scroll to the match', expect: [] },
      { perform: 'Read it', expect: [freeform('The match is highlighted')] },
    ],
  } as never
  const REPAIR_NOTE = 'Source repaired from rejection report. Browser exploration was not repeated as instructed.'
  const item = (over: Record<string, unknown>) => [{ ...(unseen as unknown as Array<Record<string, unknown>>)[0], ...over }] as never
  const shownSteps = () => (repo.recordWriteProblem.mock.calls.at(-1) as unknown as [string, { steps: string[] }])[1].steps
  const OPEN = 'Step 2 ("Open the first result and read the highlighted…")'

  beforeEach(() => { repo.findById.mockImplementation(async () => proposed) })

  it("names the proposed step and says it couldn't be seen working when the note is only about a repair", async () => {
    await sendBackNotSeenWorking({ testCase, notSeen: item({ step: 4, outcomeNotes: REPAIR_NOTE }), hadScript: true, scriptPath: specFile(), runId: 'run-1', log: vi.fn() })
    expect(repo.findById).toHaveBeenCalledWith('cand-1')
    expect(shownSteps()).toEqual([`${OPEN}: OttoTester couldn't see this step working in the app.`])
  })

  it('names the proposed step, then what the app did instead', async () => {
    await sendBackNotSeenWorking({
      testCase, hadScript: false, scriptPath: specFile(), runId: 'run-1', log: vi.fn(),
      notSeen: item({ step: 2, seenInApp: 'Pressing Enter shows no results until a second letter is typed.', outcomeNotes: REPAIR_NOTE }),
    })
    expect(shownSteps()).toEqual(['Step 1 ("Search for "the""): Pressing Enter shows no results until a second letter is typed.'])
  })

  it('uses what the writer tried when the step is not given', async () => {
    await sendBackNotSeenWorking({ testCase, notSeen: item({ outcomeNotes: REPAIR_NOTE }), hadScript: false, scriptPath: specFile(), runId: 'run-1', log: vi.fn() })
    expect(shownSteps()).toEqual([`The step where OttoTester tried "click Preview": OttoTester couldn't see this step working in the app.`])
  })

  it("uses what the writer tried when the proposed test can't be read", async () => {
    repo.findById.mockImplementation(async () => { throw new Error('down') })
    await sendBackNotSeenWorking({ testCase, notSeen: item({ step: 4, outcomeNotes: REPAIR_NOTE }), hadScript: false, scriptPath: specFile(), runId: 'run-1', log: vi.fn() })
    expect(shownSteps()).toEqual([`The step where OttoTester tried "click Preview": OttoTester couldn't see this step working in the app.`])
  })

  it("uses what the writer tried, not the plan's words, when its step matches no proposed step", async () => {
    // A proposed test whose checks were reworded: no planned step maps to one of its steps.
    repo.findById.mockImplementation(async () => ({ ...proposed, steps: proposed.steps.map(s => ({ ...s, expect: [{ kind: 'freeform', description: 'Something else' }] })) }))
    await sendBackNotSeenWorking({ testCase, notSeen: item({ step: 4, outcomeNotes: REPAIR_NOTE }), hadScript: false, scriptPath: specFile(), runId: 'run-1', log: vi.fn() })
    expect(shownSteps()).toEqual([`The step where OttoTester tried "click Preview": OttoTester couldn't see this step working in the app.`])
  })

  it("never shows only the writer's note", async () => {
    const forms = [item({ step: 4, outcomeNotes: REPAIR_NOTE }), item({ outcomeNotes: REPAIR_NOTE }), item({ step: 99, outcomeNotes: REPAIR_NOTE }), item({ step: 3, seenInApp: '  ' })]
    for (const notSeen of forms) {
      await sendBackNotSeenWorking({ testCase, notSeen, hadScript: false, scriptPath: specFile(), runId: 'run-1', log: vi.fn() })
      for (const shown of shownSteps()) {
        expect(shown).not.toContain(REPAIR_NOTE)
        expect(shown).toMatch(/^(Step \d+ \(".+"\)|The step where OttoTester tried ".+"): \S/)
      }
    }
  })

  it('still sends the test back when a refused report has fields that are not text', async () => {
    const log = vi.fn()
    const malformed = item({ step: '2', approach: { locator: '#x' }, seenInApp: {}, outcomeNotes: 7 })
    await sendBackNotSeenWorking({ testCase, notSeen: malformed, hadScript: false, scriptPath: specFile(), runId: 'run-1', log })
    expect(shownSteps()).toEqual([`The step where OttoTester tried "Preview opens the document viewer": OttoTester couldn't see this step working in the app.`])
    // The log says it in fixed words: no step to name, and none of the writer's.
    expect(log.mock.calls.map(c => c[1])).toEqual([
      "write · not-seen · test: Finds a stopword · a step not in the plan · OttoTester couldn't see this step working in the app",
      'write · not-written · test: Finds a stopword · a step not in the plan · sent back to Proposed tests with the reason · edit that step of the proposed test, then create it again',
    ])
  })

  it('saves the reason with the step named as on the proposed test, and the log names it in fixed words', async () => {
    const log = vi.fn()
    await sendBackNotSeenWorking({ testCase, notSeen: item({ step: 4, outcomeNotes: REPAIR_NOTE }), hadScript: true, scriptPath: specFile(), runId: 'run-1', log })
    // The same reason and step as the proposed test's panel; the writer's
    // own note stays out.
    expect(repo.markBlocked).toHaveBeenCalledWith('tc-1', [
      "OttoTester couldn't see one step working in the app, so it didn't save a test with guessed checks.",
      `${OPEN}: OttoTester couldn't see this step working in the app.`,
    ].join('\n'), 'generation')
    expect(shownSteps()).toEqual([`${OPEN}: OttoTester couldn't see this step working in the app.`])
    expect(log.mock.calls.map(c => c[1])).toEqual([
      "write · not-seen · test: Finds a stopword · step 2: Open the first result and read the highlighted… · OttoTester couldn't see this step working in the app",
      'write · not-written · test: Finds a stopword · step 2: Open the first result and read the highlighted… · kept its saved script and marked the test blocked · check step 2 in the app, then run again',
    ])
  })
  it("links the lines to the test itself when the proposed test can't be read, and to nothing once the test is removed", async () => {
    repo.findById.mockImplementation(async () => { throw new Error('down') })
    const kept = vi.fn()
    await sendBackNotSeenWorking({ testCase, notSeen: item({ step: 4, outcomeNotes: REPAIR_NOTE }), hadScript: true, scriptPath: specFile(), runId: 'run-1', log: kept })
    expect(kept.mock.calls.map(c => (c[5] as { testRef?: unknown }).testRef)).toEqual([{ kind: 'test', id: 'tc-1' }, { kind: 'test', id: 'tc-1' }])
    const removed = vi.fn()
    await sendBackNotSeenWorking({ testCase: { ...(testCase as object), candidateTestId: undefined } as never, notSeen: item({ step: 4 }), hadScript: false, scriptPath: specFile(), runId: 'run-1', log: removed })
    expect(removed.mock.calls.map(c => (c[5] as { testRef?: unknown }).testRef)).toEqual([undefined, undefined])
  })

  it('logs each line with its words as data, after its other arguments', async () => {
    const log = vi.fn()
    await sendBackNotSeenWorking({ testCase, notSeen: item({ step: 4, outcomeNotes: REPAIR_NOTE }), hadScript: true, scriptPath: specFile(), runId: 'run-1', log })
    const step = { stepNumber: 2, stepWords: 'Open the first result and read the highlighted…' }
    // Its steps are the proposed test's, so the lines link to it.
    const testRef = { kind: 'proposed', id: 'cand-1' }
    expect(log.mock.calls.map(c => c[5])).toEqual([
      { stage: 'write', result: 'not-seen', test: 'Finds a stopword', ...step, testRef },
      { stage: 'write', result: 'not-written', test: 'Finds a stopword', ...step, testRef },
    ])
  })

  it('names the same step in the run log as on the proposed test, from one lookup', async () => {
    const log = vi.fn()
    await sendBackNotSeenWorking({
      testCase, hadScript: false, scriptPath: specFile(), runId: 'run-1', log,
      notSeen: [...item({ step: 4, outcomeNotes: REPAIR_NOTE }), ...item({ step: 2, seenInApp: 'Nothing shows.' })] as never,
    })
    const shown = shownSteps().map(s => /^Step (\d+)/.exec(s)?.[1])
    const logged = log.mock.calls.filter(c => (c[1] as string).startsWith('write · not-seen')).map(c => /· step (\d+):/.exec(c[1] as string)?.[1])
    expect(shown).toEqual(['2', '1'])
    expect(logged).toEqual(shown)
    // The next action names the first step it couldn't see.
    expect(log.mock.calls.at(-1)![1]).toBe('write · not-written · test: Finds a stopword · step 2: Open the first result and read the highlighted… · sent back to Proposed tests with the reason · edit step 2 of the proposed test, then create it again')
  })

  it('says what to do next about the first step it couldn\'t see, even one it couldn\'t name', async () => {
    const log = vi.fn()
    await sendBackNotSeenWorking({
      testCase, hadScript: false, scriptPath: specFile(), runId: 'run-1', log,
      notSeen: [...item({ outcomeNotes: REPAIR_NOTE }), ...item({ step: 4, outcomeNotes: REPAIR_NOTE })] as never,
    })
    expect(log.mock.calls.at(-1)![1]).toBe('write · not-written · test: Finds a stopword · a step not in the plan · sent back to Proposed tests with the reason · edit that step of the proposed test, then create it again')
  })

  it("saves a test's own plan step, by its number, in the reason of a test not made from a proposed test", async () => {
    const own = { ...(testCase as object), candidateTestId: undefined } as never
    await sendBackNotSeenWorking({ testCase: own, notSeen: item({ step: 4, outcomeNotes: REPAIR_NOTE, seenInApp: 'The page never scrolled.' }), hadScript: true, scriptPath: specFile(), runId: 'run-1', log: vi.fn() })
    expect(repo.markBlocked).toHaveBeenCalledWith('tc-1', [
      "OttoTester couldn't see one step working in the app, so it didn't save a test with guessed checks.",
      'Step 4 ("Scroll to the match"): The page never scrolled.',
    ].join('\n'), 'generation')
  })

  it("names a test's own plan step by its number when it wasn't made from a proposed test", async () => {
    const log = vi.fn()
    const own = { ...(testCase as object), candidateTestId: undefined } as never
    await sendBackNotSeenWorking({ testCase: own, notSeen: item({ step: 4, outcomeNotes: REPAIR_NOTE }), hadScript: false, scriptPath: specFile(), runId: 'run-1', log })
    expect(log.mock.calls.map(c => c[1])).toEqual([
      "write · not-seen · test: Finds a stopword · step 4: Scroll to the match · OttoTester couldn't see this step working in the app",
      'write · not-written · test: Finds a stopword · step 4: Scroll to the match · removed the test · check step 4 in the app, then run again',
    ])
  })

  it("never puts the writer's own words in the run log", async () => {
    const log = vi.fn()
    const forms = [item({ step: 4, outcomeNotes: REPAIR_NOTE }), item({ outcomeNotes: REPAIR_NOTE, seenInApp: 'The app said pw-4471.' }), item({ step: 99, outcomeNotes: REPAIR_NOTE })]
    for (const notSeen of forms) await sendBackNotSeenWorking({ testCase, notSeen, hadScript: false, scriptPath: specFile(), runId: 'run-1', log })
    const logged = log.mock.calls.map(c => c[1] as string).join('\n')
    for (const words of [REPAIR_NOTE, 'pw-4471', 'click Preview', 'Preview opens', 'thumbnail']) expect(logged).not.toContain(words)
  })
})

describe('sendBackNotSeenWorking', () => {
  it('removes a test with no saved script and records the reason on its proposed test', async () => {
    const scriptPath = specFile()
    const log = vi.fn()
    await sendBackNotSeenWorking({
      testCase: { _id: 'tc-1', name: 'Open a result', candidateTestId: 'cand-1' } as never,
      notSeen: unseen, hadScript: false, scriptPath, runId: 'run-1', log,
    })
    expect(fs.existsSync(scriptPath)).toBe(false)
    expect(repo.deleteById).toHaveBeenCalledWith('tc-1')
    expect(repo.markBlocked).not.toHaveBeenCalled()
    expect(repo.recordWriteProblem).toHaveBeenCalledWith('cand-1', {
      reason: "OttoTester couldn't see one step working in the app, so it didn't save a test with guessed checks.",
      steps: [`The step where OttoTester tried "click Preview": OttoTester couldn't see this step working in the app.`],
      runId: 'run-1',
    })
    expect(log.mock.lastCall?.slice(0, 2)).toEqual(['warn', 'write · not-written · test: Open a result · a step not in the plan · sent back to Proposed tests with the reason · edit that step of the proposed test, then create it again'])
  })

  it('keeps a test that already had a script, marking it blocked with the reason', async () => {
    await sendBackNotSeenWorking({
      testCase: { _id: 'tc-1', name: 'Open a result', candidateTestId: 'cand-1' } as never,
      notSeen: unseen, hadScript: true, scriptPath: specFile(), runId: 'run-1', log: vi.fn(),
    })
    expect(repo.deleteById).not.toHaveBeenCalled()
    expect(repo.markBlocked).toHaveBeenCalledWith('tc-1', expect.stringContaining('The step where OttoTester tried "click Preview"'), 'generation')
    expect(repo.markBlocked).not.toHaveBeenCalledWith('tc-1', expect.stringContaining('Preview only shows a thumbnail'), 'generation')
  })

  it('keeps a sign-in step with no saved script, marking it blocked, since other tests link to it', async () => {
    const log = vi.fn()
    await sendBackNotSeenWorking({
      testCase: { _id: 'fx-1', name: 'Login as Workspace Admin', type: 'fixture', role: 'Workspace Admin' } as never,
      notSeen: unseen, hadScript: false, scriptPath: specFile(), runId: 'run-1', log,
    })
    expect(repo.deleteById).not.toHaveBeenCalled()
    expect(repo.markBlocked).toHaveBeenCalledWith('fx-1', expect.stringContaining('The step where OttoTester tried "click Preview"'), 'generation')
    expect(log.mock.lastCall?.slice(0, 2)).toEqual(['warn', 'write · not-written · test: Login as Workspace Admin · a step not in the plan · kept this setup step, marked blocked, so the tests that use it can be written once it works · check that step in the app, then run again'])
  })

  it('keeps a prerequisite test with no saved script, marking it blocked, since tests that require it link to it', async () => {
    const log = vi.fn()
    await sendBackNotSeenWorking({
      testCase: { _id: 'tc-active', name: 'Make the employee active', type: 'test', stateId: 'employee:active' } as never,
      notSeen: unseen, hadScript: false, scriptPath: specFile(), runId: 'run-1', log,
    })
    expect(repo.deleteById).not.toHaveBeenCalled()
    expect(repo.markBlocked).toHaveBeenCalledWith('tc-active', expect.stringContaining('The step where OttoTester tried "click Preview"'), 'generation')
  })

  it('records nothing on a proposed test when the test did not come from one', async () => {
    await sendBackNotSeenWorking({
      testCase: { _id: 'tc-1', name: 'Typed in a prompt' } as never,
      notSeen: unseen, hadScript: false, scriptPath: specFile(), runId: 'run-1', log: vi.fn(),
    })
    expect(repo.recordWriteProblem).not.toHaveBeenCalled()
    expect(repo.deleteById).toHaveBeenCalledWith('tc-1')
  })
})
