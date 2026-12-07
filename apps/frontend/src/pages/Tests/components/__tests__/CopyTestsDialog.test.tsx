/**
 * CopyTestsDialog: copying tests and their scripts to another variant.
 *
 * The server works the copy out; these check that the dialog asks it,
 * shows its answer in the mockup's words, holds Copy back when anything
 * blocks, asks for the name of a production variant, and sends what was
 * chosen.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('@/lib/api', () => {
  class CopyTestsError extends Error {
    constructor(message: string, readonly code?: string, readonly blocks?: unknown[]) {
      super(message)
    }
  }
  return {
    testCasesAPI: { previewCopy: vi.fn(), copyTo: vi.fn() },
    testDataAPI: { importFrom: vi.fn() },
    CopyTestsError,
  }
})

const api = await import('@/lib/api')
const { CopyTestsDialog } = await import('../CopyTestsDialog')
const previewCopy = api.testCasesAPI.previewCopy as ReturnType<typeof vi.fn>
const copyTo = api.testCasesAPI.copyTo as ReturnType<typeof vi.fn>
const importFrom = api.testDataAPI.importFrom as ReturnType<typeof vi.fn>

const VARIANTS = [
  { id: 'v-local', name: 'Local', status: 'development', baseUrl: 'http://localhost:3000', applicationId: 'app' },
  { id: 'v-dev', name: 'Hosted dev', status: 'development', baseUrl: 'https://dev.demoshop.example', applicationId: 'app' },
  { id: 'v-prod', name: 'Production', status: 'production', baseUrl: 'https://demoshop.example', applicationId: 'app' },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
] as any

const CASES = [
  { id: 'tc-order', name: 'Place an order', type: 'test' },
  { id: 'tc-discount', name: 'Apply a discount code', type: 'test' },
  { id: 'tc-customer', name: 'Create customer', type: 'test', stateId: 'customer:created' },
  { id: 'fx-admin', name: 'sign in as Admin', type: 'fixture', role: 'Admin' },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
] as any

const SUITES = [
  { id: 's-checkout', name: 'Checkout', testCaseIds: ['tc-order', 'tc-discount'] },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
] as any

function preview(over: Record<string, unknown> = {}) {
  return {
    pickedCount: 3,
    copyCount: 24,
    newTests: Array.from({ length: 18 }, (_, i) => ({ sourceId: `n${i}`, name: `New ${i}` })),
    replacedTests: Array.from({ length: 6 }, (_, i) => ({ sourceId: `r${i}`, name: `R ${i}`, targetId: `t${i}`, targetName: `R ${i}`, matchedBy: 'name' })),
    onlyOnTarget: ['Gift card balance', 'Old checkout page'],
    comingAlong: [],
    signIn: { roles: ['Admin', 'Shopper'], targetHas: ['Admin', 'Shopper'] },
    data: { setsWithoutVariant: 0, targetCopies: 2 },
    blocks: [],
    missingForTests: 0,
    production: false,
    schedules: [],
    ...over,
  }
}

function renderDialog(opts: { source?: { id: string; name: string }; canImportTestData?: boolean; canCopyCredentials?: boolean } = {}) {
  const onCopied = vi.fn()
  const onOpenChange = vi.fn()
  render(
    <CopyTestsDialog
      open
      onOpenChange={onOpenChange}
      applicationId="app"
      source={opts.source ?? { id: 'v-local', name: 'Local' }}
      variants={VARIANTS}
      cases={CASES}
      suites={SUITES}
      canImportTestData={opts.canImportTestData ?? true}
      canCopyCredentials={opts.canCopyCredentials ?? true}
      onCopied={onCopied}
    />,
  )
  return { onCopied, onOpenChange }
}

async function pickTarget(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(screen.getByRole('combobox', { name: 'Copy to' }))
  const option = within(screen.getByRole('listbox')).getByRole('option', { name: new RegExp(name) })
  await user.click(option)
}

beforeEach(() => {
  previewCopy.mockReset()
  copyTo.mockReset()
  importFrom.mockReset()
})

describe('CopyTestsDialog', () => {
  it("lists the app's other variants only", async () => {
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByRole('combobox', { name: 'Copy to' }))
    const options = within(screen.getByRole('listbox')).getAllByRole('option').map(o => o.textContent ?? '')
    expect(options.some(o => o.includes('Hosted dev'))).toBe(true)
    expect(options.some(o => o.includes('Production'))).toBe(true)
    expect(options.some(o => o.startsWith('Local'))).toBe(false)
  })

  it('shows what the copy would do on the target, then copies all tests', async () => {
    const user = userEvent.setup()
    previewCopy.mockResolvedValue(preview())
    copyTo.mockResolvedValue({ copyId: 'copy-1', added: 18, replaced: 6 })
    const { onCopied } = renderDialog()
    await pickTarget(user, 'Hosted dev')

    await waitFor(() => expect(screen.getByText('18 new tests')).toBeInTheDocument())
    expect(previewCopy).toHaveBeenLastCalledWith('app', 'v-local', 'v-dev', { replaceSignInHelpers: false })
    expect(screen.getByText('6 tests are replaced')).toBeInTheDocument()
    expect(screen.getByText('2 tests only Hosted dev has')).toBeInTheDocument()
    // Show opens the list of those tests, and names it as what it controls.
    const show = screen.getByRole('button', { name: 'Show' })
    expect(show).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Gift card balance')).not.toBeInTheDocument()
    await user.click(show)
    expect(screen.getByRole('button', { name: 'Hide' })).toHaveAttribute('aria-expanded', 'true')
    expect(document.getElementById(show.getAttribute('aria-controls')!)).toHaveTextContent('Gift card balance')
    expect(screen.getByText(/Run history, fix history and Agent Memory stay with Local/)).toBeInTheDocument()
    expect(screen.getByText(/Also replace Hosted dev's sign-in helpers for Admin and Shopper with Local's/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Copy 24 tests' }))
    await waitFor(() => expect(onCopied).toHaveBeenCalled())
    expect(copyTo).toHaveBeenCalledWith('app', 'v-local', 'v-dev', { replaceSignInHelpers: false })
    expect(onCopied.mock.calls[0][0]).toMatchObject({ copyId: 'copy-1', added: 18, replaced: 6, target: { id: 'v-dev' } })
  })

  it('holds Copy back and names what the target is missing', async () => {
    const user = userEvent.setup()
    previewCopy.mockResolvedValue(preview({
      blocks: [
        { kind: 'missingLogin', role: 'Shopper', testCount: 7 },
        { kind: 'missingDataSet', setName: 'New customers', testCount: 4 },
        { kind: 'runGoing' },
      ],
      missingForTests: 9,
    }))
    renderDialog()
    await pickTarget(user, 'Hosted dev')

    await waitFor(() => expect(screen.getByText('Hosted dev is missing what 9 tests need')).toBeInTheDocument())
    expect(screen.getByText(/7 tests sign in as Shopper/)).toBeInTheDocument()
    expect(screen.getByText(/4 tests read it/)).toBeInTheDocument()
    expect(screen.getByText('A run is going on Hosted dev. Copy when it finishes.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Copy 24 tests' })).toBeDisabled()
  })

  describe('importing what the target is missing', () => {
    const missingBoth = preview({
      blocks: [
        { kind: 'missingLogin', role: 'Shopper', testCount: 7 },
        { kind: 'missingDataSet', setName: 'New customers', testCount: 4 },
      ],
      missingForTests: 9,
    })
    const imported = {
      sets: [{ sourceSetId: 's1', copySetId: 'c1', name: 'New customers', kind: 'copied', addedColumns: [] }],
      setsFinished: 1,
      setCount: 1,
      credentials: [{ id: 'login-shop', kind: 'added', copiedRoles: ['Shopper'], keptRoles: [] }],
      credentialsSkipped: false,
      filesCopied: 0,
      filesMissing: 0,
    }

    it('imports Test Data from the source into the target, says what it copied, and checks again', async () => {
      const user = userEvent.setup()
      previewCopy.mockResolvedValueOnce(missingBoth).mockResolvedValue(preview())
      importFrom.mockResolvedValue(imported)
      renderDialog()
      await pickTarget(user, 'Hosted dev')

      await user.click(await screen.findByRole('button', { name: 'Import Test Data from Local' }))
      expect(importFrom).toHaveBeenCalledWith('v-dev', 'v-local', undefined)
      expect(await screen.findByText('Copied 1 set and 1 credential from Local')).toBeInTheDocument()
      await waitFor(() => expect(screen.queryByText(/is missing what/)).not.toBeInTheDocument())
      expect(previewCopy).toHaveBeenCalledTimes(2)
      expect(screen.getByRole('button', { name: 'Copy 24 tests' })).toBeEnabled()
    })

    it('says an import that stopped partway stopped, and still checks again', async () => {
      const user = userEvent.setup()
      previewCopy.mockResolvedValue(missingBoth)
      importFrom.mockResolvedValue({ ...imported, credentials: [], stoppedAt: 'copying the credentials', stoppedDuring: 'credentials' })
      renderDialog()
      await pickTarget(user, 'Hosted dev')

      await user.click(await screen.findByRole('button', { name: 'Import Test Data from Local' }))
      expect(await screen.findByText('Copied the sets, but something went wrong with the credentials')).toBeInTheDocument()
      await waitFor(() => expect(previewCopy).toHaveBeenCalledTimes(2))
    })

    it('offers no import to someone who cannot change Test Data, and says who can', async () => {
      const user = userEvent.setup()
      previewCopy.mockResolvedValue(missingBoth)
      renderDialog({ canImportTestData: false })
      await pickTarget(user, 'Hosted dev')

      expect(await screen.findByText('Only someone who can change Test Data on Hosted dev can import them.')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Import Test Data/ })).not.toBeInTheDocument()
    })

    it('offers no import when only logins are missing and the person cannot change credentials', async () => {
      const user = userEvent.setup()
      previewCopy.mockResolvedValue(preview({ blocks: [{ kind: 'missingLogin', role: 'Shopper', testCount: 7 }], missingForTests: 7 }))
      renderDialog({ canCopyCredentials: false })
      await pickTarget(user, 'Hosted dev')

      expect(await screen.findByText('Logins can only be imported by someone who can change credentials.')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Import Test Data/ })).not.toBeInTheDocument()
    })

    it('asks for the name of a production source before importing from it', async () => {
      const user = userEvent.setup()
      previewCopy.mockResolvedValueOnce(missingBoth).mockResolvedValue(preview())
      importFrom.mockResolvedValue(imported)
      renderDialog({ source: { id: 'v-prod', name: 'Production' } })
      await pickTarget(user, 'Hosted dev')

      await user.click(await screen.findByRole('button', { name: 'Import Test Data from Production' }))
      expect(await screen.findByText('Import Test Data from Production?')).toBeInTheDocument()
      expect(screen.getByText(/Production's passwords will be copied to Hosted dev/)).toBeInTheDocument()
      const confirm = screen.getByRole('button', { name: 'Import' })
      expect(confirm).toBeDisabled()
      await user.type(screen.getByLabelText(/to confirm/), 'Production')
      await user.click(confirm)
      await waitFor(() => expect(importFrom).toHaveBeenCalledWith('v-dev', 'v-prod', 'Production'))
      expect(await screen.findByText('Copied 1 set and 1 credential from Production')).toBeInTheDocument()
    })
  })

  it('asks for the name of a production variant and sends it', async () => {
    const user = userEvent.setup()
    previewCopy.mockResolvedValue(preview({ production: true, schedules: [{ name: 'Nightly full run', nextRunAt: '2026-11-20T02:00:00.000Z' }] }))
    copyTo.mockResolvedValue({ copyId: 'copy-2', added: 24, replaced: 0 })
    const { onCopied } = renderDialog()
    await pickTarget(user, 'Production')

    await waitFor(() => expect(screen.getByText('Production runs these tests on a schedule')).toBeInTheDocument())
    expect(screen.getByText('Nightly full run')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Copy 24 tests' }))

    expect(await screen.findByText('Copy 24 tests to Production?')).toBeInTheDocument()
    const confirm = screen.getByRole('button', { name: 'Copy 24 tests' })
    expect(confirm).toBeDisabled()
    await user.type(screen.getByLabelText(/to confirm/), 'Production')
    await user.click(confirm)
    await waitFor(() => expect(onCopied).toHaveBeenCalled())
    expect(copyTo).toHaveBeenCalledWith('app', 'v-local', 'v-prod', { replaceSignInHelpers: false, confirmName: 'Production' })
  })

  it('says nothing was copied when the history save failed', async () => {
    const user = userEvent.setup()
    previewCopy.mockResolvedValue(preview())
    copyTo.mockRejectedValue(new api.CopyTestsError('x', 'historyNotSaved'))
    const { onCopied } = renderDialog()
    await pickTarget(user, 'Hosted dev')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Copy 24 tests' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Copy 24 tests' }))

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(
      "Hosted dev's tests couldn't be saved to version history, so nothing was copied. Try again in a minute.",
    ))
    expect(onCopied).not.toHaveBeenCalled()
  })

  it('names a sign-in helper that comes along, and picks every shown test at once', async () => {
    const user = userEvent.setup()
    previewCopy.mockResolvedValue(preview({
      comingAlong: [{ sourceId: 'fx-shop', name: 'sign in as Shopper', kind: 'signIn', neededBy: 3, alsoNeededOnTarget: [] }],
    }))
    renderDialog()
    await pickTarget(user, 'Hosted dev')
    await waitFor(() => expect(screen.getByText(/comes along, since Hosted dev has no sign-in helper for its role/)).toBeInTheDocument())
    expect(screen.getByText('sign in as Shopper')).toBeInTheDocument()

    await user.click(screen.getByLabelText(/Pick tests/))
    await user.click(screen.getByLabelText('Pick every test shown'))
    await waitFor(() => expect(previewCopy).toHaveBeenLastCalledWith('app', 'v-local', 'v-dev', {
      testCaseIds: expect.arrayContaining(['tc-order', 'tc-discount', 'tc-customer']),
      replaceSignInHelpers: false,
    }))
  })

  it('sends the picked tests and shows the prerequisite that comes along', async () => {
    const user = userEvent.setup()
    previewCopy.mockResolvedValue(preview({
      pickedCount: 1,
      copyCount: 2,
      newTests: [{ sourceId: 'tc-order', name: 'Place an order' }],
      replacedTests: [{ sourceId: 'tc-customer', name: 'Create customer', targetId: 't-c', targetName: 'Create customer', matchedBy: 'name' }],
      comingAlong: [{
        sourceId: 'tc-customer', name: 'Create customer', kind: 'prerequisite', neededBy: 1,
        replaces: { targetId: 't-c', name: 'Create customer' }, alsoNeededOnTarget: ['Gift card balance'],
      }],
      signIn: { roles: ['Admin'], targetHas: ['Admin'] },
    }))
    renderDialog()
    await pickTarget(user, 'Hosted dev')
    await user.click(screen.getByLabelText(/Pick tests/))
    expect(screen.queryByText('sign in as Admin')).not.toBeInTheDocument()
    await user.click(screen.getByLabelText('Place an order'))

    await waitFor(() => expect(previewCopy).toHaveBeenLastCalledWith('app', 'v-local', 'v-dev', { testCaseIds: ['tc-order'], replaceSignInHelpers: false }))
    await waitFor(() => expect(screen.getByText('Comes along: 1 picked test needs it')).toBeInTheDocument())
    expect(screen.getByLabelText(/Create customer/)).toBeDisabled()
    expect(screen.getByText(/One test only Hosted dev has needs it too/)).toBeInTheDocument()
    expect(screen.getByText(/keeps/)).toHaveTextContent('Hosted dev keeps its own sign-in helper for Admin.')
    expect(screen.getByRole('button', { name: 'Copy 2 tests' })).toBeEnabled()
  })
})
