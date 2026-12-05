/**
 * The generator's prompt for a test reading a Test Data Set the tester
 * picked: each field shows the Set's real first-row value to explore with,
 * a secret field shows how to have it typed and no value, and a file field
 * says how to get the Set's file.
 */
import { describe, expect, it } from 'vitest'
import { buildGeneratorUserPrompt } from '@server/application/agents/prompts/generator.js'
import { fieldsReadingPickedSet } from '@server/application/agents/pickedTestDataSets.js'

const SECRET = 'Portal-Pa55-xyz'

const set = {
  columns: [
    { name: 'applicant_name', type: 'string' as const, sensitive: false, system: false },
    { name: 'portal_password', type: 'string' as const, sensitive: true, system: false },
    { name: 'budget_file', type: 'file' as const, sensitive: false, system: false },
  ],
  rows: [{ id: 'r1', consumed: false, values: { applicant_name: 'Casey Morgan Labs', portal_password: SECRET } }],
}

/** The same Set made from a form schema, named by `--` paths. */
const fromForm = {
  ...set,
  columns: set.columns.map((c) => ({ ...c, formField: { path: c.name, pageId: `applicant--${c.name}` } })),
}

function prompt(source: typeof set | typeof fromForm = set) {
  const plannedDataFields = fieldsReadingPickedSet(
    [
      { key: 'applicantName', column: 'applicant_name', value: 'Invented Corp', source: 'fill' as const },
      { key: 'password', column: 'portal_password', source: 'fill' as const },
      { key: 'budget', column: 'budget_file', kind: 'file' as const, source: 'fill' as const },
    ],
    source,
  )
  return buildGeneratorUserPrompt({
    appName: 'app',
    baseUrl: 'https://example.test',
    projectName: 'Chromium',
    hints: [],
    verifiedExamples: [],
    testCase: {
      name: 'Create an SF-424 application',
      file: 'sf424.spec.ts',
      mcpSteps: [{ perform: 'Fill in the applicant', expect: [] }],
      dataTestCaseId: 'tc-1',
      plannedDataFields,
      pickedSet: { id: 'set-sf424', name: 'SF-424 application' },
    },
  })
}

describe('generator prompt for a test reading a picked Set', () => {
  it('explores with the Set\'s first-row value, not the planner\'s guess', () => {
    const out = prompt()
    expect(out).toContain('It comes from the Test Data Set "SF-424 application" the tester picked: while you explore, use exactly "Casey Morgan Labs"')
    expect(out).not.toContain('Invented Corp')
  })

  it('tells the agent to have a secret typed, and never shows it', () => {
    const out = prompt()
    expect(out).toContain('fill_from_test_data({ testDataSetId: "set-sf424", column: "portal_password", selector })')
    expect(out).not.toContain(SECRET)
  })

  it('tells the agent to get the Set\'s file for a file field', () => {
    expect(prompt()).toContain('call `make_sample_file` with `field: "budget"` to get the file from the Test Data Set "SF-424 application"')
  })

  it('on a test planned for one answer, shows each field\'s id and the answer that opens it, without a picked Set', () => {
    const out = buildGeneratorUserPrompt({
      appName: 'app',
      baseUrl: 'https://example.test',
      projectName: 'Chromium',
      hints: [],
      verifiedExamples: [],
      testCase: {
        name: 'Submit the SF-424 when Country is USA',
        file: 'sf424-usa.spec.ts',
        mcpSteps: [{ perform: 'Set Country to USA: UNITED STATES, then fill State and Zip', expect: [] }],
        dataTestCaseId: 'tc-2',
        plannedDataFields: [
          { key: 'country', value: 'USA: UNITED STATES', source: 'fill', pageId: 'applicant--country' },
          { key: 'state', value: 'WA: Washington', source: 'fill', pageId: 'applicant--state', opensWhen: 'when Country is USA: UNITED STATES' },
        ],
      },
    })
    expect(out).toContain('`data.country` — you type this in (seeded with "USA: UNITED STATES") On the page, its field\'s id is "applicant--country"')
    expect(out).toContain('This field appears only when Country is USA: UNITED STATES: give that answer first, as the plan\'s steps say.')
    expect(out.match(/This field appears only/g)).toHaveLength(1)
  })

  it('names each field\'s id on the page for a Set made from a form schema, and none otherwise', () => {
    const out = prompt(fromForm)
    for (const id of ['applicant--applicant_name', 'applicant--portal_password', 'applicant--budget_file']) {
      expect(out).toContain(`On the page, its field's id is "${id}": find the field by that id, name or test id attribute rather than by its label.`)
    }
    expect(prompt()).not.toContain("On the page, its field's id")
  })

  it("on a Set of rows the form should refuse, checks the refusal at each row's own field", () => {
    const out = buildGeneratorUserPrompt({
      appName: 'app',
      baseUrl: 'https://example.test',
      projectName: 'Chromium',
      hints: [],
      verifiedExamples: [],
      testCase: {
        name: 'Refuse a form that breaks a rule',
        file: 'sf424-refused.spec.ts',
        mcpSteps: [{ perform: 'Fill in the form and submit it', expect: [] }],
        dataTestCaseId: 'tc-2',
        plannedDataFields: fieldsReadingPickedSet([{ key: 'applicantName', column: 'applicant_name', source: 'fill' as const }], set),
        pickedSet: { id: 'set-refused', name: 'SF-424: should be refused', refused: true },
      },
    })
    expect(out).toContain('## Checking that the form refuses each row')
    expect(out).toContain('This test reads "SF-424: should be refused", a Test Data Set of rows the form should refuse.')
    expect(out).toContain("`await expect(page.locator(`[id=\"${data['$refusedField']}\"]`)).toHaveAttribute('aria-invalid', 'true')`")
    expect(out).toContain("A row without `data['$refusedField']` was added by the tester")
    expect(prompt()).not.toContain('Checking that the form refuses each row')
  })
})
