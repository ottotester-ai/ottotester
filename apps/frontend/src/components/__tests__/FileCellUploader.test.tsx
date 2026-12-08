/**
 * FileCellUploader — component coverage for the four cell states
 * (empty / uploading / populated / rejected) plus the interaction
 * paths (file-picker, drag-drop, replace, cancel).
 *
 * The component is presentation-only — it never speaks to the API —
 * so we pass a fake `onUpload` per test. Each fake returns a
 * controlled promise so we can assert on transitional state
 * (uploading → done | rejected | aborted) without timing flakes.
 *
 * jsdom doesn't trigger XHR upload-progress events from `userEvent`,
 * which means the empty → uploading transition relies on the fake
 * `onUpload` resolving asynchronously. We control that with a
 * resolve-later promise factory.
 */
import { dragFilesOver, dragOut, dropFiles } from '@/__tests__/dropFiles'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, cleanup } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { FileCellUploader, humanizeBytes, formatRejectionHeadline, DEFAULT_MAX_BYTES } from '../FileCellUploader'
import type { FileRef, UploadFileCellResult } from '@/lib/api'

function makeRef(overrides: Partial<FileRef> = {}): FileRef {
  return {
    sha256: 'abc123',
    size: 12345,
    originalName: 'invoice.pdf',
    detectedMime: 'application/pdf',
    uploadedMime: 'application/pdf',
    scanResult: 'clean',
    scanProvider: 'clamav',
    uploadedAt: '2026-05-28T00:00:00.000Z',
    ...overrides,
  }
}

/** Build an `onUpload` fake whose promise resolves with the given
 * result when the caller invokes `resolve()`. Lets a test assert
 * on the uploading state BEFORE the upload finishes. */
function deferredOnUpload(): {
  onUpload: (file: File, opts: { onProgress: (f: number) => void; signal: AbortSignal }) => Promise<UploadFileCellResult>
  resolveWith: (r: UploadFileCellResult) => void
  capturedProgress: (fraction: number) => void
  capturedSignal: () => AbortSignal | null
} {
  let resolveOuter: ((r: UploadFileCellResult) => void) | null = null
  let capturedProgress: (f: number) => void = () => {}
  let capturedSignal: AbortSignal | null = null
  const onUpload = vi.fn((_file: File, opts: { onProgress: (f: number) => void; signal: AbortSignal }) => {
    capturedProgress = opts.onProgress
    capturedSignal = opts.signal
    return new Promise<UploadFileCellResult>((resolve) => { resolveOuter = resolve })
  })
  return {
    onUpload,
    resolveWith: (r) => resolveOuter?.(r),
    capturedProgress: (f: number) => capturedProgress(f),
    capturedSignal: () => capturedSignal,
  }
}

beforeEach(() => {
  cleanup()
})

afterEach(() => {
  cleanup()
})

describe('humanizeBytes', () => {
  it('formats sub-KB as bytes', () => {
    expect(humanizeBytes(500)).toBe('500 B')
  })
  it('formats KB with whole-number rounding above 10', () => {
    expect(humanizeBytes(20_000)).toBe('20 KB')
  })
  it('formats KB with one decimal below 10', () => {
    expect(humanizeBytes(2048)).toBe('2.0 KB')
  })
  it('formats MB with one decimal below 10', () => {
    expect(humanizeBytes(5 * 1024 * 1024)).toBe('5.0 MB')
  })
  it('formats MB rounded above 10', () => {
    expect(humanizeBytes(25 * 1024 * 1024)).toBe('25 MB')
  })
})

describe('formatRejectionHeadline', () => {
  it('maps each known stage to an actionable headline', () => {
    expect(formatRejectionHeadline('size-cap')).toMatch(/too large/i)
    expect(formatRejectionHeadline('extension-allowlist')).toMatch(/extension/i)
    expect(formatRejectionHeadline('mime-allowlist')).toMatch(/content type/i)
    expect(formatRejectionHeadline('virus-scan')).toMatch(/virus scan/i)
  })
  it('falls back to "File rejected" on an unknown stage', () => {
    expect(formatRejectionHeadline('unknown')).toBe('File rejected')
  })
})

describe('FileCellUploader — empty state', () => {
  it('renders the drop hint, size cap, and format list', () => {
    render(<FileCellUploader onUpload={vi.fn()} />)
    expect(screen.getByText(/Drop a file here/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /choose one/i })).toBeInTheDocument()
    // Cap is displayed in the unit-friendly form.
    expect(screen.getByText(new RegExp(`Up to ${humanizeBytes(DEFAULT_MAX_BYTES)}`))).toBeInTheDocument()
    // Allowed formats hint includes a representative subset.
    expect(screen.getByText(/PDF.*PNG.*DOCX/)).toBeInTheDocument()
  })

  it('includes the column name in the drop hint when provided', () => {
    render(<FileCellUploader onUpload={vi.fn()} columnName="Receipt" />)
    expect(screen.getByText(/Drop a file for/i)).toBeInTheDocument()
    expect(screen.getByText('Receipt')).toBeInTheDocument()
  })
})

describe('FileCellUploader — populated state', () => {
  it('renders filename, size, and detected MIME', () => {
    render(<FileCellUploader file={makeRef({ originalName: 'spec.pdf', size: 2 * 1024 * 1024, detectedMime: 'application/pdf' })} onUpload={vi.fn()} />)
    expect(screen.getByText('spec.pdf')).toBeInTheDocument()
    expect(screen.getByText(/2\.0 MB/)).toBeInTheDocument()
    // The detected-MIME tag uses the literal MIME string. Display
    // also separates it from uploadedMime for the debugging case.
    expect(screen.getByText(/detected:/i)).toBeInTheDocument()
    expect(screen.getByText('application/pdf')).toBeInTheDocument()
  })

  it('flags a detected/uploaded MIME mismatch', () => {
    render(
      <FileCellUploader
        file={makeRef({ originalName: 'sneaky.pdf', detectedMime: 'image/png', uploadedMime: 'application/pdf' })}
        onUpload={vi.fn()}
      />,
    )
    expect(screen.getByText(/mismatch/i)).toBeInTheDocument()
    // Both MIME values are present.
    expect(screen.getByText('image/png')).toBeInTheDocument()
    expect(screen.getByText('application/pdf')).toBeInTheDocument()
  })

  it('exposes a Replace button that opens the picker', async () => {
    render(<FileCellUploader file={makeRef()} onUpload={vi.fn()} />)
    const replace = screen.getByRole('button', { name: /replace/i })
    expect(replace).toBeInTheDocument()
  })
})

describe('FileCellUploader — uploading state', () => {
  it('transitions to the uploading state when a file is picked, then to populated on success', async () => {
    const fake = deferredOnUpload()
    const onUploaded = vi.fn()
    const { container } = render(<FileCellUploader onUpload={fake.onUpload} onUploaded={onUploaded} />)
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    const picked = new File(['hello'], 'a.pdf', { type: 'application/pdf' })
    await userEvent.upload(input, picked)

    // Uploading state visible.
    await waitFor(() => {
      expect(screen.getByText(/Uploading/i)).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: /cancel/i })).toBeInTheDocument()

    // The bar has a name, and a screen reader hears its value change as
    // the upload goes.
    const bar = screen.getByRole('progressbar', { name: 'Uploading a file' })
    expect(bar).toHaveAttribute('aria-valuenow', '0')
    // Drive a progress event — the percent text should update.
    fake.capturedProgress(0.42)
    await waitFor(() => {
      expect(screen.getByText(/Uploading 42%/)).toBeInTheDocument()
    })
    expect(bar).toHaveAttribute('aria-valuenow', '42')
    expect(bar).toHaveAttribute('aria-valuetext', '42%')

    // Resolve the upload — calls onUploaded with the returned file.
    const ref = makeRef({ originalName: 'a.pdf' })
    fake.resolveWith({ kind: 'ok', file: ref, dedupHit: false })
    await waitFor(() => {
      expect(onUploaded).toHaveBeenCalledWith(ref)
    })
  })

  it('cancels the upload when Cancel is clicked', async () => {
    const fake = deferredOnUpload()
    const { container } = render(<FileCellUploader onUpload={fake.onUpload} />)
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    await userEvent.upload(input, new File(['x'], 'x.pdf', { type: 'application/pdf' }))
    await waitFor(() => {
      expect(screen.getByText(/Uploading/i)).toBeInTheDocument()
    })

    const cancelBtn = screen.getByRole('button', { name: /cancel/i })
    await userEvent.click(cancelBtn)

    // Cancel triggered abort on the captured signal.
    const signal = fake.capturedSignal()
    expect(signal?.aborted).toBe(true)

    // The fake's promise still pending. The component MUST resolve
    // its own state via the AbortController abort listener (which is
    // wired via the `aborted` xhr event in production; in the test
    // we resolve the deferred promise with kind === 'aborted' to
    // simulate the same outer-resolution).
    fake.resolveWith({ kind: 'aborted' })
    await waitFor(() => {
      expect(screen.queryByText(/Uploading/i)).not.toBeInTheDocument()
    })
    // No error message — cancellation is silent.
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})

describe('FileCellUploader — rejection rendering', () => {
  it('shows the size-cap headline + server detail', async () => {
    const onUpload = vi.fn().mockResolvedValue({
      kind: 'rejected',
      stage: 'size-cap',
      message: 'File size 30000000 bytes exceeds the 26214400-byte cap (MAX_SHARED_SET_FILE_MB).',
    } satisfies UploadFileCellResult)
    const { container } = render(<FileCellUploader onUpload={onUpload} />)
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    await userEvent.upload(input, new File(['x'], 'huge.pdf', { type: 'application/pdf' }))

    await waitFor(() => {
      expect(screen.getByText(/File rejected: too large/)).toBeInTheDocument()
    })
    // Server detail rendered verbatim.
    expect(screen.getByText(/exceeds the 26214400-byte cap/)).toBeInTheDocument()
  })

  it('shows the virus-scan headline plus signature names', async () => {
    const onUpload = vi.fn().mockResolvedValue({
      kind: 'rejected',
      stage: 'virus-scan',
      message: 'File rejected by virus scan. Signatures: Eicar-Test-Signature.',
      signatures: ['Eicar-Test-Signature'],
    } satisfies UploadFileCellResult)
    const { container } = render(<FileCellUploader onUpload={onUpload} />)
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    await userEvent.upload(input, new File(['eicar'], 'bad.txt', { type: 'text/plain' }))

    await waitFor(() => {
      expect(screen.getByText(/failed virus scan/i)).toBeInTheDocument()
    })
    // Signatures surface in the error body.
    expect(screen.getByText(/Eicar-Test-Signature/)).toBeInTheDocument()
  })

  it('renders a scanner-unavailable message without a stage headline', async () => {
    const onUpload = vi.fn().mockResolvedValue({
      kind: 'scannerUnavailable',
      message: 'Try again. Scanner detail: connection refused.',
    } satisfies UploadFileCellResult)
    const { container } = render(<FileCellUploader onUpload={onUpload} />)
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    await userEvent.upload(input, new File(['x'], 'x.pdf', { type: 'application/pdf' }))

    await waitFor(() => {
      expect(screen.getByText(/Try again. Scanner detail/)).toBeInTheDocument()
    })
    // No "File rejected" headline (scanner outage is not a file-shape rejection).
    expect(screen.queryByText(/^File rejected/)).not.toBeInTheDocument()
  })

  it('renders a network-error message when the upload promise rejects', async () => {
    const onUpload = vi.fn().mockRejectedValue(new Error('Network error while uploading file'))
    const { container } = render(<FileCellUploader onUpload={onUpload} />)
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    await userEvent.upload(input, new File(['x'], 'x.pdf', { type: 'application/pdf' }))

    await waitFor(() => {
      expect(screen.getByText(/Network error while uploading/)).toBeInTheDocument()
    })
  })
})

describe('FileCellUploader — drag and drop', () => {
  it('uploads the dropped file via the same onUpload path', async () => {
    const onUpload = vi.fn().mockResolvedValue({ kind: 'ok', file: makeRef({ originalName: 'd.pdf' }), dedupHit: false } satisfies UploadFileCellResult)
    const onUploaded = vi.fn()
    render(<FileCellUploader onUpload={onUpload} onUploaded={onUploaded} />)

    const zone = screen.getByTestId('file-cell-empty')
    const dropped = new File(['hello'], 'd.pdf', { type: 'application/pdf' })

    await dropFiles(zone, [dropped])

    await waitFor(() => {
      expect(onUpload).toHaveBeenCalled()
    })
    const [file] = onUpload.mock.calls[0]
    expect((file as File).name).toBe('d.pdf')
    await waitFor(() => {
      expect(onUploaded).toHaveBeenCalled()
    })
  })

  it('marks the area while a file is dragged over it', async () => {
    render(<FileCellUploader onUpload={vi.fn()} />)
    const zone = screen.getByTestId('file-cell-empty')
    // React Aria marks the drop target, and the area's
    // `data-[drop-target]:border-primary` class draws it.
    await dragFilesOver(zone, [new File(['x'], 'x.pdf', { type: 'application/pdf' })])
    expect(zone).toHaveAttribute('data-drop-target')
    expect(zone.className).toMatch(/data-\[drop-target\]:border-primary/)
    await dragOut(zone)
    expect(zone).not.toHaveAttribute('data-drop-target')
  })

  it('does not start an upload when disabled', async () => {
    const onUpload = vi.fn()
    render(<FileCellUploader onUpload={onUpload} disabled />)
    const zone = screen.getByTestId('file-cell-empty')
    await dropFiles(zone, [new File(['x'], 'x.pdf', { type: 'application/pdf' })])
    expect(onUpload).not.toHaveBeenCalled()
  })

  // A multi-file drop should be rejected
  // explicitly — silently dropping all but the first would surprise
  // an operator who shift-clicked / dropped a folder.
  it('rejects a multi-file drop with a clear message and does not upload', async () => {
    const onUpload = vi.fn()
    render(<FileCellUploader onUpload={onUpload} />)
    const zone = screen.getByTestId('file-cell-empty')
    await dropFiles(zone, [
          new File(['a'], 'a.pdf', { type: 'application/pdf' }),
          new File(['b'], 'b.pdf', { type: 'application/pdf' }),
        ])
    expect(onUpload).not.toHaveBeenCalled()
    await waitFor(() => {
      expect(screen.getByText(/Drop one file at a time/i)).toBeInTheDocument()
    })
  })
})
