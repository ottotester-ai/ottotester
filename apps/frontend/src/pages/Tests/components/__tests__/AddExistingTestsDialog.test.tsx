/**
 * AddExistingTestsDialog, in the mockup's words: a zip is read for its
 * counts before anything is added, the choice between each test file and
 * each test shows how many proposed tests each makes, Add sends the zip
 * with the choice, a zip whose tests may be missing or missing checks says
 * so first, and a zip the server refuses says why and offers Change. The
 * server is replaced.
 */
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const toast = vi.hoisted(() => vi.fn())
vi.mock('@/hooks/useToast', () => ({ useToast: () => toast }))
vi.mock('@/lib/api', () => ({
  applicationsAPI: { previewExistingTests: vi.fn(), addExistingTests: vi.fn() },
}))

const api = await import('@/lib/api')
const { AddExistingTestsDialog } = await import('../AddExistingTestsDialog')
const previewExistingTests = api.applicationsAPI.previewExistingTests as ReturnType<typeof vi.fn>
const addExistingTests = api.applicationsAPI.addExistingTests as ReturnType<typeof vi.fn>

const ZIP = new File([new Uint8Array(3 * 1024 * 1024)], 'grants-e2e.zip', { type: 'application/zip' })
const onAdded = vi.fn()
const onOpenChange = vi.fn()

function renderDialog() {
  return render(<AddExistingTestsDialog open onOpenChange={onOpenChange} appId="app-1" onAdded={onAdded} />)
}

async function chooseZip() {
  await userEvent.upload(document.querySelector('input[type="file"]') as HTMLInputElement, ZIP)
}

const EACH_TEST = /^Each test\s*\d/

/** The choices, top to bottom, as "label · sentence", with the selected one marked. */
function choices() {
  return screen.getAllByRole('radio').map(radio => {
    const [label, sentence] = Array.from(radio.closest('label')!.querySelectorAll('span.block'), s => s.textContent)
    return `${label} · ${sentence}${(radio as HTMLInputElement).checked ? ' · selected' : ''}`
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  previewExistingTests.mockResolvedValue({ testFiles: 80, tests: 139, perBlock: 139, perFile: 80, cantPropose: 0, needsCheck: false, envFilesLeftOut: ['.env'] })
  addExistingTests.mockResolvedValue({ id: 'doc-1' })
})

describe('adding existing tests', () => {
  it('is marked Beta beside its title, says when it works best under its description, and keeps checks where it can', () => {
    renderDialog()
    const title = screen.getByRole('heading', { name: 'Add existing tests' })
    expect(title.parentElement).toHaveTextContent(/^Add existing testsBeta$/)
    const description = screen.getByText(/^Upload your Playwright tests/)
    expect(description).toHaveTextContent('Upload your Playwright tests, and OttoTester proposes a test for each one, and keeps its checks where it can. Your code is read, never run.')
    const note = screen.getByText('Works best for simple tests that are self-contained and do not use shared helper files.')
    // Right under the description, before the drop area.
    expect(description.nextElementSibling).toBe(note)
    expect(note.compareDocumentPosition(screen.getByText(/Drop a zip of your Playwright tests here/)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('asks for a zip of the Playwright tests, with Add off until one is read', () => {
    renderDialog()
    expect(screen.getByRole('heading', { name: 'Add existing tests' })).toBeInTheDocument()
    expect(screen.getByText(/Upload your Playwright tests, and OttoTester proposes a test for each one/)).toBeInTheDocument()
    expect(screen.getByText(/Drop a zip of your Playwright tests here, or/)).toBeInTheDocument()
    expect(screen.getByText(/Zip the folder that holds your tests and the code they use/)).toHaveTextContent(
      'Zip the folder that holds your tests and the code they use, with your playwright.config, tsconfig.json and package.json. Leave out node_modules. Files like .env are left out for you.',
    )
    expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled()
  })

  it('links to the help section on what makes a zip import cleanly', () => {
    renderDialog()
    const link = screen.getByRole('link', { name: /Tips for a clean import/ })
    expect(link.getAttribute('href')).toMatch(/\/reference-docs\/#tips-for-a-clean-import$/)
    expect(link).toHaveAttribute('target', '_blank')
  })

  it('says before anything is added that some tests may be missing or missing checks, and how many can\'t be proposed', async () => {
    previewExistingTests.mockResolvedValue({ testFiles: 80, tests: 139, perBlock: 125, perFile: 76, cantPropose: 14, needsCheck: true, envFilesLeftOut: [] })
    renderDialog()
    await chooseZip()
    expect((await screen.findByRole('status')).textContent).toBe(
      "Some tests may be missing, or missing checks. 14 of 139 tests can't be proposed from this zip. This happens when OttoTester could not find or read all the code your tests use, or your Playwright config. To fix it, zip your tests with all the code they use, plus your playwright.config, tsconfig.json and package.json. Then press Change.",
    )
    // Every test found, and only what can be proposed.
    expect(screen.getByText('3.0 MB · 80 test files · 139 tests')).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: /^Each test\s*125 proposed tests/ })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: /^Each test file\s*76 proposed tests/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add' })).toBeEnabled()
  })

  it('leaves the number out when every test can be proposed, and says nothing when there is nothing to check', async () => {
    previewExistingTests.mockResolvedValueOnce({ testFiles: 80, tests: 139, perBlock: 139, perFile: 80, cantPropose: 0, needsCheck: true, envFilesLeftOut: [] })
    renderDialog()
    await chooseZip()
    expect((await screen.findByRole('status')).textContent).toMatch(/^Some tests may be missing, or missing checks\. This happens when/)
    await userEvent.click(screen.getByRole('button', { name: 'Change' }))
    await chooseZip()
    expect(await screen.findByText('Propose one test for')).toBeInTheDocument()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it("can't be added when no test can be proposed", async () => {
    previewExistingTests.mockResolvedValue({ testFiles: 2, tests: 3, perBlock: 0, perFile: 0, cantPropose: 3, needsCheck: true, envFilesLeftOut: [] })
    renderDialog()
    await chooseZip()
    expect(await screen.findByRole('status')).toHaveTextContent("3 of 3 tests can't be proposed from this zip.")
    expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled()
  })

  it("shows the zip's counts and how many proposed tests each choice makes, then adds it with the choice", async () => {
    renderDialog()
    await chooseZip()

    expect(previewExistingTests).toHaveBeenCalledWith('app-1', ZIP)
    expect(await screen.findByText('3.0 MB · 80 test files · 139 tests')).toBeInTheDocument()
    expect(screen.getByText('Propose one test for')).toBeInTheDocument()
    expect(choices()).toEqual([
      'Each test file · 80 proposed tests. The tests in one file stay together in one proposed test. · selected',
      'Each test · 139 proposed tests. Every test(...) in your files becomes its own proposed test.',
    ])

    await userEvent.click(screen.getByRole('button', { name: 'Add' }))

    expect(addExistingTests).toHaveBeenCalledWith('app-1', ZIP, 'file')
    expect(onAdded).toHaveBeenCalled()
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Added grants-e2e.zip' }))
  })

  it('adds one proposed test for each test when that is picked', async () => {
    renderDialog()
    await chooseZip()
    await userEvent.click(await screen.findByRole('radio', { name: EACH_TEST }))
    await userEvent.click(screen.getByRole('button', { name: 'Add' }))

    expect(addExistingTests).toHaveBeenCalledWith('app-1', ZIP, 'block')
  })

  it.each(['Change', 'Cancel', 'Close', 'Add'])('starts on each test file again after %s', async button => {
    function Page() {
      const [open, setOpen] = useState(true)
      return (
        <>
          {!open && <button onClick={() => setOpen(true)}>Open again</button>}
          <AddExistingTestsDialog open={open} onOpenChange={setOpen} appId="app-1" onAdded={onAdded} />
        </>
      )
    }
    render(<Page />)
    await chooseZip()
    await userEvent.click(await screen.findByRole('radio', { name: EACH_TEST }))
    await userEvent.click(screen.getByRole('button', { name: button }))
    if (button !== 'Change') await userEvent.click(await screen.findByRole('button', { name: 'Open again' }))
    await chooseZip()

    expect(await screen.findByRole('radio', { name: /^Each test file/ })).toBeChecked()
    expect(screen.getByRole('radio', { name: EACH_TEST })).not.toBeChecked()
  })

  it('says why a zip was refused, and offers Change', async () => {
    previewExistingTests.mockRejectedValue(new Error('This zip has no Playwright tests: no test files named like *.spec.ts or *.test.ts, and no playwright.config that finds any. Zip the folder that holds your tests.'))
    renderDialog()
    await chooseZip()

    expect(await screen.findByRole('alert')).toHaveTextContent('This zip has no Playwright tests')
    expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled()
    await userEvent.click(screen.getByRole('button', { name: 'Change' }))
    expect(screen.getByText(/Drop a zip of your Playwright tests here, or/)).toBeInTheDocument()
  })

  it('ignores a preview that comes back for a zip already replaced', async () => {
    let answerFirst: (v: unknown) => void = () => {}
    previewExistingTests
      .mockImplementationOnce(() => new Promise(resolve => { answerFirst = resolve }))
      .mockResolvedValueOnce({ testFiles: 2, tests: 3, perBlock: 3, perFile: 2, envFilesLeftOut: [] })
    renderDialog()
    await chooseZip()
    await userEvent.click(screen.getByRole('button', { name: 'Change' }))
    const other = new File([new Uint8Array(1024)], 'other.zip', { type: 'application/zip' })
    await userEvent.upload(document.querySelector('input[type="file"]') as HTMLInputElement, other)
    expect(await screen.findByText('1 KB · 2 test files · 3 tests')).toBeInTheDocument()

    answerFirst({ testFiles: 80, tests: 139, perBlock: 139, perFile: 80, envFilesLeftOut: [] })
    await new Promise(r => setTimeout(r, 0))
    expect(screen.getByText('1 KB · 2 test files · 3 tests')).toBeInTheDocument()
    expect(screen.queryByText(/139 tests/)).toBeNull()
  })
})
