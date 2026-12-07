/**
 * The form schema dialog, in both of its modes. Import mode (the Data
 * Sets tab): what each file will become, the button that counts only
 * what will happen, a refused file left out, and what is sent on save.
 * Update mode (a Set's page): the new, gone and changed fields, a
 * different form, and a refusal from the server.
 *
 * Both modes: "Also make a Set of rows the form should refuse", what each
 * form's line says about that second Set, the notes on rules that get no
 * row, and what is sent and said after a save.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FormSchemaPreview, FormSchemaPreviewForm, RowsToRefusePreview, TestDataSet } from '@/lib/api'

const api = vi.hoisted(() => ({ preview: vi.fn(), importSchemas: vi.fn() }))
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    testDataSetsAPI: {
      ...actual.testDataSetsAPI,
      previewFormSchemas: api.preview,
      importFormSchemas: api.importSchemas,
    },
  }
})
const toast = vi.fn()
vi.mock('@/hooks/useToast', () => ({ useToast: () => toast }))

const { TestDataFormSchemaDialog } = await import('../TestDataFormSchemaDialog')

function form(over: Partial<FormSchemaPreviewForm> = {}): FormSchemaPreviewForm {
  return {
    fileIndex: 0,
    fileName: 'json_schema.json',
    foundInside: false,
    suggestedSetName: 'json_schema',
    fieldCount: 1,
    requiredCount: 0,
    exampleRowCount: 0,
    madeUpCount: 0,
    lists: [],
    blankFields: [],
    untypedFields: [],
    action: 'create',
    ...over,
  }
}

function preview(over: Partial<FormSchemaPreview> = {}): FormSchemaPreview {
  return { forms: [], refused: [], supporting: [], ...over }
}

const SF424 = form({
  fileName: 'sf424-api.json',
  foundInside: true,
  formId: '1623b310-aaaa-bbbb-cccc-000000000000',
  formName: 'Application for Federal Assistance (SF-424)',
  version: '4.0',
  suggestedSetName: 'Application for Federal Assistance (SF-424)',
  fieldCount: 71,
  requiredCount: 32,
  exampleRowCount: 0,
  madeUpCount: 30,
})

const KEY_CONTACTS = form({
  fileIndex: 1,
  fieldCount: 20,
  requiredCount: 9,
  exampleRowCount: 1,
  lists: [{ column: 'key_contacts', maxItems: 4 }],
})

const NARRATIVE = form({
  fileIndex: 2,
  formName: 'Project Narrative Attachment',
  suggestedSetName: 'Project Narrative Attachment',
  fieldCount: 1,
  exampleRowCount: 2,
  blankFields: [{ column: 'attachments[0]', kind: 'appAssignedId' }],
})

function jsonFile(name: string) {
  return new File(['{"type":"object"}'], name, { type: 'application/json' })
}

function chooseFiles(names: string[], input?: HTMLInputElement) {
  const target = input ?? (document.querySelector('input[type="file"]') as HTMLInputElement)
  fireEvent.change(target, { target: { files: names.map(jsonFile) } })
}

const onDone = vi.fn()
const onOpenChange = vi.fn()

function renderImport() {
  return render(
    <TestDataFormSchemaDialog
      mode="import"
      open
      onOpenChange={onOpenChange}
      variantId="v-local"
      applicationId="app-1"
      variantName="Local"
      onDone={onDone}
    />,
  )
}

const mainButton = () => screen.getByRole('button', { name: /^(Make|Update)/ })

beforeEach(() => {
  api.importSchemas.mockResolvedValue({ made: [], updated: [], failed: [], refused: [] })
})

afterEach(() => {
  vi.clearAllMocks()
})

describe('making Sets from form schemas', () => {
  it('keeps Make Sets off until a file is read', () => {
    renderImport()
    expect(screen.getByText('Make Test Data from form schemas')).toBeTruthy()
    expect(screen.getByText('One Set per form. You can add several at once.')).toBeTruthy()
    expect(mainButton().textContent).toBe('Make Sets')
    expect(mainButton()).toHaveProperty('disabled', true)
    expect(screen.getByRole('combobox', { name: 'How the page names each field' }).textContent).toContain('Let OttoTester find each field')
  })

  it('says what each of three schemas will become, in the words of the mockup', async () => {
    api.preview.mockResolvedValue(preview({ forms: [SF424, KEY_CONTACTS, NARRATIVE] }))
    renderImport()
    chooseFiles(['sf424-api.json', 'json_schema.json', 'json_schema.json'])

    expect(await screen.findByText('71 fields, 32 always required, no example rows. 30 values will be made up for you to confirm.')).toBeTruthy()
    expect(screen.getByText('20 fields, 9 always required, 1 example row. Nothing to make up.')).toBeTruthy()
    expect(screen.getByText('1 field, 2 example rows.')).toBeTruthy()
    expect(screen.getByText('sf424-api.json · read from inside an API response · version 4.0')).toBeTruthy()
    expect(screen.getByText('json_schema.json · no title or version in the file, so the name was typed here')).toBeTruthy()
    expect(screen.getByText('json_schema.json')).toBeTruthy()
    expect(screen.getByText('key_contacts is a list of up to 4. Only the first gets columns.')).toBeTruthy()
    expect(screen.getByText('attachments[0] holds an id the app gives an uploaded file. Its cells stay blank, so a test uploads its own file.')).toBeTruthy()
    expect(screen.getAllByText('New Set')).toHaveLength(3)
    expect(mainButton().textContent).toBe('Make 3 Sets')

    const files = api.preview.mock.calls[0][0]
    expect(files).toMatchObject({ variantId: 'v-local', applicationId: 'app-1' })
    expect(files.files.map((f: { name: string }) => f.name)).toEqual(['sf424-api.json', 'json_schema.json', 'json_schema.json'])
    expect(files.files[0].text).toBe('{"type":"object"}')
  })

  it('sends the typed names and the naming choice, then says what was made', async () => {
    const user = userEvent.setup()
    api.preview.mockResolvedValue(preview({ forms: [SF424, KEY_CONTACTS, NARRATIVE] }))
    api.importSchemas.mockResolvedValue({
      made: [
        { fileIndex: 0, setId: 's1', name: 'SF-424', madeUpCount: 30 },
        { fileIndex: 1, setId: 's2', name: 'Key Contacts', madeUpCount: 0 },
        { fileIndex: 2, setId: 's3', name: 'Project Narrative Attachment', madeUpCount: 0 },
      ],
      updated: [],
      failed: [],
      refused: [],
    })
    renderImport()
    chooseFiles(['sf424-api.json', 'json_schema.json', 'json_schema.json'])
    const name = await screen.findByDisplayValue('json_schema')
    await user.clear(name)
    await user.type(name, 'Key Contacts')

    await user.click(screen.getByRole('combobox', { name: 'How the page names each field' }))
    const option = within(screen.getByRole('listbox')).getByRole('option', { name: /Field path joined with --/ })
    expect(option.textContent).toContain('contact_person--first_name')
    await user.click(option)

    await user.click(mainButton())

    await waitFor(() => expect(api.importSchemas).toHaveBeenCalledTimes(1))
    expect(api.importSchemas.mock.calls[0][0]).toMatchObject({
      variantId: 'v-local',
      applicationId: 'app-1',
      fieldIdPattern: 'doubleDash',
      names: { 0: 'Application for Federal Assistance (SF-424)', 1: 'Key Contacts', 2: 'Project Narrative Attachment' },
      expected: {},
    })
    expect(toast).toHaveBeenCalledWith({
      title: 'Made 3 Sets from form schemas',
      description: 'Check the values marked Please confirm before a run uses them.',
      variant: 'success',
    })
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(onDone).toHaveBeenCalled()
  })

  it('counts a new Set and an update, and leaves the files it can\'t use out', async () => {
    const user = userEvent.setup()
    const update = form({
      ...SF424,
      version: '4.1',
      action: 'update',
      target: { setId: 'set-sf', setName: 'Application for Federal Assistance (SF-424)', version: '4.0', updatedAt: '2026-11-20T15:12:00.000Z', fieldIdPattern: 'doubleDash' },
      changes: { newFields: [{ column: 'a', filled: 'blank' }, { column: 'b', filled: 'blank' }], goneFields: ['c'], changedRules: [] },
    })
    api.preview.mockResolvedValue(preview({
      forms: [update, { ...KEY_CONTACTS, fileIndex: 3, lists: [] }],
      refused: [
        { fileIndex: 1, fileName: 'budget.json', reason: "The field amount can be a number or text. OttoTester can't tell which column type to give it, so this file will be left out." },
        { fileIndex: 2, fileName: 'contacts.json', reason: 'Two fields would get the same column name, contact--email. This file will be left out.' },
      ],
    }))
    api.importSchemas.mockResolvedValue({
      made: [{ fileIndex: 3, setId: 's2', name: 'json_schema', madeUpCount: 0 }],
      updated: [{ fileIndex: 0, setId: 'set-sf', name: 'SF-424', version: '4.1', added: 2, gone: 1 }],
      failed: [],
      refused: [],
    })
    renderImport()
    chooseFiles(['sf424-api.json', 'budget.json', 'contacts.json', 'json_schema.json'])

    expect(await screen.findByText('Updates its Set')).toBeTruthy()
    expect(screen.getAllByText("Can't use")).toHaveLength(2)
    expect(screen.getByText(/The field amount can be a number or text/)).toBeTruthy()
    expect(screen.getByText('sf424-api.json · read from inside an API response · form id 1623b310… · version 4.0 → 4.1')).toBeTruthy()
    expect(screen.getByText('Local already has a Set for this form id. 2 new fields become columns, and 1 field is gone from the form. Values you edited are kept.')).toBeTruthy()
    expect(screen.getByText('An existing Set keeps the choice it was made with.')).toBeTruthy()
    expect(mainButton().textContent).toBe('Make 1 Set, update 1')

    await user.click(mainButton())

    await waitFor(() => expect(api.importSchemas).toHaveBeenCalledTimes(1))
    expect(api.importSchemas.mock.calls[0][0]).toMatchObject({
      names: { 3: 'json_schema' },
      expected: { 'set-sf': '2026-11-20T15:12:00.000Z' },
    })
    expect(toast).toHaveBeenCalledWith({ title: 'Made 1 Set and updated 1 from form schemas', description: undefined, variant: 'success' })
  })

  it('names only updates on the button when every file updates a Set', async () => {
    const target = { setId: 'x', setName: 'X', updatedAt: '2026-11-20T00:00:00.000Z', fieldIdPattern: 'none' as const }
    api.preview.mockResolvedValue(preview({
      forms: [
        form({ action: 'update', target, changes: { newFields: [], goneFields: [], changedRules: [] } }),
        form({ fileIndex: 1, action: 'update', target: { ...target, setId: 'y' }, changes: { newFields: [], goneFields: [], changedRules: [] } }),
      ],
    }))
    renderImport()
    chooseFiles(['a.json', 'b.json'])
    await waitFor(() => expect(mainButton().textContent).toBe('Update 2 Sets'))
  })

  it("shows an update that can't be saved as left out, and doesn't count it", async () => {
    const user = userEvent.setup()
    api.preview.mockResolvedValue(preview({
      forms: [
        form({
          action: 'update',
          target: { setId: 'set-sf', setName: 'SF-424', updatedAt: '2026-11-20T00:00:00.000Z', fieldIdPattern: 'none' },
          problem: "This Set can't be updated: date_received is now a date, and some of its values aren't dates.",
        }),
        form({ fileIndex: 1, suggestedSetName: 'Key Contacts' }),
      ],
    }))
    api.importSchemas.mockResolvedValue({
      made: [{ fileIndex: 1, setId: 's2', name: 'Key Contacts', madeUpCount: 0 }],
      updated: [],
      failed: [{ fileIndex: 0, fileName: 'json_schema.json', message: 'Nothing was updated: this Set changed since you opened the preview.' }],
      refused: [],
    })
    renderImport()
    chooseFiles(['a.json', 'b.json'])

    expect(await screen.findByText(/date_received is now a date/)).toBeTruthy()
    expect(screen.getByText("Can't use")).toBeTruthy()
    expect(mainButton().textContent).toBe('Make 1 Set')
    await user.click(mainButton())

    await waitFor(() => expect(api.importSchemas).toHaveBeenCalledTimes(1))
    expect(api.importSchemas.mock.calls[0][0].expected).toEqual({})
    // The left-out file's refusal isn't repeated as a failure.
    expect(toast).toHaveBeenCalledTimes(1)
    expect(toast).toHaveBeenCalledWith({ title: 'Made 1 Set from a form schema', description: undefined, variant: 'success' })
  })

  it('reads the whole list again when more files are added, and says a failed file', async () => {
    const user = userEvent.setup()
    api.preview
      .mockResolvedValueOnce(preview({ forms: [form({ suggestedSetName: 'First' })] }))
      .mockResolvedValueOnce(preview({ forms: [form({ suggestedSetName: 'First' }), form({ fileIndex: 1, suggestedSetName: 'Second' })] }))
    api.importSchemas.mockResolvedValue({
      made: [{ fileIndex: 0, setId: 's1', name: 'First', madeUpCount: 0 }],
      updated: [],
      failed: [{ fileIndex: 1, fileName: 'b.json', message: 'Nothing was saved for this file: this variant got a Set for this form since you opened the preview.' }],
      refused: [],
    })
    renderImport()
    chooseFiles(['a.json'])
    await screen.findByDisplayValue('First')
    // Add more files is a real button now; its picker input sits right
    // after it, and is the only file input left once a file is chosen.
    const moreButton = screen.getByRole('button', { name: 'Add more files' })
    const more = moreButton.nextElementSibling as HTMLInputElement
    expect(more).toHaveAttribute('type', 'file')
    expect(document.querySelectorAll('input[type="file"]')).toHaveLength(1)
    chooseFiles(['b.json'], more)

    await screen.findByDisplayValue('Second')
    expect(api.preview.mock.calls[1][0].files.map((f: { name: string }) => f.name)).toEqual(['a.json', 'b.json'])
    expect(mainButton().textContent).toBe('Make 2 Sets')

    await user.click(mainButton())
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(2))
    expect(toast).toHaveBeenCalledWith({
      title: 'b.json',
      description: 'Nothing was saved for this file: this variant got a Set for this form since you opened the preview.',
      variant: 'error',
    })
  })
})

const SET: TestDataSet = {
  _id: 'set-sf',
  workspaceId: 'ws-1',
  variantId: 'v-local',
  applicationId: 'app-1',
  name: 'Application for Federal Assistance (SF-424)',
  columns: [
    { id: 'c1', name: 'submission_type', type: 'string', sensitive: false, system: false, formField: { path: 'submission_type', pageId: 'submission_type' } },
    { id: 'c2', name: 'contact_person--first_name', type: 'string', sensitive: false, system: false, formField: { path: 'contact_person--first_name', pageId: 'contact_person--first_name' } },
  ],
  rows: [],
  formSchema: { formId: '1623b310', version: '4.0', fieldIdPattern: 'doubleDash', sourceFileNames: ['sf424.json'], importedAt: '2026-11-20T15:12:00.000Z' },
  createdBy: 'user-1',
  createdAt: '2026-11-20T15:12:00.000Z',
  updatedAt: '2026-11-20T15:12:00.000Z',
}

const UPDATE = form({
  fileName: 'sf424.json',
  formId: '1623b310',
  version: '4.1',
  action: 'update',
  target: { setId: 'set-sf', setName: SET.name, version: '4.0', updatedAt: SET.updatedAt, fieldIdPattern: 'doubleDash' },
  changes: {
    newFields: [
      { column: 'applicant--zip_plus4', required: 'always', filled: 'madeUp' },
      { column: 'project--duration_months', filled: 'blank' },
    ],
    goneFields: ['revision_other_specify'],
    changedRules: [{ column: 'applicant_id', changes: ['Now up to 40 characters, was 30.'] }],
  },
})

function renderUpdate(set: TestDataSet = SET) {
  return render(
    <TestDataFormSchemaDialog mode="update" open onOpenChange={onOpenChange} set={set} onDone={onDone} />,
  )
}

describe('updating a Set from a newer form schema', () => {
  it('lists the new, gone and changed fields, then updates and says what changed', async () => {
    const user = userEvent.setup()
    api.preview.mockResolvedValue(preview({ forms: [UPDATE] }))
    api.importSchemas.mockResolvedValue({
      made: [],
      updated: [{ fileIndex: 0, setId: 'set-sf', name: SET.name, version: '4.1', added: 2, gone: 1 }],
      failed: [],
      refused: [],
    })
    renderUpdate()
    expect(screen.getByText('Update this Set from a form schema')).toBeTruthy()
    chooseFiles(['sf424.json'])

    expect(await screen.findByText('New fields (2)')).toBeTruthy()
    expect(api.preview.mock.calls[0][0]).toMatchObject({ variantId: 'v-local', applicationId: 'app-1', setId: 'set-sf' })
    expect(screen.getByText('Version 4.0 → 4.1')).toBeTruthy()
    expect(screen.getByText('sf424.json')).toBeTruthy()
    expect(screen.getByText('Required. Gets a made-up value, marked Please confirm.')).toBeTruthy()
    expect(screen.getByText('Optional. Stays blank.')).toBeTruthy()
    expect(screen.getByText('No longer in the form (1)')).toBeTruthy()
    expect(screen.getByText('Its column stays, marked "Not in the form", so tests that read it keep working. Delete it once no test needs it.')).toBeTruthy()
    expect(screen.getByText('Rules changed (1)')).toBeTruthy()
    expect(screen.getByText('Now up to 40 characters, was 30.')).toBeTruthy()
    expect(screen.getByText('Values you edited are kept. Fields named the same way as before: contact_person--first_name.')).toBeTruthy()

    await user.click(screen.getByRole('button', { name: 'Update' }))

    await waitFor(() => expect(api.importSchemas).toHaveBeenCalledTimes(1))
    expect(api.importSchemas.mock.calls[0][0]).toMatchObject({
      variantId: 'v-local',
      applicationId: 'app-1',
      setId: 'set-sf',
      fieldIdPattern: 'doubleDash',
      names: {},
      expected: { 'set-sf': SET.updatedAt },
    })
    expect(toast).toHaveBeenCalledWith({
      title: 'Updated to version 4.1',
      description: 'Added 2 columns, and 1 is no longer in the form. Values you edited were kept.',
      variant: 'success',
    })
    expect(onDone).toHaveBeenCalled()
  })

  it('hides an empty list, and says the labels still find the fields', async () => {
    api.preview.mockResolvedValue(preview({
      forms: [{ ...UPDATE, changes: { newFields: [], goneFields: ['revision_other_specify'], changedRules: [] } }],
    }))
    renderUpdate({ ...SET, formSchema: { ...SET.formSchema!, fieldIdPattern: 'none' } })
    chooseFiles(['sf424.json'])

    expect(await screen.findByText('No longer in the form (1)')).toBeTruthy()
    expect(screen.queryByText(/New fields/)).toBeNull()
    expect(screen.queryByText(/Rules changed/)).toBeNull()
    expect(screen.getByText('Values you edited are kept. OttoTester still finds each field by its label.')).toBeTruthy()
  })

  it('says when the file is a different form, and offers no update', async () => {
    api.preview.mockResolvedValue(preview({
      differentForm: 'This is a different form: Key Contacts. Import it from the Data Sets tab to make its own Set.',
    }))
    renderUpdate()
    chooseFiles(['json_schema.json'])

    expect(await screen.findByText('This is a different form: Key Contacts.')).toBeTruthy()
    expect(screen.getByText('Import it from the Data Sets tab to make its own Set.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Update' })).toHaveProperty('disabled', true)
  })

  it("shows the server's refusal when the Set changed after the preview", async () => {
    const user = userEvent.setup()
    api.preview.mockResolvedValue(preview({ forms: [UPDATE] }))
    api.importSchemas.mockRejectedValue(new Error('Nothing was updated: this Set changed since you opened the preview. Open the file again to see the latest changes, then update.'))
    renderUpdate()
    chooseFiles(['sf424.json'])
    await user.click(await screen.findByRole('button', { name: 'Update' }))

    expect(await screen.findByText('Nothing was updated: this Set changed since you opened the preview.')).toBeTruthy()
    expect(screen.getByText('Open the file again to see the latest changes, then update.')).toBeTruthy()
    // The drop area is back, so the file can be opened again.
    expect(screen.getByText('choose a file')).toBeTruthy()
    expect(toast).not.toHaveBeenCalled()
    expect(onDone).not.toHaveBeenCalled()
  })

  it("shows why an update can't be saved instead of the Update button", async () => {
    api.preview.mockResolvedValue(preview({
      forms: [{ ...UPDATE, changes: undefined, problem: "This Set can't be updated: date_received is now a date, and some of its values aren't dates. Fix those values, or change the column's type, then update again." }],
    }))
    renderUpdate()
    chooseFiles(['sf424.json'])

    expect(await screen.findByText("This Set can't be updated: date_received is now a date, and some of its values aren't dates.")).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Update' })).toBeNull()
  })

  it('says the version-less update in plain words', async () => {
    const user = userEvent.setup()
    api.preview.mockResolvedValue(preview({ forms: [{ ...UPDATE, version: undefined }] }))
    api.importSchemas.mockResolvedValue({
      made: [],
      updated: [{ fileIndex: 0, setId: 'set-sf', name: SET.name, added: 0, gone: 0 }],
      failed: [],
      refused: [],
    })
    renderUpdate()
    chooseFiles(['sf424.json'])
    expect(await screen.findByText('New fields (2)')).toBeTruthy()
    expect(screen.queryByText(/Version 4.0/)).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Update' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith({
      title: 'Updated from the form schema',
      description: 'Nothing changed in the form. Values you edited were kept.',
      variant: 'success',
    }))
  })
})

// ── Rows the form should refuse ───────────────────────────────

const REFUSE: RowsToRefusePreview = {
  rows: 98,
  byRule: { required: 39, notAllowed: 5, tooLong: 47, wrongFormat: 7 },
  skipped: [],
  leftOut: 0,
  limit: 200,
}

const refuseBox = () => screen.getByRole('checkbox', { name: /Also make a Set of rows the form should refuse/ })

/** An element whose whole text is `text`: the "Also makes" line has its
 * Set name in bold, so its text is split across elements. */
const lineWithText = (text: string) => screen.queryByText((_, el) => el?.tagName === 'SPAN' && el.textContent === text)

const FIRST_ROW_PROBLEM = {
  title: 'No rows to refuse were made: the first row of this Set breaks a rule.',
  detail: `Submission Type (submission_type) is "Draft", which isn't one of its allowed values. Fix that cell, then update again.`,
}

describe('making a Set of rows the form should refuse, on import', () => {
  it('starts off, says nothing about the second Set, and sends it off', async () => {
    const user = userEvent.setup()
    api.preview.mockResolvedValue(preview({ forms: [{ ...SF424, rowsToRefuse: REFUSE }] }))
    renderImport()
    expect(refuseBox()).toHaveProperty('checked', false)
    expect(screen.getByText('One row per rule the form checks, each breaking only that rule. A Create Tests run can then check that the form refuses every one.')).toBeTruthy()
    chooseFiles(['sf424-api.json'])
    await screen.findByText('71 fields, 32 always required, no example rows. 30 values will be made up for you to confirm.')

    expect(screen.queryByText(/Also makes/)).toBeNull()
    expect(mainButton().textContent).toBe('Make 1 Set')
    await user.click(mainButton())

    await waitFor(() => expect(api.importSchemas).toHaveBeenCalledTimes(1))
    expect(api.importSchemas.mock.calls[0][0]).toMatchObject({ makeRowsToRefuse: false })
  })

  it('says what the second Set holds when selected, counts it on the button, and says what was made', async () => {
    const user = userEvent.setup()
    api.preview.mockResolvedValue(preview({ forms: [{ ...SF424, rowsToRefuse: REFUSE }] }))
    api.importSchemas.mockResolvedValue({
      made: [{ fileIndex: 0, setId: 's1', name: 'SF-424', madeUpCount: 30, rowsToRefuse: { setId: 's1r', name: 'SF-424: should be refused', rows: 98 } }],
      updated: [],
      failed: [],
      refused: [],
      rowsToRefuseProblems: [],
    })
    renderImport()
    chooseFiles(['sf424-api.json'])
    const name = await screen.findByDisplayValue('Application for Federal Assistance (SF-424)')
    await user.click(refuseBox())

    expect(refuseBox()).toHaveProperty('checked', true)
    expect(lineWithText('Also makes Application for Federal Assistance (SF-424): should be refused, with 98 rows: 39 required fields left empty, 5 values off their list, 47 values one character too long, and 7 of the wrong shape.')).toBeTruthy()
    expect(mainButton().textContent).toBe('Make 2 Sets')

    // The second Set is named after the name typed for the first.
    await user.clear(name)
    await user.type(name, 'SF-424')
    expect(screen.getByText('SF-424: should be refused').tagName).toBe('B')

    await user.click(mainButton())
    await waitFor(() => expect(api.importSchemas).toHaveBeenCalledTimes(1))
    expect(api.importSchemas.mock.calls[0][0]).toMatchObject({ makeRowsToRefuse: true, names: { 0: 'SF-424' } })
    expect(toast).toHaveBeenCalledWith({
      title: 'Made 2 Sets from a form schema',
      description: 'One holds 98 rows the form should refuse. Check the values marked Please confirm before a run uses them.',
      variant: 'success',
    })
  })

  it('words the line for a few rules, each said once', async () => {
    const user = userEvent.setup()
    api.preview.mockResolvedValue(preview({
      forms: [form({ suggestedSetName: 'Key Contacts', rowsToRefuse: { ...REFUSE, rows: 3, byRule: { required: 1, notAllowed: 0, tooLong: 0, wrongFormat: 2 } } })],
    }))
    renderImport()
    chooseFiles(['json_schema.json'])
    await screen.findByDisplayValue('Key Contacts')
    await user.click(refuseBox())
    expect(lineWithText('Also makes Key Contacts: should be refused, with 3 rows: 1 required field left empty and 2 values of the wrong shape.')).toBeTruthy()
  })

  it('says which rules get no row, and why', async () => {
    const user = userEvent.setup()
    api.preview.mockResolvedValue(preview({
      forms: [form({
        suggestedSetName: 'Disclosure of Lobbying Activities (SF-LLL)',
        rowsToRefuse: {
          ...REFUSE,
          rows: 50,
          byRule: { required: 20, notAllowed: 10, tooLong: 15, wrongFormat: 5 },
          skipped: [
            { column: 'lobbying_registrant--address--street1', why: 'answerNotRecorded' },
            { column: 'lobbying_registrant--address--city', why: 'answerNotRecorded' },
            { column: 'lobbying_registrant--address--state', why: 'answerNotRecorded' },
            { column: 'lobbying_registrant--address--zip_code', why: 'answerNotRecorded' },
            { column: 'federal_action_type', why: 'breaksTwoRules' },
            { column: 'federal_action_type', why: 'breaksTwoRules' },
          ],
          leftOut: 48,
          limit: 50,
        },
      })],
    }))
    renderImport()
    chooseFiles(['sflll-api.json'])
    await screen.findByDisplayValue('Disclosure of Lobbying Activities (SF-LLL)')
    await user.click(refuseBox())

    expect(screen.getByText(`4 fields get no "left empty" row: the form doesn't say which answer makes lobbying_registrant--address--street1, lobbying_registrant--address--city and 2 more required.`)).toBeTruthy()
    expect(screen.getByText('2 rules get no row, since any value that breaks one would also break another rule of its field: federal_action_type.')).toBeTruthy()
    expect(screen.getByText("The limit is 50 rows, so 48 of the form's 98 rules get none. Always-required fields came first.")).toBeTruthy()
    expect(mainButton().textContent).toBe('Make 2 Sets')
  })

  it("says why no rows can be made when the first row breaks a rule, and doesn't count them", async () => {
    const user = userEvent.setup()
    api.preview.mockResolvedValue(preview({
      forms: [{
        ...SF424,
        rowsToRefuse: { ...REFUSE, rows: 0, byRule: { required: 0, notAllowed: 0, tooLong: 0, wrongFormat: 0 }, problem: FIRST_ROW_PROBLEM },
      }],
    }))
    renderImport()
    chooseFiles(['sf424-api.json'])
    await screen.findByDisplayValue('Application for Federal Assistance (SF-424)')
    await user.click(refuseBox())

    expect(screen.getByText(FIRST_ROW_PROBLEM.title)).toBeTruthy()
    expect(screen.getByText(FIRST_ROW_PROBLEM.detail)).toBeTruthy()
    expect(screen.queryByText(/Also makes/)).toBeNull()
    expect(mainButton().textContent).toBe('Make 1 Set')
  })

  it("says a form whose rows to refuse weren't made, though its Set was", async () => {
    const user = userEvent.setup()
    api.preview.mockResolvedValue(preview({ forms: [{ ...SF424, rowsToRefuse: REFUSE }] }))
    api.importSchemas.mockResolvedValue({
      made: [{ fileIndex: 0, setId: 's1', name: 'SF-424', madeUpCount: 0 }],
      updated: [],
      failed: [],
      refused: [],
      rowsToRefuseProblems: [{ fileIndex: 0, fileName: 'sf424-api.json', ...FIRST_ROW_PROBLEM }],
    })
    renderImport()
    chooseFiles(['sf424-api.json'])
    await screen.findByDisplayValue('Application for Federal Assistance (SF-424)')
    await user.click(refuseBox())
    await user.click(mainButton())

    await waitFor(() => expect(toast).toHaveBeenCalledTimes(2))
    expect(toast).toHaveBeenCalledWith({ title: 'Made 1 Set from a form schema', description: undefined, variant: 'success' })
    expect(toast).toHaveBeenCalledWith({
      title: 'sf424-api.json',
      description: `${FIRST_ROW_PROBLEM.title} ${FIRST_ROW_PROBLEM.detail}`,
      variant: 'error',
    })
  })
})

describe('making the rows to refuse again, on an update', () => {
  const REMADE: RowsToRefusePreview = { ...REFUSE, changes: { added: 2, removed: 1, kept: 97 } }

  it('starts selected when the Set already has rows to refuse, says how they change, and sends it', async () => {
    const user = userEvent.setup()
    api.preview.mockResolvedValue(preview({ forms: [{ ...UPDATE, hasRowsToRefuse: true, rowsToRefuse: REMADE }] }))
    api.importSchemas.mockResolvedValue({
      made: [],
      updated: [{
        fileIndex: 0, setId: 'set-sf', name: SET.name, version: '4.1', added: 2, gone: 1,
        rowsToRefuse: { setId: 'set-r', name: `${SET.name}: should be refused`, rows: 98, added: 2, removed: 1, kept: 97 },
      }],
      failed: [],
      refused: [],
    })
    renderUpdate()
    chooseFiles(['sf424.json'])

    await screen.findByText('New fields (2)')
    expect(refuseBox()).toHaveProperty('checked', true)
    expect(screen.getByText("Its rows are made again from version 4.1's rules: 2 added and 1 removed, and 97 kept with your edits. Rows you added yourself stay.")).toBeTruthy()
    // The Set already has them, so there is no "Also makes" line.
    expect(screen.queryByText(/Also makes/)).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Update' }))
    await waitFor(() => expect(api.importSchemas).toHaveBeenCalledTimes(1))
    expect(api.importSchemas.mock.calls[0][0]).toMatchObject({ setId: 'set-sf', makeRowsToRefuse: true })
    expect(toast).toHaveBeenCalledWith({
      title: 'Updated to version 4.1',
      description: 'Added 2 columns, and 1 is no longer in the form. Values you edited were kept. Its rows to refuse were made again: 2 added and 1 removed, and 97 kept.',
      variant: 'success',
    })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('leaves the rows to refuse as they are when cleared', async () => {
    const user = userEvent.setup()
    api.preview.mockResolvedValue(preview({ forms: [{ ...UPDATE, hasRowsToRefuse: true, rowsToRefuse: REMADE }] }))
    api.importSchemas.mockResolvedValue({
      made: [],
      updated: [{ fileIndex: 0, setId: 'set-sf', name: SET.name, version: '4.1', added: 2, gone: 1 }],
      failed: [],
      refused: [],
    })
    renderUpdate()
    chooseFiles(['sf424.json'])
    await screen.findByText('New fields (2)')
    await user.click(refuseBox())
    expect(refuseBox()).toHaveProperty('checked', false)

    await user.click(screen.getByRole('button', { name: 'Update' }))
    await waitFor(() => expect(api.importSchemas).toHaveBeenCalledTimes(1))
    expect(api.importSchemas.mock.calls[0][0]).toMatchObject({ makeRowsToRefuse: false })
  })

  it('starts off on a Set without rows to refuse, and says what selecting it makes', async () => {
    const user = userEvent.setup()
    api.preview.mockResolvedValue(preview({ forms: [{ ...UPDATE, hasRowsToRefuse: false, rowsToRefuse: REFUSE }] }))
    api.importSchemas.mockResolvedValue({
      made: [],
      updated: [{
        fileIndex: 0, setId: 'set-sf', name: SET.name, version: '4.1', added: 2, gone: 1,
        rowsToRefuse: { setId: 'set-r', name: `${SET.name}: should be refused`, rows: 98 },
      }],
      failed: [],
      refused: [],
    })
    renderUpdate()
    chooseFiles(['sf424.json'])
    await screen.findByText('New fields (2)')

    expect(refuseBox()).toHaveProperty('checked', false)
    expect(screen.getByText('One row per rule the form checks, each breaking only that rule. A Create Tests run can then check that the form refuses every one.')).toBeTruthy()
    await user.click(refuseBox())
    expect(lineWithText(`Also makes ${SET.name}: should be refused, with 98 rows: 39 required fields left empty, 5 values off their list, 47 values one character too long, and 7 of the wrong shape.`)).toBeTruthy()

    await user.click(screen.getByRole('button', { name: 'Update' }))
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1))
    expect(toast).toHaveBeenCalledWith({
      title: 'Updated to version 4.1',
      description: `Added 2 columns, and 1 is no longer in the form. Values you edited were kept. Also made ${SET.name}: should be refused, with 98 rows the form should refuse.`,
      variant: 'success',
    })
  })

  it("keeps the dialog open to say the rows to refuse weren't made, once the update itself is saved", async () => {
    const user = userEvent.setup()
    const detail = `${FIRST_ROW_PROBLEM.detail} The update to version 4.1 itself was saved.`
    api.preview.mockResolvedValue(preview({ forms: [{ ...UPDATE, hasRowsToRefuse: true, rowsToRefuse: REMADE }] }))
    api.importSchemas.mockResolvedValue({
      made: [],
      updated: [{ fileIndex: 0, setId: 'set-sf', name: SET.name, version: '4.1', added: 2, gone: 1 }],
      failed: [],
      refused: [],
      rowsToRefuseProblems: [{ fileIndex: 0, fileName: 'sf424.json', title: FIRST_ROW_PROBLEM.title, detail }],
    })
    renderUpdate()
    chooseFiles(['sf424.json'])
    await user.click(await screen.findByRole('button', { name: 'Update' }))

    expect(await screen.findByText(FIRST_ROW_PROBLEM.title)).toBeTruthy()
    expect(screen.getByText(detail)).toBeTruthy()
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Updated to version 4.1', variant: 'success' }))
    expect(onDone).toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalledWith(false)
  })

  it("shows no box on an update that can't be saved", async () => {
    api.preview.mockResolvedValue(preview({
      forms: [{ ...UPDATE, changes: undefined, hasRowsToRefuse: true, problem: "This Set can't be updated: date_received is now a date, and some of its values aren't dates." }],
    }))
    renderUpdate()
    chooseFiles(['sf424.json'])
    await screen.findByText(/date_received is now a date/)
    expect(screen.queryByRole('checkbox', { name: /Also make a Set of rows the form should refuse/ })).toBeNull()
  })
})
