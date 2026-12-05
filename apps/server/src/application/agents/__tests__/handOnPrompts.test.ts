/**
 * What the planner and the generator are told about values handed on
 * between tests (ADR 0041): how to declare a `from` and a `handOn` field,
 * which keys saved prerequisite tests declare, which prerequisite test a
 * value comes from, and how to write a hand-on step.
 */
import { describe, it, expect, beforeAll } from 'vitest'
import { buildPlannerSystemPrompt, buildPlannerUserPrompt } from '@server/application/agents/prompts/planner.js'
import { buildGeneratorSystemPrompt, buildGeneratorUserPrompt } from '@server/application/agents/prompts/generator.js'

describe('the planner', () => {
  let system = ''
  beforeAll(async () => {
    system = (await buildPlannerSystemPrompt(undefined, 'Chromium')).body
  })

  it('is told how to take a value from a prerequisite test, and how to hand one on', () => {
    expect(system).toContain('## Using what a prerequisite test made')
    expect(system).toContain('give the field \`from: { "stateId": "<label>", "key": "<field key>" }\`')
    expect(system).toContain('declare it on that test with \`source: "handOn"\` and no \`value\`')
    expect(system).toContain('Name the test that first types in or hands on the value, never a field that itself has a \`from\`')
  })

  it('sees the keys a saved prerequisite test declares, but not ones a from can\'t name', () => {
    const prompt = buildPlannerUserPrompt({
      appName: 'TestApp', baseUrl: 'https://example.com', projectName: 'Chromium', maxTestCases: 3, planPrerequisiteTests: true,
      providers: [{
        stateId: 'employee:exists', name: 'Create an employee', requires: [],
        fields: [
          { key: 'employeeFirstName', source: 'fill', kind: 'text', hasFrom: false },
          { key: 'employeeId', source: 'handOn', kind: 'text', hasFrom: false },
          { key: 'photo', source: 'fill', kind: 'file', hasFrom: false },
          { key: 'managerName', source: 'fill', kind: 'text', hasFrom: true },
        ],
      }],
    })
    expect(prompt).toContain('- Provides `employee:exists` · "Create an employee" · keys `employeeFirstName`, `employeeId` (handed on)')
    expect(prompt).not.toContain('`photo`')
    expect(prompt).not.toContain('`managerName`')
  })
})

describe('the generator', () => {
  const base = {
    appName: 'app', baseUrl: 'https://example.test', projectName: 'Chromium', hints: [], verifiedExamples: [],
  }

  it('is told which prerequisite test a value comes from, and to read it from data', () => {
    const prompt = buildGeneratorUserPrompt({
      ...base,
      testCase: {
        name: 'Terminate an employee', file: 'tests/terminate.spec.ts', mcpSteps: [], dataTestCaseId: 'tc-terminate',
        plannedDataFields: [{
          key: 'employeeFirstName', source: 'fill', from: { stateId: 'employee:exists', key: 'employeeFirstName' }, fromTestName: 'Create an employee',
        }],
      },
    })
    expect(prompt).toContain("const data = await readData('tc-terminate')")
    expect(prompt).toContain('- `data.employeeFirstName` — you type this in. Its value comes from the prerequisite test "Create an employee", which runs first')
  })

  it('is told how to hand a value on, and skips readData when the test reads nothing', () => {
    const prompt = buildGeneratorUserPrompt({
      ...base,
      testCase: {
        name: 'Create an employee', file: 'tests/create.spec.ts', mcpSteps: [], dataTestCaseId: 'tc-create', stateId: 'employee:exists',
        plannedDataFields: [{ key: 'employeeId', source: 'handOn' }],
      },
    })
    expect(prompt).toContain('## Values this test hands on')
    expect(prompt).toContain('- `employeeId` — `await writeFixtureOutput("employee:exists", { employeeId: <the value you read> })`')
    expect(prompt).toContain('give the item for the step that hands a value on `handsOn: "<key>"`')
    expect(prompt).not.toContain('readData(')
  })

  it('lists a handOn field apart from the values it reads', () => {
    const prompt = buildGeneratorUserPrompt({
      ...base,
      testCase: {
        name: 'Create an employee', file: 'tests/create.spec.ts', mcpSteps: [], dataTestCaseId: 'tc-create', stateId: 'employee:exists',
        plannedDataFields: [{ key: 'employeeFirstName', source: 'fill' }, { key: 'employeeId', source: 'handOn' }],
      },
    })
    expect(prompt).toContain("const data = await readData('tc-create')")
    expect(prompt).toContain('- `data.employeeFirstName` — you type this in')
    expect(prompt).not.toContain('`data.employeeId`')
  })
})

describe('the generator on a test set up before exploring it', () => {
  const base = { appName: 'app', baseUrl: 'https://example.test', projectName: 'Chromium', hints: [], verifiedExamples: [] }
  const prompt = buildGeneratorUserPrompt({
    ...base,
    testCase: {
      name: 'Terminate an employee', file: 'tests/terminate.spec.ts', mcpSteps: [], dataTestCaseId: 'tc-terminate',
      role: 'Admin', dependencies: ['tc-signin'], setUp: true,
      availableFixtures: [{ id: 'tc-signin', file: 'tests/_fixtures/admin.spec.ts', role: 'Admin', name: 'Sign in as Admin' }],
      plannedDataFields: [{
        key: 'employeeFirstName', source: 'fill', from: { stateId: 'employee:exists', key: 'employeeFirstName' },
        fromTestName: 'Create an employee', exploreValue: 'AutoTest-x1',
      }],
    },
  } as never)

  it('is told in the system prompt that a set-up test skips its own setup call', async () => {
    const system = (await buildGeneratorSystemPrompt(undefined, 'Chromium')).body
    expect(system).toContain('to set up the page for the scenario, unless the test\'s instructions say its page is already set up.')
  })

  it('says the page is ready and asks for no setup call of its own', () => {
    expect(prompt).toContain('The page is already set up: OttoTester ran this test\'s prerequisite tests and opened its start page signed in as `Admin`.')
    expect(prompt).toContain('Do NOT call `generator_setup_page`: it would run the setup again.')
    expect(prompt).not.toContain('Start by calling `generator_setup_page')
  })

  it('gives the value the prerequisite test made, to explore with', () => {
    expect(prompt).toContain('While you explore, use "AutoTest-x1": the value that test made when this test was set up.')
  })

  it('gives an empty value as it was made, not a made-up one', () => {
    const empty = buildGeneratorUserPrompt({
      ...base,
      testCase: {
        name: 'Terminate an employee', file: 'tests/terminate.spec.ts', mcpSteps: [], dataTestCaseId: 'tc-terminate', setUp: true,
        plannedDataFields: [{
          key: 'middleName', source: 'fill', from: { stateId: 'employee:exists', key: 'middleName' },
          fromTestName: 'Create an employee', exploreValue: '',
        }],
      },
    } as never)
    expect(empty).toContain('While you explore, use "": the value that test made when this test was set up.')
  })
})
