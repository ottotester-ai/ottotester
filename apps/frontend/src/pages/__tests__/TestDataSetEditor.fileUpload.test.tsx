/**
 * A file uploaded into a Test Data cell, through the editor itself: the
 * bar under it moves as bytes are sent; once every byte is sent the cell
 * says "Saving file…" with no Cancel and waits for the server; and Cancel
 * before then stops the upload and leaves the cell as it was, with no
 * error. The whole editor is rendered, so this is the editor's own upload
 * callback and the real `testDataSetsAPI.uploadFile`, whose request the
 * test drives through a stand-in `XMLHttpRequest`.
 */
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TestDataSet } from '@/lib/api'
import { setActiveWorkspaceId } from '@/lib/workspace'

const apiState = vi.hoisted(() => ({ get: vi.fn() }))
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return { ...actual, testDataSetsAPI: { ...actual.testDataSetsAPI, get: apiState.get } }
})
const toastSpy = vi.fn()
vi.mock('@/hooks/useToast', () => ({ useToast: () => toastSpy }))
vi.mock('@/hooks/useCanI', () => ({ useCanIWorkspace: () => true }))

const { default: TestDataSetEditor } = await import('../TestDataSetEditor')
const { ConfirmProvider } = await import('@/hooks/useConfirm')

class FakeXhr {
  static last: FakeXhr | undefined
  aborted = false
  withCredentials = false
  url = ''
  upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null; onload: (() => void) | null } = { onprogress: null, onload: null }
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  onabort: (() => void) | null = null
  status = 0
  responseText = ''
  constructor() { FakeXhr.last = this }
  open(_method: string, url: string) { this.url = url }
  setRequestHeader() {}
  send() {}
  abort() { this.aborted = true; this.onabort?.() }
}

const SET: TestDataSet = {
  _id: 'set-1',
  workspaceId: 'ws-1',
  name: 'Applicants',
  columns: [
    { id: 'c1', name: 'attachment', type: 'file', sensitive: false, system: false },
    { name: '$CONSUMED', type: 'boolean', sensitive: false, system: true },
  ],
  rows: [{ id: 'r1', values: {}, consumed: false }],
  createdBy: 'user-1',
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
}
const SAVED = { sha256: 'abc', size: 100, originalName: 'id.pdf', detectedMime: 'application/pdf', uploadedMime: 'application/pdf', scanResult: 'clean', scanProvider: 'clamav', uploadedAt: '2026-12-08T00:00:00Z' }

beforeEach(() => {
  FakeXhr.last = undefined
  vi.stubGlobal('XMLHttpRequest', FakeXhr)
  setActiveWorkspaceId('ws-1')
  apiState.get.mockReset().mockResolvedValue({ set: SET })
  toastSpy.mockReset()
})
afterEach(() => vi.unstubAllGlobals())

/** The editor, with a file picked into the attachment cell. */
async function pickFile(user = userEvent.setup()) {
  const { container } = render(
    <ConfirmProvider>
      <MemoryRouter initialEntries={['/test-data/set-1']}>
        <Routes>
          <Route path="/test-data/:setId" element={<TestDataSetEditor />} />
        </Routes>
      </MemoryRouter>
    </ConfirmProvider>,
  )
  await screen.findByTestId('file-cell-empty')
  const input = container.querySelector('input[type="file"]') as HTMLInputElement
  await user.upload(input, new File(['x'.repeat(100)], 'id.pdf', { type: 'application/pdf' }))
  await waitFor(() => expect(FakeXhr.last).toBeDefined())
  expect(FakeXhr.last!.url).toMatch(/\/test-data-sets\/set-1\/rows\/r1\/cells\/attachment\/file$/)
  return user
}

const bar = () => screen.getByRole('progressbar', { name: 'Uploading a file for attachment' })
const progress = (loaded: number) => act(() => FakeXhr.last!.upload.onprogress?.({ lengthComputable: true, loaded, total: 100 }))

describe("the editor's file cell while its file uploads", () => {
  it('moves the bar as bytes are sent, says it is saving once all are sent, then shows the saved file', async () => {
    await pickFile()
    expect(bar()).toHaveAttribute('aria-valuenow', '0')
    progress(30)
    expect(bar()).toHaveAttribute('aria-valuenow', '30')
    progress(80)
    expect(bar()).toHaveAttribute('aria-valuenow', '80')
    expect(screen.getByText('Uploading 80%')).toBeTruthy()
    expect(screen.getByRole('button', { name: /Cancel/ })).toBeTruthy()

    // Every byte sent: no Cancel, and the cell waits for the server.
    act(() => FakeXhr.last!.upload.onload?.())
    expect(screen.getByText('Saving file…')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Cancel/ })).toBeNull()

    act(() => { FakeXhr.last!.status = 200; FakeXhr.last!.responseText = JSON.stringify({ file: SAVED }); FakeXhr.last!.onload?.() })
    expect(await screen.findByText('id.pdf')).toBeTruthy()
    expect(toastSpy).not.toHaveBeenCalled()
  })

  it('stops the upload on Cancel and shows the empty cell again, with no error', async () => {
    const user = await pickFile()
    progress(40)
    await user.click(screen.getByRole('button', { name: /Cancel/ }))
    expect(FakeXhr.last!.aborted).toBe(true)
    await waitFor(() => expect(screen.getByTestId('file-cell-empty')).toBeTruthy())
    expect(screen.queryByRole('progressbar')).toBeNull()
    expect(toastSpy).not.toHaveBeenCalled()
  })
})
