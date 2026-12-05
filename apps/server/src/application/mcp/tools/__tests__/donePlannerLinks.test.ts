/**
 * The planner `done` tool's Provides and Requires (ADR 0041): the schema
 * lists them in both shapes, and `planLinkProblems` refuses every broken
 * link, counting the variant's saved tests, with a message the planner can
 * act on.
 */
import { describe, it, expect } from 'vitest'
import { getPlannerDoneTool, plannerDoneInputSchema } from '@server/application/mcp/tools/done.planner.js'
import { planLinkIssues, type SavedProvider, type KeptSavedTest } from '@server/domain/testPlans/checks/linkChecks.js'
import { planLinkProblems } from '@server/application/scriptProcessing/outputChecks.js'

type T = { name: string; type?: string; stateId?: string; stateRequires?: string[] }
const plan = (...tests: T[]) => ({ overview: 'o', suites: [{ name: 's', tests }] })
const HEAD = 'The plan was not saved. Fix the links between tests below, then call done again:\n'

// Every case here has "Automatically plan prerequisite tests" selected;
// the cleared setting has its own tests.
const linkProblems = (p: unknown, saved: readonly SavedProvider[], kept: readonly KeptSavedTest[] = []) =>
  planLinkProblems(p, saved, kept, true)

const createEmployee: SavedProvider = { name: 'Create an employee', type: 'test', stateId: 'employee:exists', requires: [] }

describe('planner done schema: Provides and Requires', () => {
  it('lists type, stateId and stateRequires in the zod schema and its JSON mirror', () => {
    const parsed = plannerDoneInputSchema.safeParse({
      plan: plan({ name: 'Terminate an employee', stateRequires: ['employee:active'] } as never),
      summary: 's',
    })
    // The zod test schema also needs file, description and steps.
    expect(parsed.success).toBe(false)
    const ok = plannerDoneInputSchema.safeParse({
      plan: { overview: 'o', suites: [{ name: 's', tests: [{ name: 'Make the employee active', file: 'tests/a.spec.ts', description: 'd', steps: [], type: 'test', stateId: 'employee:active', stateRequires: ['employee:exists'] }] }] },
      summary: 's',
    })
    expect(ok.success).toBe(true)

    const props = (getPlannerDoneTool().function.parameters as any).properties.plan.properties.suites.items.properties.tests.items.properties
    expect(props.type.enum).toEqual(['test', 'fixture'])
    expect(props.stateId.type).toBe('string')
    expect(props.stateRequires).toMatchObject({ type: 'array', items: { type: 'string' } })
  })
})

describe('planLinkProblems', () => {
  it('passes a chain whose every Requires is provided, in the plan or saved', () => {
    expect(linkProblems(plan(
      { name: 'Make the employee active', stateId: 'employee:active', stateRequires: ['employee:exists'] },
      { name: 'Terminate an employee', stateRequires: ['employee:active'] },
    ), [createEmployee])).toBeNull()
  })

  it('names a label not in entity:state form, and the form', () => {
    expect(linkProblems(plan({ name: 'Give the leave type a balance', stateId: 'leave-type-with-balance' }), [])).toBe(
      HEAD + '- "Give the leave type a balance": the Provides label "leave-type-with-balance" is not in the entity:state form. '
        + 'Use lowercase words with hyphens and one colon, in the entity:state form, like employee:active.',
    )
    expect(linkProblems(plan({ name: 'Apply for leave', stateRequires: ['Leave:Pending'] }), [])).toContain('the Requires label "Leave:Pending" is not in the entity:state form')
  })

  it('sends a blank label back like any other badly formed one', () => {
    const problems = linkProblems(plan({ name: 'Make the employee active', stateId: '  ', stateRequires: [' '] }), [])
    expect(problems).toContain('the Provides label "" is not in the entity:state form')
    expect(problems).toContain('the Requires label "" is not in the entity:state form')
  })

  it('refuses a normal test sent under the name and label of a saved setup step', () => {
    const savedStep: SavedProvider = { name: 'Leave is pending', type: 'fixture', stateId: 'leave:pending', requires: [] }
    expect(linkProblems(plan({ name: 'Leave is pending', stateId: 'leave:pending' }), [savedStep]))
      .toContain('the saved test "Leave is pending" already provides "leave:pending"')
  })

  it('names a Requires that neither the plan nor the saved tests provide', () => {
    expect(linkProblems(plan({ name: 'Terminate an employee', stateRequires: ['employee:active'] }), [createEmployee])).toBe(
      HEAD + '- "Terminate an employee": no test provides "employee:active". Add a prerequisite test that provides it, or take it out of Requires.',
    )
  })

  it('names the saved test when a new test provides a label it already provides', () => {
    expect(linkProblems(plan({ name: 'Add an employee for other tests', stateId: 'employee:exists' }), [createEmployee])).toBe(
      HEAD + '- "Add an employee for other tests": the saved test "Create an employee" already provides "employee:exists". '
        + 'Require "employee:exists" instead of providing it again.',
    )
  })

  it('names every test when two tests in one plan provide the same label', () => {
    expect(linkProblems(plan(
      { name: 'Create an employee', stateId: 'employee:exists' },
      { name: 'Add a worker', stateId: 'employee:exists' },
    ), [])).toContain('Only one test can provide "employee:exists", but "Create an employee", "Add a worker" all do.')
  })

  it('treats a saved test sent again by its exact name, or a setup step by its label, as the same one', () => {
    expect(linkProblems(plan({ name: 'Create an employee', stateId: 'employee:exists' }), [createEmployee])).toBeNull()
    const savedStep: SavedProvider = { name: 'Leave is pending', type: 'fixture', stateId: 'leave:pending', requires: [] }
    expect(linkProblems(plan({ name: 'A pending leave request', type: 'fixture', stateId: 'leave:pending' }), [savedStep])).toBeNull()
  })

  it('names a test that requires the label it provides', () => {
    expect(linkProblems(plan({ name: 'Make the employee active', stateId: 'employee:active', stateRequires: ['employee:active'] }), [])).toBe(
      HEAD + '- "Make the employee active" requires "employee:active", which it provides itself. A test can\'t need the state it makes.',
    )
  })

  it('names a loop that runs through a saved test', () => {
    const saved: SavedProvider = { name: 'Create an employee', type: 'test', stateId: 'employee:exists', requires: ['employee:active'] }
    const problems = linkProblems(plan({ name: 'Make the employee active', stateId: 'employee:active', stateRequires: ['employee:exists'] }), [saved])
    expect(problems).toContain('These tests require each other in a loop, so none of them can run first:')
    expect(problems).toContain('"Create an employee" (employee:exists)')
    expect(problems).toContain('"Make the employee active" (employee:active)')
  })

  it('counts what a saved test needs from a deleted test, so a loop the relink would close is refused (ADR 0041)', () => {
    // "Make the employee active" needed a deleted "Create an employee"; the
    // save step would link it to the new test providing employee:exists.
    const active: SavedProvider = { name: 'Make the employee active', type: 'test', stateId: 'employee:active', requires: [], unlinkedRequires: ['employee:exists'] }
    const problems = linkProblems(plan({ name: 'Add an employee', stateId: 'employee:exists', stateRequires: ['employee:active'] }), [active])
    expect(problems).toContain('These tests require each other in a loop, so none of them can run first:')
    expect(problems).toContain('"Make the employee active" (employee:active)')
  })

  it('still counts them when the plan sends that saved test again without Requires', () => {
    const active: SavedProvider = { name: 'Make the employee active', type: 'test', stateId: 'employee:active', requires: [], unlinkedRequires: ['employee:exists'] }
    const problems = linkProblems(plan(
      { name: 'Make the employee active', stateId: 'employee:active' },
      { name: 'Add an employee', stateId: 'employee:exists', stateRequires: ['employee:active'] },
    ), [active], [{ name: 'Make the employee active', stateId: 'employee:active', requires: [] }])
    expect(problems).toContain('These tests require each other in a loop, so none of them can run first:')
  })

  it('still refuses a loop this plan makes through a note whose label a saved test provides', () => {
    // As after a plan copy: "Make the employee active" has a note for
    // employee:exists, and a saved "Add an employee" provides it with no
    // Requires, so the saved tests make no loop. Sending "Add an employee"
    // again with a Requires on employee:active would close one.
    const active: SavedProvider = { name: 'Make the employee active', type: 'test', stateId: 'employee:active', requires: [], unlinkedRequires: ['employee:exists'] }
    const addEmployee: SavedProvider = { name: 'Add an employee', type: 'test', stateId: 'employee:exists', requires: [] }
    const problems = linkProblems(
      plan({ name: 'Add an employee', stateId: 'employee:exists', stateRequires: ['employee:active'] }),
      [active, addEmployee],
      [{ name: 'Add an employee', stateId: 'employee:exists', requires: [] }],
    )
    expect(problems).toContain('These tests require each other in a loop, so none of them can run first:')
  })

  it('refuses a plan that turns a loop the relink kept into a real link', () => {
    // "Make the employee active" (A) has a note for employee:exists, and the
    // saved "Add an employee" (B) already needs A, so the relink kept A's
    // note. Sending A again with a Requires on employee:exists would save a
    // real A to B link: a stored loop.
    const active: SavedProvider = { name: 'Make the employee active', type: 'test', stateId: 'employee:active', requires: [], unlinkedRequires: ['employee:exists'] }
    const addEmployee: SavedProvider = { name: 'Add an employee', type: 'test', stateId: 'employee:exists', requires: ['employee:active'] }
    const problems = linkProblems(
      plan({ name: 'Make the employee active', stateId: 'employee:active', stateRequires: ['employee:exists'] }),
      [active, addEmployee],
      [{ name: 'Make the employee active', stateId: 'employee:active', requires: [] }],
    )
    expect(problems).toContain('These tests require each other in a loop, so none of them can run first:')
  })

  it('doesn\'t refuse a plan that sends a test in that loop again unchanged', () => {
    const active: SavedProvider = { name: 'Make the employee active', type: 'test', stateId: 'employee:active', requires: [], unlinkedRequires: ['employee:exists'] }
    const addEmployee: SavedProvider = { name: 'Add an employee', type: 'test', stateId: 'employee:exists', requires: ['employee:active'] }
    expect(linkProblems(
      plan({ name: 'Add an employee', stateId: 'employee:exists', stateRequires: ['employee:active'] }),
      [active, addEmployee],
      [{ name: 'Add an employee', stateId: 'employee:exists', requires: ['employee:active'] }],
    )).toBeNull()
  })

  describe('a new loop that shares a test with a loop the relink kept, in either note order', () => {
    // Saved X has notes for p and n; saved P provides p and needs X, which
    // is why the p note was kept. The plan adds N for n, needing p: the save
    // links X to N, so X, N and P make a new loop.
    const savedP: SavedProvider = { name: 'P', type: 'test', stateId: 'a:p', requires: ['a:x'] }
    const sent = plan({ name: 'N', stateId: 'a:n', stateRequires: ['a:p'] })
    for (const notes of [['a:p', 'a:n'], ['a:n', 'a:p']]) {
      it(`is refused with the notes in the order ${notes.join(', ')}`, () => {
        const savedX: SavedProvider = { name: 'X', type: 'test', stateId: 'a:x', requires: [], unlinkedRequires: notes }
        const issues = planLinkIssues(sent, [savedX, savedP], [], true)
        const loops = issues.filter(i => i.kind === 'loop')
        expect(loops).toHaveLength(1)
        expect(loops[0]!.kind === 'loop' && loops[0]!.loop.map(l => l.label).sort()).toEqual(['a:n', 'a:p', 'a:x'])
      })
    }
  })

  it('doesn\'t let a note the relink kept for a loop refuse a later, unrelated plan', () => {
    // A saved test provides employee:exists and needs "Make the employee
    // active", so the relink kept that test's note for employee:exists.
    const active: SavedProvider = { name: 'Make the employee active', type: 'test', stateId: 'employee:active', requires: [], unlinkedRequires: ['employee:exists'] }
    const addEmployee: SavedProvider = { name: 'Add an employee', type: 'test', stateId: 'employee:exists', requires: ['employee:active'] }
    expect(linkProblems(plan({ name: 'Search the employee list' }), [active, addEmployee])).toBeNull()
  })

  it('doesn\'t refuse a plan for leaving a deleted test unreplaced', () => {
    const active: SavedProvider = { name: 'Make the employee active', type: 'test', stateId: 'employee:active', requires: [], unlinkedRequires: ['employee:exists'] }
    expect(linkProblems(plan({ name: 'Search the employee list' }), [active])).toBeNull()
  })

  it('lets a re-sent saved test change its own Requires, so a fixed loop passes', () => {
    const saved: SavedProvider = { name: 'Create an employee', type: 'test', stateId: 'employee:exists', requires: ['employee:active'] }
    expect(linkProblems(plan(
      { name: 'Create an employee', stateId: 'employee:exists' },
      { name: 'Make the employee active', stateId: 'employee:active', stateRequires: ['employee:exists'] },
    ), [saved])).toBeNull()
  })

  describe('a saved test sent again by its exact name keeps its saved links', () => {
    // Saved test A provides `employee:active` and requires the older setup
    // step's `employee:exists`. The planner sends A again with no Requires,
    // and changes the setup step to require A's label.
    const savedA: SavedProvider = { name: 'Make the employee active', type: 'test', stateId: 'employee:active', requires: ['employee:exists'] }
    const savedStep: SavedProvider = { name: 'Employee exists', type: 'fixture', stateId: 'employee:exists', requires: [] }
    const keptA: KeptSavedTest = { name: 'Make the employee active', stateId: 'employee:active', requires: ['employee:exists'] }

    it('finds the loop the save would make, though the re-sent copy has no Requires', () => {
      const sent = plan(
        { name: 'Make the employee active', stateId: 'employee:active' },
        { name: 'Employee exists', type: 'fixture', stateId: 'employee:exists', stateRequires: ['employee:active'] },
      )
      expect(linkProblems(sent, [savedA, savedStep])).toBeNull()
      expect(linkProblems(sent, [savedA, savedStep], [keptA])).toContain('These tests require each other in a loop')
    })

    it('refuses a new label on a saved test that already has one', () => {
      expect(linkProblems(plan({ name: 'Make the employee active', stateId: 'employee:enabled' }), [savedA, savedStep], [keptA])).toBe(
        HEAD + '- "Make the employee active" is a saved test that provides "employee:active", and sending it again can\'t change that. '
          + 'Keep "employee:active", or give "employee:enabled" to a new test.',
      )
    })

    it('lets a saved test with no label gain one', () => {
      const keptPlain: KeptSavedTest = { name: 'Create an employee', requires: [] }
      expect(linkProblems(plan(
        { name: 'Create an employee', stateId: 'employee:exists' },
        { name: 'Terminate an employee', stateRequires: ['employee:exists'] },
      ), [], [keptPlain])).toBeNull()
    })

    it('lets a saved test with no Requires gain the ones sent, and checks the chain with them', () => {
      const keptPlain: KeptSavedTest = { name: 'Make the employee active', requires: [] }
      // Gained Requires count: one nothing provides is refused.
      expect(linkProblems(plan({ name: 'Make the employee active', stateId: 'employee:active', stateRequires: ['employee:exists'] }), [], [keptPlain]))
        .toContain('no test provides "employee:exists"')
      expect(linkProblems(plan(
        { name: 'Create an employee', stateId: 'employee:exists' },
        { name: 'Make the employee active', stateId: 'employee:active', stateRequires: ['employee:exists'] },
      ), [], [keptPlain])).toBeNull()
    })

    it('keeps the Requires of a saved test that has them, and refuses a different set', () => {
      expect(linkProblems(plan({ name: 'Make the employee active', stateId: 'employee:active', stateRequires: ['employee:exists'] }), [savedA, savedStep], [keptA])).toBeNull()
      expect(linkProblems(plan({ name: 'Make the employee active', stateId: 'employee:active', stateRequires: ['leave:pending'] }), [savedA, savedStep], [keptA])).toBe(
        HEAD + `- "Make the employee active" is a saved test that requires "employee:exists", and sending it again can't change that. `
          + 'Keep its Requires as they are, or plan the change as a new test.',
      )
    })
  })
})

describe('planLinkProblems — a used-up saved test the planner re-plans', () => {
  // Saved, used-up A provides `x:a`. The save writes A over with the
  // Requires sent and keeps its label when the plan leaves it out.
  const savedA: SavedProvider = { name: 'Open a request', type: 'test', stateId: 'x:a', requires: [] }
  const replannedA: KeptSavedTest = { name: 'Open a request', stateId: 'x:a', requires: [], replanned: true }

  it('counts the saved label with the new Requires, so a loop through it is refused', () => {
    const sent = plan(
      { name: 'Open a request', stateRequires: ['x:b'] },
      { name: 'Approve a request', stateId: 'x:b', stateRequires: ['x:a'] },
    )
    expect(linkProblems(sent, [savedA])).toBeNull()
    expect(linkProblems(sent, [savedA], [replannedA])).toContain('These tests require each other in a loop')
  })

  it('refuses a different label on it, since the save would cut the tests that require the old one', () => {
    expect(linkProblems(plan({ name: 'Open a request', stateId: 'x:opened' }), [savedA], [replannedA]))
      .toContain('is a saved test that provides "x:a", and sending it again can')
  })
})

describe('planLinkIssues', () => {
  it('finds nothing for a chain whose every Requires is provided, in the plan or saved', () => {
    expect(planLinkIssues(plan(
      { name: 'Make the employee active', stateId: 'employee:active', stateRequires: ['employee:exists'] },
      { name: 'Terminate an employee', stateRequires: ['employee:active'] },
    ), [createEmployee], [], true)).toEqual([])
  })

  it('names the test and the label for a Requires nothing provides', () => {
    expect(planLinkIssues(plan({ name: 'Terminate an employee', stateRequires: ['employee:active'] }), [createEmployee], [], true))
      .toEqual([{ kind: 'nothing-provides', testName: 'Terminate an employee', label: 'employee:active' }])
  })

  it('lists every kind with its test and label, in the order the message lists them', () => {
    const savedA: SavedProvider = { name: 'Make the employee active', type: 'test', stateId: 'employee:active', requires: ['employee:exists'] }
    const keptA: KeptSavedTest = { name: 'Make the employee active', stateId: 'employee:active', requires: ['employee:exists'] }
    const sent = plan(
      { name: 'Give the leave type a balance', stateId: 'leave-type-with-balance', stateRequires: ['Leave:Pending'] },
      { name: 'Make the employee active', stateId: 'employee:enabled', stateRequires: ['leave:pending'] },
      { name: 'Add an employee for other tests', stateId: 'employee:exists' },
      { name: 'Add a worker', stateId: 'employee:exists' },
      { name: 'Approve leave', stateId: 'leave:approved', stateRequires: ['leave:approved'] },
    )
    const issues = planLinkIssues(sent, [createEmployee, savedA], [keptA], true)
    expect(issues).toEqual([
      { kind: 'provides-form', testName: 'Give the leave type a balance', label: 'leave-type-with-balance' },
      { kind: 'requires-form', testName: 'Give the leave type a balance', label: 'Leave:Pending' },
      { kind: 'saved-label-kept', testName: 'Make the employee active', label: 'employee:enabled', savedLabel: 'employee:active' },
      { kind: 'saved-requires-kept', testName: 'Make the employee active', savedRequires: ['employee:exists'] },
      { kind: 'second-provider', label: 'employee:exists', testNames: ['Add an employee for other tests', 'Add a worker'] },
      { kind: 'saved-provider', testName: 'Add an employee for other tests', label: 'employee:exists', savedName: 'Create an employee' },
      { kind: 'saved-provider', testName: 'Add a worker', label: 'employee:exists', savedName: 'Create an employee' },
      { kind: 'requires-itself', testName: 'Approve leave', label: 'leave:approved' },
    ])
    // The message is these issues, one line each, in the same order and
    // in the words the planner got before the check was split.
    const form = 'Use lowercase words with hyphens and one colon, in the entity:state form, like employee:active.'
    expect(linkProblems(sent, [createEmployee, savedA], [keptA])).toBe(HEAD + [
      `- "Give the leave type a balance": the Provides label "leave-type-with-balance" is not in the entity:state form. ${form}`,
      `- "Give the leave type a balance": the Requires label "Leave:Pending" is not in the entity:state form. ${form}`,
      `- "Make the employee active" is a saved test that provides "employee:active", and sending it again can't change that. Keep "employee:active", or give "employee:enabled" to a new test.`,
      `- "Make the employee active" is a saved test that requires "employee:exists", and sending it again can't change that. Keep its Requires as they are, or plan the change as a new test.`,
      '- Only one test can provide "employee:exists", but "Add an employee for other tests", "Add a worker" all do. Keep one, and have the others require it.',
      '- "Add an employee for other tests": the saved test "Create an employee" already provides "employee:exists". Require "employee:exists" instead of providing it again.',
      '- "Add a worker": the saved test "Create an employee" already provides "employee:exists". Require "employee:exists" instead of providing it again.',
      '- "Approve leave" requires "leave:approved", which it provides itself. A test can\'t need the state it makes.',
    ].join('\n'))
  })

  it('names each test and label of a loop, saved tests included', () => {
    const saved: SavedProvider = { name: 'Create an employee', type: 'test', stateId: 'employee:exists', requires: ['employee:active'] }
    const issues = planLinkIssues(plan({ name: 'Make the employee active', stateId: 'employee:active', stateRequires: ['employee:exists'] }), [saved], [], true)
    expect(issues).toHaveLength(1)
    expect(issues[0].kind).toBe('loop')
    expect(issues[0].kind === 'loop' && issues[0].loop).toEqual(expect.arrayContaining([
      { testName: 'Create an employee', label: 'employee:exists' },
      { testName: 'Make the employee active', label: 'employee:active' },
    ]))
  })

  it('names only the labeled tests when prerequisite tests are turned off', () => {
    expect(planLinkIssues(plan(
      { name: 'Terminate an employee', stateRequires: ['employee:active'] },
      { name: 'Search employees' },
    ), [], [], false)).toEqual([{ kind: 'prerequisites-off', testName: 'Terminate an employee' }])
  })
})
