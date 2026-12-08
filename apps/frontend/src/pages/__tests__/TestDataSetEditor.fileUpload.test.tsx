/**
 * A file uploaded into a Test Data cell (`FileCellSlot`): the bar under it
 * moves as bytes are sent, and Cancel stops the upload and leaves the cell
 * as it was. The cell hands the uploader's progress and cancel handles to
 * the real upload (`testDataSetsAPI.uploadFile`), whose request the test
 * drives through a stand-in `XMLHttpRequest`.
 */
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setActiveWorkspaceId } from '@/lib/workspace'
import { testDataSetsAPI } from '@/lib/api'
import { FileCellSlot } from '../TestDataSetEditor'

class FakeXhr {
  static last: FakeXhr | undefined
  aborted = false
  withCredentials = false
  upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = { onprogress: null }
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  onabort: (() => void) | null = null
  status = 0
  responseText = ''
  constructor() { FakeXhr.last = this }
  open() {}
  setRequestHeader() {}
  send() {}
  abort() { this.aborted = true; this.onabort?.() }
}

beforeEach(() => {
  FakeXhr.last = undefined
  vi.stubGlobal('XMLHttpRequest', FakeXhr)
  setActiveWorkspaceId('ws-1')
})
afterEach(() => vi.unstubAllGlobals())

/** A cell wired the way the editor wires it: the uploader's handles go
 * straight to the upload, and a cancel comes back as `aborted`. */
function renderCell() {
  const onClear = vi.fn()
  const { container } = render(
    <FileCellSlot
      rowId="row-1"
      columnName="ID card"
      file={null}
      onClear={onClear}
      onUpload={async (rowId, columnName, file, opts) => {
        try {
          return { kind: 'ok', file: await testDataSetsAPI.uploadFile('set-1', rowId, columnName, file, opts), dedupHit: false }
        } catch (err) {
          if (err instanceof DOMException && err.name === 'AbortError') return { kind: 'aborted' }
          return { kind: 'rejected', stage: 'unknown', message: String(err) }
        }
      }}
    />,
  )
  return container.querySelector('input[type="file"]') as HTMLInputElement
}

const bar = () => screen.getByRole('progressbar', { name: 'Uploading a file for ID card' })

describe('a file cell while its file uploads', () => {
  it('moves the bar as bytes are sent, before the upload ends', async () => {
    await userEvent.upload(renderCell(), new File(['x'.repeat(100)], 'id.pdf', { type: 'application/pdf' }))
    await waitFor(() => expect(FakeXhr.last).toBeDefined())
    expect(bar()).toHaveAttribute('aria-valuenow', '0')
    act(() => FakeXhr.last!.upload.onprogress?.({ lengthComputable: true, loaded: 30, total: 100 }))
    expect(bar()).toHaveAttribute('aria-valuenow', '30')
    act(() => FakeXhr.last!.upload.onprogress?.({ lengthComputable: true, loaded: 80, total: 100 }))
    expect(bar()).toHaveAttribute('aria-valuenow', '80')
    expect(screen.getByText('Uploading 80%')).toBeTruthy()
  })

  it('stops the upload on Cancel and shows the empty cell again, with no error', async () => {
    const user = userEvent.setup()
    await user.upload(renderCell(), new File(['x'], 'id.pdf', { type: 'application/pdf' }))
    await waitFor(() => expect(FakeXhr.last).toBeDefined())
    await user.click(screen.getByRole('button', { name: /Cancel/ }))
    expect(FakeXhr.last!.aborted).toBe(true)
    await waitFor(() => expect(screen.getByTestId('file-cell-empty')).toBeTruthy())
    expect(screen.queryByRole('progressbar')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
