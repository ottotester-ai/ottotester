/**
 * "Import from another variant" on the Test Data page: who sees the
 * button, which variants the dialog lists, the typed name a production
 * variant needs, the message an import ends with, and "Copied from" under
 * a copied set.
 */
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ImportTestDataResult, TestDataSetSummary } from '@/lib/api'
import type { Variant } from '@/types'

const variant = (id: string, name: string, status: Variant['status'], baseUrl: string): Variant =>
  ({ id, applicationId: 'app-1', name, status, baseUrl }) as Variant

const VARIANTS = [
  variant('v-local', 'Local', 'development', 'http://localhost:3000'),
  variant('v-dev', 'Hosted dev', 'development', 'https://dev.acme.test'),
  variant('v-prod', 'Production', 'production', 'https://acme.test'),
]

const ctx = {
  workspaceId: 'ws-1',
  selectedApp: { _id: 'app-1', id: 'app-1', name: 'Acme Shop' },
  selectedAppId: 'app-1',
  selectedVariant: VARIANTS[1],
  selectedVariantId: 'v-dev',
  variants: VARIANTS,
}
const perms: Record<string, boolean> = {}
const toast = vi.fn()
const api = vi.hoisted(() => ({ list: vi.fn(), importFrom: vi.fn() }))

vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => ctx,
  useAppContextOptional: () => ctx,
}))
vi.mock('@/hooks/useCanI', () => ({ useCanIWorkspace: (action: string) => perms[action] ?? false }))
vi.mock('@/hooks/useToast', () => ({ useToast: () => toast }))
vi.mock('@/hooks/useConfirm', () => ({ useConfirm: () => vi.fn() }))
vi.mock('@/hooks/useUserTimezone', () => ({ useUserTimezone: () => 'UTC' }))
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    testDataSetsAPI: { ...actual.testDataSetsAPI, list: api.list },
    testDataAPI: { ...actual.testDataAPI, importFrom: api.importFrom },
  }
})

const { default: TestDataSetsCatalog } = await import('../TestDataSetsCatalog')

function set(over: Partial<TestDataSetSummary> = {}): TestDataSetSummary {
  return {
    _id: 'set-1',
    name: 'Customers',
    columns: [{ name: 'email', type: 'string', sensitive: false, system: false }] as TestDataSetSummary['columns'],
    rowCount: 12,
    usedByCount: 0,
    lastModifiedBy: null,
    createdBy: 'user-1',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...over,
  }
}

function result(over: Partial<ImportTestDataResult> = {}): ImportTestDataResult {
  return { sets: [], setsFinished: 0, setCount: 0, credentials: [], credentialsSkipped: false, filesCopied: 0, filesMissing: 0, ...over }
}

function renderPage() {
  return render(<MemoryRouter><TestDataSetsCatalog /></MemoryRouter>)
}

async function openAndPick(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(await screen.findByRole('button', { name: /Import from another variant/ }))
  await user.click(screen.getByRole('combobox', { name: 'Copy from' }))
  const option = within(screen.getByRole('listbox')).getByRole('option', { name: new RegExp(name) })
  await user.click(within(option).getByRole('button'))
}

beforeEach(() => {
  perms['testData.write'] = true
  perms['credentials.write'] = true
  api.list.mockResolvedValue({ sets: [] })
})

afterEach(() => {
  vi.clearAllMocks()
})

describe('importing Test Data from another variant', () => {
  it("hides both import buttons from someone who can't change Test Data", async () => {
    perms['testData.write'] = false
    renderPage()
    await screen.findByText('No Sets for Hosted dev yet.')
    expect(screen.queryByRole('button', { name: /Import from another variant/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Import form schema/ })).toBeNull()
    expect(screen.getByRole('button', { name: /New Set/ })).toBeTruthy()
  })

  it('opens the form schema import beside the variant import', async () => {
    const user = userEvent.setup()
    renderPage()
    const button = await screen.findByRole('button', { name: /Import form schema/ })
    expect(button.nextElementSibling?.textContent).toContain('Import from another variant')
    await user.click(button)
    expect(await screen.findByText('Make Test Data from form schemas')).toBeTruthy()
  })

  it('shows "From form schema" with its version under a Set made from one', async () => {
    const importedAt = new Date().toISOString()
    api.list.mockResolvedValue({
      sets: [
        set({ name: 'SF-424', formSchema: { version: '4.0', fieldIdPattern: 'doubleDash', sourceFileNames: ['sf424.json'], importedAt } }),
        set({ _id: 'set-2', name: 'Key Contacts', formSchema: { fieldIdPattern: 'none', sourceFileNames: ['json_schema.json'], importedAt } }),
      ],
    })
    renderPage()
    expect(await screen.findByText(/^From form schema, version 4\.0 · /)).toBeTruthy()
    expect(screen.getByText(/^From form schema · /)).toBeTruthy()
    expect(screen.queryByText(/^Updated /)).toBeNull()
  })

  it('says a Set of rows to refuse is one, and names the Set and form version it was made from', async () => {
    const importedAt = new Date().toISOString()
    api.list.mockResolvedValue({
      sets: [
        set({ _id: 'set-r', name: 'Application for Federal Assistance (SF-424): should be refused', rowCount: 98, refusedRowsOf: 'set-sf' }),
        set({ _id: 'set-sf', name: 'Application for Federal Assistance (SF-424)', rowCount: 1, formSchema: { version: '4.0', fieldIdPattern: 'doubleDash', sourceFileNames: ['sf424.json'], importedAt } }),
        // Its main Set was deleted, so there is no name to give.
        set({ _id: 'set-x', name: 'Key Contacts: should be refused', refusedRowsOf: 'set-gone' }),
      ],
    })
    renderPage()
    expect(await screen.findByText('Rows the form should refuse · from Application for Federal Assistance (SF-424), version 4.0')).toBeTruthy()
    expect(screen.getByText('Rows the form should refuse')).toBeTruthy()
    // The main Set keeps its own line.
    expect(screen.getByText(/^From form schema, version 4\.0 · /)).toBeTruthy()
  })

  it('says why the button does nothing when the app has no other variant', async () => {
    const user = userEvent.setup()
    const all = ctx.variants
    ctx.variants = [VARIANTS[1]]
    try {
      renderPage()
      const button = await screen.findByRole('button', { name: /Import from another variant/ })
      expect(button.getAttribute('aria-disabled')).toBe('true')
      expect(button).toHaveProperty('disabled', false)
      await user.hover(button)
      expect((await screen.findByRole('tooltip')).textContent).toContain('Acme Shop has no other variant to import from.')
      await user.click(button)
      expect(screen.queryByRole('combobox', { name: 'Copy from' })).toBeNull()
    } finally {
      ctx.variants = all
    }
  })

  it('explains the one-variant button to a keyboard user, and Enter and Space open nothing', async () => {
    const user = userEvent.setup()
    const all = ctx.variants
    ctx.variants = [VARIANTS[1]]
    try {
      renderPage()
      const button = await screen.findByRole('button', { name: /Import from another variant/ })
      while (document.activeElement !== button) await user.tab()
      expect((await screen.findByRole('tooltip')).textContent).toContain('Acme Shop has no other variant to import from.')
      await user.keyboard('{Enter}')
      await user.keyboard(' ')
      expect(screen.queryByRole('combobox', { name: 'Copy from' })).toBeNull()
    } finally {
      ctx.variants = all
    }
  })

  it('shows no tooltip on the button when there is a variant to import from', async () => {
    const user = userEvent.setup()
    renderPage()
    const button = await screen.findByRole('button', { name: /Import from another variant/ })
    expect(button.getAttribute('aria-disabled')).toBeNull()
    await user.hover(button)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it("lists the app's other variants with their addresses, and not the one shown", async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole('button', { name: /Import from another variant/ }))
    await user.click(screen.getByRole('combobox', { name: 'Copy from' }))
    const options = within(screen.getByRole('listbox')).getAllByRole('option').map((o) => o.textContent ?? '')
    expect(options).toHaveLength(2)
    expect(options[0]).toContain('Local')
    expect(options[0]).toContain('http://localhost:3000')
    expect(options[1]).toContain('Production')
    expect(options.join(' ')).not.toContain('Hosted dev')
    expect(screen.getByRole('button', { name: 'Import' })).toHaveProperty('disabled', true)
  })

  it('says what will be copied, imports, and ends with what was copied', async () => {
    const user = userEvent.setup()
    api.importFrom.mockResolvedValue(result({
      sets: [{ sourceSetId: 's1', copySetId: 'c1', name: 'Customers', kind: 'copied', addedColumns: [] }],
      setCount: 1,
      credentials: [{ id: 'cr1', kind: 'added', copiedRoles: ['buyer'], keptRoles: ['admin'] }],
    }))
    renderPage()
    await openAndPick(user, 'Local')

    expect(screen.getByText(/Local's own Test Data Sets, with their columns, rows and uploaded files/)).toBeTruthy()
    expect(screen.getByText(/Local's credentials for any role Hosted dev doesn't have yet/)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Import' }))

    await waitFor(() => expect(toast).toHaveBeenCalled())
    expect(api.importFrom).toHaveBeenCalledWith('v-dev', 'v-local', undefined)
    expect(toast).toHaveBeenCalledWith({
      title: 'Copied 1 set and 1 credential from Local',
      description: 'Hosted dev already had a credential for admin, so only the buyer role was copied. Change any that differ on Hosted dev.',
      variant: 'success',
    })
    expect(api.list).toHaveBeenCalledTimes(2)
  })

  it("needs a production variant's name typed before it imports", async () => {
    const user = userEvent.setup()
    api.importFrom.mockResolvedValue(result())
    renderPage()
    await openAndPick(user, 'Production')

    expect(screen.getByText("Production's passwords will be copied to Hosted dev.")).toBeTruthy()
    const importButton = screen.getByRole('button', { name: 'Import' })
    expect(importButton).toHaveProperty('disabled', true)
    await user.type(screen.getByLabelText(/to import/), 'production')
    expect(importButton).toHaveProperty('disabled', true)
    await user.clear(screen.getByLabelText(/to import/))
    await user.type(screen.getByLabelText(/to import/), 'Production')
    expect(importButton).toHaveProperty('disabled', false)
    await user.click(importButton)

    await waitFor(() => expect(api.importFrom).toHaveBeenCalledWith('v-dev', 'v-prod', 'Production'))
  })

  it('says how far an import got when it stopped, and keeps the message open', async () => {
    const user = userEvent.setup()
    api.importFrom.mockResolvedValue(result({
      sets: [
        { sourceSetId: 's1', copySetId: 'c1', name: 'One', kind: 'copied', addedColumns: [] },
        { sourceSetId: 's2', copySetId: 'c2', name: 'Two', kind: 'copied', addedColumns: [] },
      ],
      setsFinished: 2,
      setCount: 3,
      stoppedAt: 'copying the set "Three"',
      stoppedDuring: 'sets',
    }))
    renderPage()
    await openAndPick(user, 'Local')
    await user.click(screen.getByRole('button', { name: 'Import' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith({
      title: 'Copied 2 of 3 sets before something went wrong',
      description: "Import again to finish. What was already copied won't be copied twice.",
      variant: 'error',
      kind: 'sticky',
    }))
  })

  it('says only the sets were checked when credentials were skipped and nothing was new', async () => {
    const user = userEvent.setup()
    perms['credentials.write'] = false
    api.importFrom.mockResolvedValue(result({
      sets: [{ sourceSetId: 's1', copySetId: 'c1', name: 'Customers', kind: 'unchanged', addedColumns: [] }],
      setsFinished: 1,
      setCount: 1,
      credentialsSkipped: true,
    }))
    renderPage()
    await openAndPick(user, 'Local')
    await user.click(screen.getByRole('button', { name: 'Import' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith({
      title: 'Nothing new to copy from Local',
      description: "Hosted dev already has every set and column Local has. Values you changed on Hosted dev were left as they are. Credentials weren't copied, because you can't change credentials.",
      variant: 'success',
      kind: 'sticky',
    }))
  })

  it('says when the credentials were copied but tests were not linked to them', async () => {
    const user = userEvent.setup()
    api.importFrom.mockResolvedValue(result({
      credentials: [{ id: 'cr1', kind: 'added', copiedRoles: ['buyer'], keptRoles: [] }],
      stoppedAt: 'linking tests to the credentials',
      stoppedDuring: 'linking',
    }))
    renderPage()
    await openAndPick(user, 'Local')
    await user.click(screen.getByRole('button', { name: 'Import' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith({
      title: "Copied the credentials, but some tests weren't linked to them",
      description: "Import again to finish. What was already copied won't be copied twice.",
      variant: 'error',
      kind: 'sticky',
    }))
  })

  it('names new columns on a repeat, and says when credentials were skipped', async () => {
    const user = userEvent.setup()
    perms['credentials.write'] = false
    api.importFrom.mockResolvedValue(result({
      sets: [{ sourceSetId: 's1', copySetId: 'c1', name: 'Customers', kind: 'columnsAdded', addedColumns: ['phone'] }],
      setCount: 1,
      credentialsSkipped: true,
    }))
    renderPage()
    await openAndPick(user, 'Local')
    expect(screen.getByText("Credentials aren't copied, because you can't change credentials.")).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Import' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith({
      title: 'Added 1 new column from Local',
      description: "Customers now has phone. Credentials weren't copied, because you can't change credentials. Values you changed on Hosted dev were kept.",
      variant: 'success',
      kind: 'sticky',
    }))
  })

  it('says when there was nothing new to copy', async () => {
    const user = userEvent.setup()
    api.importFrom.mockResolvedValue(result({
      sets: [{ sourceSetId: 's1', copySetId: 'c1', name: 'Customers', kind: 'unchanged', addedColumns: [] }],
      setCount: 1,
      credentials: [{ id: 'cr1', kind: 'alreadyThere', copiedRoles: [], keptRoles: ['admin'] }],
    }))
    renderPage()
    await openAndPick(user, 'Local')
    await user.click(screen.getByRole('button', { name: 'Import' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith({
      title: 'Nothing new to copy from Local',
      description: 'Hosted dev already has every set, column and credential Local has. Values you changed on Hosted dev were left as they are.',
      variant: 'success',
    }))
  })

  it('shows the error in the dialog when the import is refused', async () => {
    const user = userEvent.setup()
    const { ImportTestDataError } = await import('@/lib/api')
    api.importFrom.mockRejectedValue(new ImportTestDataError('Variant not found'))
    renderPage()
    await openAndPick(user, 'Local')
    await user.click(screen.getByRole('button', { name: 'Import' }))

    expect(await screen.findByText('Variant not found')).toBeTruthy()
    expect(toast).not.toHaveBeenCalled()
  })

  it('shows "Copied from" with the variant name under a copied set', async () => {
    api.list.mockResolvedValue({ sets: [set({ copiedFromVariantId: 'v-local' }), set({ _id: 'set-2', name: 'Own set' })] })
    renderPage()
    expect(await screen.findByText(/^Copied from Local · /)).toBeTruthy()
    expect(screen.getAllByText(/^Updated /)).toHaveLength(1)
  })
})
