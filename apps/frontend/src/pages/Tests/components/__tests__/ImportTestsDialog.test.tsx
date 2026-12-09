/**
 * ImportTestsDialog: importing tests from an export, in the mockup's
 * words. The server unlocks and works the import out; these check that the
 * dialog shows nothing from inside the export until it is unlocked, says
 * "Wrong passphrase." and stays locked, shows the summary and each held-back
 * test, words a refusal and a block, asks for a production variant's name,
 * and sends the file and passphrase with Import.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('@/lib/api', () => {
  class CopyTestsError extends Error {
    constructor(message: string, readonly code?: string, readonly blocks?: unknown[]) {
      super(message)
    }
  }
  return {
    testCasesAPI: { previewImport: vi.fn(), importTests: vi.fn(), playwrightTestsNote: vi.fn() },
    CopyTestsError,
  }
})

const api = await import('@/lib/api')
const { ImportTestsDialog } = await import('../ImportTestsDialog')
const previewImport = api.testCasesAPI.previewImport as ReturnType<typeof vi.fn>
const playwrightTestsNote = api.testCasesAPI.playwrightTestsNote as ReturnType<typeof vi.fn>
const importTests = api.testCasesAPI.importTests as ReturnType<typeof vi.fn>
const { CopyTestsError } = api

const VARIANTS = [
  { id: 'v-local', name: 'Local', status: 'development', baseUrl: 'http://localhost:3000', applicationId: 'app' },
  { id: 'v-stg', name: 'Staging', status: 'staging', baseUrl: 'https://staging.demoshop.example', applicationId: 'app' },
  { id: 'v-prod', name: 'Production', status: 'production', baseUrl: 'https://demoshop.example', applicationId: 'app' },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
] as any

const PASSPHRASE = 'correct horse battery staple'

function preview(over: Record<string, unknown> = {}) {
  return {
    pickedCount: 24,
    copyCount: 24,
    newTests: Array.from({ length: 18 }, (_, i) => ({ sourceId: `n${i}`, name: `New ${i}` })),
    replacedTests: Array.from({ length: 6 }, (_, i) => ({ sourceId: `r${i}`, name: `R ${i}`, targetId: `t${i}`, targetName: `R ${i}`, matchedBy: 'name' })),
    onlyOnTarget: ['Gift card balance', 'Old checkout page', 'Refund an order'],
    comingAlong: [],
    signIn: { roles: [], targetHas: [] },
    data: { setsWithoutVariant: 0, targetCopies: 0 },
    blocks: [],
    missingForTests: 0,
    production: false,
    schedules: [],
    export: { applicationName: 'Demo Shop', variantName: 'Local', exportedAt: '2026-11-20T12:00:00.000Z', madeByNewer: false },
    heldBack: [],
    sets: { added: ['New customers'], kept: ['Payment cards'] },
    logins: { added: ['Shopper'], kept: ['Admin'] },
    ...over,
  }
}

const onImported = vi.fn()
const onOpenChange = vi.fn()

function renderDialog(initialTargetId = 'v-stg') {
  return render(
    <ImportTestsDialog
      open
      onOpenChange={onOpenChange}
      applicationId="app"
      variants={VARIANTS}
      initialTargetId={initialTargetId}
      onImported={onImported}
    />,
  )
}

const ZIP = new File([new Uint8Array(3 * 1024)], 'demo-shop-local-tests.zip', { type: 'application/zip' })

/** Choose the export through the drop area's file picker. */
async function chooseExport() {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement
  await userEvent.upload(input, ZIP)
}

async function unlockWith(passphrase = PASSPHRASE) {
  await chooseExport()
  await userEvent.type(screen.getByLabelText('Passphrase'), passphrase)
  await userEvent.click(screen.getByRole('button', { name: 'Unlock' }))
}

beforeEach(() => {
  previewImport.mockReset()
  playwrightTestsNote.mockReset()
  playwrightTestsNote.mockResolvedValue(null)
  importTests.mockReset()
  onImported.mockReset()
  onOpenChange.mockReset()
})

describe('ImportTestsDialog', () => {
  // Importing an export isn't the beta: only adding a team's own tests is.
  it('is not marked Beta', () => {
    renderDialog()
    expect(screen.queryByText('Beta')).toBeNull()
    expect(screen.queryByText(/Works best for simple tests/)).toBeNull()
  })

  it('starts on the variant shown, with the drop area and Import grayed out', () => {
    renderDialog()
    expect(screen.getByText('Pick an export file from another app, workspace or OttoTester install. Its tests, Test Data and logins are added here. Nothing already here is deleted. To add your own Playwright tests, use Add existing tests on the Proposed tab.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Into' })).toHaveTextContent('Staging')
    expect(screen.getByText(/Drop the export here, or/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Import' })).toBeDisabled()
  })

  it('shows nothing from inside a chosen export until it is unlocked', async () => {
    renderDialog()
    await chooseExport()
    expect(screen.getByText('demo-shop-local-tests.zip')).toBeInTheDocument()
    expect(screen.getByText(/^3(\.0)? KB · locked$/)).toBeInTheDocument()
    expect(screen.getByLabelText('Passphrase')).toBeInTheDocument()
    expect(screen.queryByText(/On Staging/)).toBeNull()
    expect(previewImport).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Import' })).toBeDisabled()
  })

  it('says "Wrong passphrase." and stays locked', async () => {
    previewImport.mockRejectedValue(new CopyTestsError('Wrong passphrase.', 'wrongPassphrase'))
    renderDialog()
    await unlockWith('not the passphrase')
    expect(await screen.findByText('Wrong passphrase.')).toBeInTheDocument()
    expect(screen.getByLabelText('Passphrase')).toHaveAttribute('aria-invalid', 'true')
    expect(screen.queryByText('Unlocked.')).toBeNull()
    expect(screen.getByRole('button', { name: 'Import' })).toBeDisabled()
  })

  it('unlocks with the passphrase and shows what the import will do, in the mockup\'s words', async () => {
    previewImport.mockResolvedValue(preview())
    renderDialog()
    await unlockWith()

    expect(previewImport).toHaveBeenCalledWith('app', 'v-stg', ZIP, PASSPHRASE)
    expect(await screen.findByText('Unlocked.')).toBeInTheDocument()
    expect(screen.getByText(/Demo Shop · Local · 24 tests ·/)).toBeInTheDocument()
    expect(screen.getByText('On Staging')).toBeInTheDocument()
    expect(screen.getByText('18 new tests')).toBeInTheDocument()
    expect(screen.getByText('6 tests replaced.').parentElement).toHaveTextContent('6 tests replaced. Their old versions stay in history.')
    expect(screen.getByText('3 tests only Staging has').parentElement).toHaveTextContent('3 tests only Staging has stay as they are.')
    expect(screen.getByText('New customers').closest('span')!.parentElement).toHaveTextContent('Test Data New customers is added. Payment cards stays as Staging has it.')
    expect(screen.getByText('Shopper').closest('span')!.parentElement).toHaveTextContent('Login Shopper is added. Admin stays as Staging has it.')
    expect(screen.queryByLabelText('Passphrase')).toBeNull()
    expect(screen.getByRole('button', { name: 'Import 24 tests' })).toBeEnabled()
  })

  it('names each test held back and why, and says when a newer OttoTester made the export', async () => {
    previewImport.mockResolvedValue(preview({
      copyCount: 21,
      replacedTests: preview().replacedTests.slice(0, 3),
      onlyOnTarget: [],
      sets: { added: [], kept: [] },
      logins: { added: [], kept: [] },
      export: { ...preview().export, madeByNewer: true },
      heldBack: [
        { name: 'Check stock', reason: 'Its script is missing from the export.' },
        { name: 'Restock an item', reason: 'It needs "Check stock", which is held back.' },
      ],
    }))
    renderDialog()
    await unlockWith()

    expect(await screen.findByText('Made by a newer OttoTester')).toBeInTheDocument()
    expect(screen.getByText("Anything this install doesn't know about is left out.")).toBeInTheDocument()
    expect(screen.getByText('2 tests held back.').parentElement).toHaveTextContent(
      '2 tests held back. Check stock: its script is missing from the export. Restock an item: it needs "Check stock", which is held back.',
    )
    expect(screen.getByRole('button', { name: 'Import 21 tests' })).toBeEnabled()
  })

  it('says a zip of Playwright tests goes to Add existing tests, without asking for a passphrase', async () => {
    const note = 'This zip has Playwright tests, not an OttoTester export. To turn them into proposed tests, use Add existing tests on the Proposed tab.'
    playwrightTestsNote.mockResolvedValue(note)
    renderDialog()
    await chooseExport()
    expect(await screen.findByRole('alert')).toHaveTextContent(note)
    expect(playwrightTestsNote).toHaveBeenCalledWith('app', 'v-stg', ZIP)
    // Not locked: it has no passphrase.
    expect(screen.getByText(/^3(\.0)? KB · Playwright tests$/)).toBeInTheDocument()
    expect(screen.queryByText(/· locked$/)).toBeNull()
    expect(screen.queryByLabelText('Passphrase')).toBeNull()
    expect(screen.getByRole('button', { name: 'Import' })).toBeDisabled()
  })

  it("refuses a file that isn't an export with the server's reason", async () => {
    previewImport.mockRejectedValue(new CopyTestsError("This file isn't an OttoTester export.", 'notAnExport'))
    renderDialog()
    await unlockWith()
    expect(await screen.findByRole('alert')).toHaveTextContent("This file isn't an OttoTester export.")
    expect(screen.queryByLabelText('Passphrase')).toBeNull()
    expect(screen.getByRole('button', { name: 'Import' })).toBeDisabled()
  })

  it('says plainly when the server is busy with other imports, and keeps the passphrase to try again', async () => {
    previewImport.mockRejectedValue(new CopyTestsError('OttoTester is busy with other imports. Try again in a minute.', 'busy'))
    renderDialog()
    await unlockWith()
    expect(await screen.findByRole('alert')).toHaveTextContent('OttoTester is busy with other imports. Try again in a minute.')
    expect(screen.getByLabelText('Passphrase')).toBeInTheDocument()
  })

  it('says so as soon as a file is dropped when the server is busy with other imports', async () => {
    playwrightTestsNote.mockRejectedValue(new CopyTestsError('OttoTester is busy with other imports. Try again in a minute.', 'busy'))
    renderDialog()
    await chooseExport()
    expect(await screen.findByRole('alert')).toHaveTextContent('OttoTester is busy with other imports. Try again in a minute.')
    expect(screen.getByLabelText('Passphrase')).toBeInTheDocument()
  })

  it("gives Copy's reasons it can't import, with Import in place of Copy, and keeps Import grayed out", async () => {
    previewImport.mockResolvedValue(preview({ blocks: [{ kind: 'runGoing' }, { kind: 'targetNameRepeated', name: 'Apply a discount code' }] }))
    renderDialog()
    await unlockWith()
    expect(await screen.findByText('A run is going on Staging. Import when it finishes.')).toBeInTheDocument()
    expect(screen.getByText('Two tests on Staging are named Apply a discount code. Rename one, then import.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Import 24 tests' })).toBeDisabled()
  })

  it('imports with the file and passphrase, then closes', async () => {
    previewImport.mockResolvedValue(preview())
    importTests.mockResolvedValue({ copyId: 'copy-1', added: 18, replaced: 6, heldBack: [], setsAdded: 1, loginsAdded: 1 })
    renderDialog()
    await unlockWith()
    await userEvent.click(await screen.findByRole('button', { name: 'Import 24 tests' }))

    await waitFor(() => expect(importTests).toHaveBeenCalledWith('app', 'v-stg', ZIP, PASSPHRASE, undefined))
    expect(onImported).toHaveBeenCalledWith(expect.objectContaining({ copyId: 'copy-1', added: 18, replaced: 6, target: VARIANTS[1] }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("asks for a production variant's name before importing into it", async () => {
    previewImport.mockResolvedValue(preview())
    importTests.mockResolvedValue({ copyId: 'copy-1', added: 18, replaced: 6, heldBack: [], setsAdded: 1, loginsAdded: 1 })
    renderDialog('v-prod')
    await unlockWith()
    await userEvent.click(await screen.findByRole('button', { name: 'Import 24 tests' }))

    expect(await screen.findByText('Import 24 tests into Production?')).toBeInTheDocument()
    expect(importTests).not.toHaveBeenCalled()
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Production' } })
    await userEvent.click(screen.getAllByRole('button', { name: 'Import 24 tests' }).at(-1)!)
    await waitFor(() => expect(importTests).toHaveBeenCalledWith('app', 'v-prod', ZIP, PASSPHRASE, 'Production'))
  })

  it("ignores the reply to an unlock made before Change, so one file's summary never shows for another", async () => {
    let answerFirst!: (p: unknown) => void
    previewImport.mockImplementationOnce(() => new Promise(resolve => { answerFirst = resolve }))
    renderDialog()
    await unlockWith()
    expect(screen.getByRole('button', { name: 'Unlocking…' })).toBeDisabled()

    // Change to another export before the first one's reply comes.
    await userEvent.click(screen.getByRole('button', { name: 'Change' }))
    const other = new File([new Uint8Array(10)], 'other-tests.zip', { type: 'application/zip' })
    await userEvent.upload(document.querySelector('input[type="file"]') as HTMLInputElement, other)
    answerFirst(preview())
    await new Promise(r => setTimeout(r, 0))

    expect(screen.getByText('other-tests.zip')).toBeInTheDocument()
    expect(screen.queryByText('Unlocked.')).toBeNull()
    expect(screen.getByRole('button', { name: 'Unlock' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Import' })).toBeDisabled()
  })

  it('starts over with another file from Change', async () => {
    previewImport.mockResolvedValue(preview())
    renderDialog()
    await unlockWith()
    await screen.findByText('Unlocked.')
    await userEvent.click(screen.getByRole('button', { name: 'Change' }))
    expect(screen.getByText(/Drop the export here, or/)).toBeInTheDocument()
    expect(screen.queryByText('Unlocked.')).toBeNull()
  })
})
