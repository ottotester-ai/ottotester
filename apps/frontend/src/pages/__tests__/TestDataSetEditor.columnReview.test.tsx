/**
 * The "Please confirm" badge on a column a Create Tests run added to a
 * Test Data Set. The whole editor is rendered, so the badge is checked
 * where it lives: inside a column header that opens the column editor
 * when selected. Selecting the badge clears the mark and must not open
 * the editor too.
 *
 * Also the column headers of a Set made from a form schema: the field's
 * label, the Required tag, "Not in the form", the hover text, the line
 * under the Set's name, the made-up values notice, and who sees "Update
 * from form schema".
 *
 * And a Set of rows a form should refuse: the line under its name, its
 * notice, the "Should be refused for" column, the broken cell and the
 * answers a row gives first, and no "Update from form schema".
 */
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { TestDataSet } from '@/lib/api'

const apiState = vi.hoisted(() => ({
  get: vi.fn(),
  patchColumn: vi.fn(),
  addRow: vi.fn(),
}))
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    testDataSetsAPI: {
      ...actual.testDataSetsAPI,
      get: apiState.get,
      patchColumn: apiState.patchColumn,
      addRow: apiState.addRow,
    },
  }
})

const toastSpy = vi.fn()
vi.mock('@/hooks/useToast', () => ({ useToast: () => toastSpy }))
const perms: Record<string, boolean> = {}
vi.mock('@/hooks/useCanI', () => ({ useCanIWorkspace: (action: string) => perms[action] ?? false }))

const { default: TestDataSetEditor } = await import('../TestDataSetEditor')
const { ConfirmProvider } = await import('@/hooks/useConfirm')

const SET: TestDataSet = {
  _id: 'set-1',
  workspaceId: 'ws-1',
  name: 'SF-424 application',
  columns: [
    { id: 'c1', name: 'applicant_name', type: 'string', sensitive: false, system: false },
    { id: 'c2', name: 'congressional_district', type: 'string', sensitive: false, system: false, needsReview: true },
    { name: '$CONSUMED', type: 'boolean', sensitive: false, system: true },
  ],
  rows: [
    { id: 'r1', values: { applicant_name: 'Casey Morgan Labs', congressional_district: 'CA-012' }, consumed: false },
  ],
  createdBy: 'user-1',
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
}

function renderEditor(path = '/test-data/set-1') {
  render(
    <ConfirmProvider>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/test-data/:setId" element={<TestDataSetEditor />} />
        </Routes>
      </MemoryRouter>
    </ConfirmProvider>,
  )
}

const header = (name: string) => screen.getByText(name).closest('th')!
const badge = () => screen.queryByRole('button', { name: 'Please confirm' })

beforeEach(() => {
  apiState.get.mockReset().mockResolvedValue({ set: SET })
  apiState.patchColumn.mockReset().mockResolvedValue(undefined)
  apiState.addRow.mockReset().mockResolvedValue({ id: 'r2' })
  toastSpy.mockReset()
  perms['testData.write'] = true
})

describe('Test Data Set editor: Please confirm on a column header', () => {
  it('shows the badge only on the column a run added', async () => {
    renderEditor()
    await screen.findByText('congressional_district')
    expect(header('congressional_district')).toContainElement(badge())
    expect(header('applicant_name')).not.toHaveTextContent('Please confirm')
  })

  it('clears the mark when the badge is selected, without opening the column editor', async () => {
    const user = userEvent.setup()
    renderEditor()
    await screen.findByText('congressional_district')

    await user.click(badge()!)

    expect(apiState.patchColumn).toHaveBeenCalledWith('set-1', 'congressional_district', { needsReview: false })
    await waitFor(() => expect(badge()).toBeNull())
    expect(screen.queryByText('Edit column "congressional_district"')).toBeNull()
    expect(toastSpy).not.toHaveBeenCalled()
  })

  it('keeps the badge and says so when clearing fails', async () => {
    const user = userEvent.setup()
    apiState.patchColumn.mockRejectedValueOnce(new Error('Failed to update column: 500'))
    renderEditor()
    await screen.findByText('congressional_district')

    await user.click(badge()!)

    await waitFor(() => expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ title: 'Update failed', variant: 'error' })))
    expect(badge()).not.toBeNull()
  })

  it("opens the column editor from the column's name, a button the keyboard reaches", async () => {
    const user = userEvent.setup()
    renderEditor()
    await screen.findByText('congressional_district')

    await user.click(screen.getByRole('button', { name: 'congressional_district' }))

    expect(await screen.findByText('Edit column "congressional_district"')).toBeInTheDocument()
    expect(apiState.patchColumn).not.toHaveBeenCalled()
  })

  it('still opens the column editor on a click elsewhere in the header', async () => {
    const user = userEvent.setup()
    renderEditor()
    await screen.findByText('congressional_district')

    await user.click(within(header('congressional_district')).getByText('string'))

    expect(await screen.findByText('Edit column "congressional_district"')).toBeInTheDocument()
    expect(apiState.patchColumn).not.toHaveBeenCalled()
  })
})

describe('Test Data Set editor: Add row and the way back', () => {
  it('adds one row when the Add row button is pressed, not one for the button and one for the row', async () => {
    const user = userEvent.setup()
    renderEditor()
    await screen.findByText('congressional_district')

    await user.click(screen.getByRole('button', { name: /Add row/ }))

    await waitFor(() => expect(apiState.addRow).toHaveBeenCalledTimes(1))
    expect(apiState.addRow).toHaveBeenCalledWith('set-1')
  })

  it('makes the back chevron a link to the catalog', async () => {
    renderEditor()
    await screen.findByText('congressional_district')
    expect(screen.getByRole('link', { name: 'Back to Test Data catalog' }))
      .toHaveAttribute('href', expect.stringMatching(/\/test-data$/))
  })

  it("links to how a test uses its data when it was opened from that test", async () => {
    renderEditor('/test-data/set-1?test=script-9')
    await screen.findByText('congressional_district')
    expect(screen.getByRole('link', { name: 'How this test uses its data' }))
      .toHaveAttribute('href', expect.stringMatching(/\/test-data\/set-1\/bindings\/script-9$/))
  })

  it('makes "Back to catalog" a link when the Set does not load', async () => {
    apiState.get.mockRejectedValueOnce(new Error('Set not found'))
    renderEditor()
    expect(await screen.findByRole('link', { name: /Back to catalog/ }))
      .toHaveAttribute('href', expect.stringMatching(/\/test-data$/))
  })
})

const FORM_SET: TestDataSet = {
  ...SET,
  name: 'Application for Federal Assistance (SF-424)',
  variantId: 'v-local',
  applicationId: 'app-1',
  columns: [
    {
      id: 'f1',
      name: 'contact_person--first_name',
      type: 'string',
      sensitive: false,
      system: false,
      needsReview: true,
      formField: { path: 'contact_person--first_name', pageId: 'contact_person--first_name', label: 'First Name', required: 'always', maxLength: 35, madeUpCount: 1 },
    },
    {
      id: 'f2',
      name: 'revision_type',
      type: 'string',
      sensitive: false,
      system: false,
      formField: { path: 'revision_type', pageId: 'revision_type', label: 'Revision Type', required: 'someAnswers', requiredWhen: 'when Application Type is Revision', allowedValues: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I'] },
    },
    {
      id: 'f3',
      name: 'revision_other_specify',
      type: 'string',
      sensitive: false,
      system: false,
      formField: { path: 'revision_other_specify', label: 'Other Explanation', notInForm: true },
    },
    {
      id: 'f4',
      name: 'organization_name',
      type: 'string',
      sensitive: false,
      system: false,
      needsReview: true,
      formField: { path: 'organization_name', pageId: 'organization_name', label: 'Legal Name', required: 'always', format: 'email', madeUpCount: 1 },
    },
    { name: '$CONSUMED', type: 'boolean', sensitive: false, system: true },
  ],
  rows: [{ id: 'r1', values: { 'contact_person--first_name': 'Casey' }, consumed: false }],
  formSchema: { formId: '1623b310', version: '4.0', fieldIdPattern: 'doubleDash', sourceFileNames: ['sf424.json'], importedAt: '2026-11-01T00:00:00.000Z' },
}

describe('Test Data Set editor: a Set made from a form schema', () => {
  beforeEach(() => {
    apiState.get.mockResolvedValue({ set: FORM_SET })
  })

  it('shows the label, Required and Not in the form on the headers', async () => {
    renderEditor()
    await screen.findByText('First Name')
    expect(header('contact_person--first_name')).toHaveTextContent('Required')
    expect(header('contact_person--first_name')).toHaveTextContent('Please confirm')
    expect(header('revision_type')).toHaveTextContent('Revision Type')
    expect(header('revision_type')).not.toHaveTextContent('Required')
    expect(header('revision_other_specify')).toHaveTextContent('Not in the form')
    expect(header('revision_other_specify')).not.toHaveTextContent('Required')
  })

  it("says each field's id on the page and its rules on hover", async () => {
    renderEditor()
    await screen.findByText('First Name')
    expect(header('contact_person--first_name').getAttribute('title')).toBe(
      "On the page: contact_person--first_name\nRequired. Up to 35 characters.\nMade up by OttoTester. Select Please confirm once it's right.",
    )
    expect(header('revision_type').getAttribute('title')).toBe(
      'On the page: revision_type\nRequired for some answers: when Application Type is Revision.\nOne of 9 allowed values.',
    )
    expect(header('organization_name').getAttribute('title')).toContain('An email address.')
    expect(header('revision_other_specify').getAttribute('title')).toBeNull()
  })

  it('says where the Set came from and how many values were made up', async () => {
    renderEditor()
    expect(await screen.findByText('From a form schema, version 4.0 · fields named like contact_person--first_name')).toBeTruthy()
    expect(screen.getByText("OttoTester made up 2 values to fit the form's rules.")).toBeTruthy()
  })

  it('drops the notice once the made-up values are confirmed', async () => {
    apiState.get.mockResolvedValue({
      set: { ...FORM_SET, columns: FORM_SET.columns.map((c) => ({ ...c, needsReview: false })) },
    })
    renderEditor()
    await screen.findByText('First Name')
    expect(screen.queryByText(/OttoTester made up/)).toBeNull()
  })

  it('offers Update from form schema to someone who can change Test Data', async () => {
    const user = userEvent.setup()
    renderEditor()
    await user.click(await screen.findByRole('button', { name: 'Update from form schema' }))
    expect(await screen.findByText('Update this Set from a form schema')).toBeTruthy()
  })

  it("hides Update from form schema from someone who can't change Test Data", async () => {
    perms['testData.write'] = false
    renderEditor()
    await screen.findByText('First Name')
    expect(screen.queryByRole('button', { name: 'Update from form schema' })).toBeNull()
  })

  it('shows no Update from form schema on a Set not made from a form', async () => {
    apiState.get.mockResolvedValue({ set: SET })
    renderEditor()
    await screen.findByText('congressional_district')
    expect(screen.queryByRole('button', { name: 'Update from form schema' })).toBeNull()
    expect(screen.queryByText(/From a form schema/)).toBeNull()
  })
})

const MAIN_NAME = 'Application for Federal Assistance (SF-424)'
const LEFT_EMPTY = 'Submission Type (submission_type) left empty'
const BEHIND_ANSWER = 'Type of Applicant Other Explanation (applicant_type_other_specify) left empty, when Type of Applicant includes X: Other (specify)'
const NOT_A_DATE = 'Date Received (date_received) not a date'

const REFUSED_SET: TestDataSet = {
  ...SET,
  _id: 'set-1',
  name: `${MAIN_NAME}: should be refused`,
  variantId: 'v-local',
  applicationId: 'app-1',
  columns: [
    { id: 'f1', name: 'submission_type', type: 'string', sensitive: false, system: false, formField: { path: 'submission_type', label: 'Submission Type', required: 'always', allowedValues: ['Application', 'Preapplication'] } },
    { id: 'f2', name: 'applicant_type_code[0]', type: 'string', sensitive: false, system: false, formField: { path: 'applicant_type_code[0]', label: 'Type of Applicant', required: 'always' } },
    { id: 'f3', name: 'applicant_type_other_specify', type: 'string', sensitive: false, system: false, formField: { path: 'applicant_type_other_specify', label: 'Type of Applicant Other Explanation', required: 'someAnswers', maxLength: 30 } },
    { id: 'f4', name: 'date_received', type: 'date', sensitive: false, system: false, formField: { path: 'date_received', label: 'Date Received', format: 'date' } },
    { name: '$CONSUMED', type: 'boolean', sensitive: false, system: true },
  ],
  rows: [
    {
      id: 'r1',
      values: { 'applicant_type_code[0]': 'A: State Government', date_received: '2026-06-01' },
      consumed: false,
      variationKey: 'refuse::submission_type::required',
      label: LEFT_EMPTY,
      refusal: { path: 'submission_type', rule: 'required' },
    },
    {
      id: 'r2',
      values: { submission_type: 'Application', 'applicant_type_code[0]': 'X: Other (specify)', date_received: '2026-06-01' },
      consumed: false,
      variationKey: 'refuse::applicant_type_other_specify::required',
      label: BEHIND_ANSWER,
      refusal: { path: 'applicant_type_other_specify', rule: 'required', answer: [{ path: 'applicant_type_code[0]', value: 'X: Other (specify)' }] },
    },
    {
      id: 'r3',
      values: { submission_type: 'Application', 'applicant_type_code[0]': 'A: State Government', date_received: 'not a date' },
      consumed: false,
      variationKey: 'refuse::date_received::wrongFormat',
      label: NOT_A_DATE,
      refusal: { path: 'date_received', rule: 'wrongFormat' },
    },
    // A row the tester added: nothing saved says what it breaks.
    { id: 'r4', values: { submission_type: 'Typed by hand' }, consumed: false },
  ],
  refusedRowsOf: 'set-sf',
  refusedFrom: { setId: 'set-sf', name: MAIN_NAME, version: '4.0' },
}

/** A row's cell under the nth user column. Each row starts with its
 * number and its "Should be refused for" cell. */
const cellOf = (label: string, column: number) => {
  const row = screen.getByText(label).closest('tr')!
  return row.querySelectorAll('td')[2 + column] as HTMLTableCellElement
}

describe('Test Data Set editor: a Set of rows a form should refuse', () => {
  beforeEach(() => {
    apiState.get.mockResolvedValue({ set: REFUSED_SET })
  })

  it('says what the Set is and links the Set it was made from', async () => {
    renderEditor()
    const link = await screen.findByRole('link', { name: MAIN_NAME })
    expect(link.getAttribute('href')).toMatch(/\/test-data\/set-sf$/)
    expect(link.closest('span')!.textContent).toBe(`Rows the form should refuse, made from ${MAIN_NAME}, version 4.0`)
  })

  it('says what its rows are for, in place of the input variations nudge', async () => {
    renderEditor()
    const lead = await screen.findByText('Each row breaks one rule of the form, and a test should see the form refuse it.')
    expect(lead.parentElement!.textContent).toBe(
      `Each row breaks one rule of the form, and a test should see the form refuse it. The red cell is the one it breaks; the rest is the first row of ${MAIN_NAME}. These rows are made again when that Set is updated to a newer version of the form. Rows you add are kept.`,
    )
    expect(screen.queryByText(/input variations/)).toBeNull()
  })

  it('heads the label column "Should be refused for" and shows each row\'s label', async () => {
    renderEditor()
    expect((await screen.findByText('Should be refused for')).tagName).toBe('TH')
    expect(screen.queryByText('Covers')).toBeNull()
    expect(screen.getByText(LEFT_EMPTY)).toBeTruthy()
    expect(screen.getByText(BEHIND_ANSWER)).toBeTruthy()
  })

  it('marks the cell each row breaks in red, and the answer it gives first', async () => {
    renderEditor()
    await screen.findByText(LEFT_EMPTY)

    const broken = cellOf(LEFT_EMPTY, 0)
    expect(broken.getAttribute('title')).toBe('The cell this row breaks')
    expect(broken.className).toContain('ring-red-500')
    expect(cellOf(LEFT_EMPTY, 1).getAttribute('title')).toBeNull()

    expect(cellOf(BEHIND_ANSWER, 2).getAttribute('title')).toBe('The cell this row breaks')
    const setup = cellOf(BEHIND_ANSWER, 1)
    expect(setup.getAttribute('title')).toBe('The answer this row gives first, so its field appears')
    expect(setup.className).toContain('bg-primary/10')
    expect(cellOf(BEHIND_ANSWER, 0).getAttribute('title')).toBeNull()

    // A date the row breaks still shows what it holds.
    const date = cellOf(NOT_A_DATE, 3).querySelector('input')!
    expect(date.type).toBe('text')
    expect(date.value).toBe('not a date')

    // A row the tester added has no marks.
    const added = screen.getByDisplayValue('Typed by hand').closest('tr')!
    expect(added.querySelector('td[title]')).toBeNull()
  })

  it('has no Update from form schema, even with a form recorded on it', async () => {
    apiState.get.mockResolvedValue({
      set: { ...REFUSED_SET, formSchema: { version: '4.0', fieldIdPattern: 'none', sourceFileNames: ['sf424.json'], importedAt: '2026-11-01T00:00:00.000Z' } },
    })
    renderEditor()
    await screen.findByText(LEFT_EMPTY)
    expect(screen.queryByRole('button', { name: 'Update from form schema' })).toBeNull()
  })

  it('names no Set when the one it was made from is gone', async () => {
    apiState.get.mockResolvedValue({ set: { ...REFUSED_SET, refusedFrom: undefined } })
    renderEditor()
    expect(await screen.findByText('Rows the form should refuse')).toBeTruthy()
    expect(screen.queryByRole('link', { name: MAIN_NAME })).toBeNull()
    expect(screen.getByText(/the rest is the first row of the Set it was made from\./)).toBeTruthy()
  })

  it('keeps the Covers heading on a Set with input variations', async () => {
    apiState.get.mockResolvedValue({
      set: { ...SET, rows: [{ ...SET.rows[0], variationKey: 'v::applicant_name::long', label: 'A long name' }] },
    })
    renderEditor()
    expect((await screen.findByText('Covers')).tagName).toBe('TH')
    expect(screen.queryByText('Should be refused for')).toBeNull()
    expect(screen.getByText(/input variations/)).toBeTruthy()
  })
})
