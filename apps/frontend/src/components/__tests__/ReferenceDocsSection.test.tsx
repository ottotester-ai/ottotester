/**
 * ReferenceDocsSection — smoke coverage. Pins:
 *
 *   - Empty state renders the drop hint, format/cap line, and "25 MB
 *     total per app" budget surface (re-introduced in MB framing
 *     after multi-file work — an earlier review had dropped the prior
 *     byte-budget phrase as not actionable; the file-cap variant is
 *     intuitive in MB units and surfacing it tells the user how
 *     much they can drop in one go).
 *   - Populated state lists each doc with its filename + remove btn
 *   - Upload button click triggers `applicationsAPI.uploadReferenceDoc`
 *     and calls `onChange` on success
 *   - Server error surfaces inline (the route layer's user-friendly
 *     message — per-file cap, total cap, unsupported format)
 *   - Delete button calls `applicationsAPI.deleteReferenceDoc` with
 *     the right doc id and refreshes via `onChange`
 *   - Drop event routes through the same upload path
 *   - Multi-file drop uploads each file sequentially, calls onChange
 *     once at the end, and surfaces per-file failures in the error
 *     panel.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'

import { ReferenceDocsSection } from '../ReferenceDocsSection'
import { applicationsAPI } from '@/lib/api'
import { ConfirmProvider } from '@/hooks/useConfirm'
import type { ReferenceDoc, ReferenceDocMeta } from '@/types'

vi.mock('@/lib/api', () => ({
  applicationsAPI: {
    uploadReferenceDoc: vi.fn(),
    deleteReferenceDoc: vi.fn(),
    reproposeForDoc: vi.fn(),
    // add/refresh by link.
    addReferenceDocLink: vi.fn(),
    refreshReferenceDocLink: vi.fn(),
    // Per-document kinds.
    setReferenceDocKinds: vi.fn(),
    // What each document counts as.
    setReferenceDocCountsAs: vi.fn(),
  },
}))

const ORIGINAL_CAP = 25 * 1024 * 1024

function makeDoc(overrides: Partial<ReferenceDoc> = {}): ReferenceDoc {
  return {
    id: 'doc-1',
    filename: 'spec.md',
    text: 'hello',
    mimeType: 'text/markdown',
    sizeBytes: 1024,
    originalSizeBytes: 1024,
    contentHash: 'hash',
    extractorVersion: 'passthrough@1',
    uploadedAt: new Date(),
    uploadedBy: 'u-1',
    ...overrides,
  }
}

function renderSection(props: Partial<React.ComponentProps<typeof ReferenceDocsSection>> = {}) {
  // The section now uses `useConfirm` to gate row-level deletes,
  // so every render needs a ConfirmProvider in the tree.
  // A finished row renders a <Link> to Tests -> Proposed, so
  // the tree needs a router. MemoryRouter (not the app router) keeps
  // this a component test; the href is asserted, not navigated.
  return render(
    <MemoryRouter>
      <ConfirmProvider>
        <ReferenceDocsSection
          appId="app-1"
          docs={[]}
          totalOriginalCapBytes={ORIGINAL_CAP}
          onChange={() => {}}
          {...props}
        />
      </ConfirmProvider>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  cleanup()
  vi.mocked(applicationsAPI.uploadReferenceDoc).mockReset()
  vi.mocked(applicationsAPI.deleteReferenceDoc).mockReset()
  vi.mocked(applicationsAPI.reproposeForDoc).mockReset()
  vi.mocked(applicationsAPI.addReferenceDocLink).mockReset()
  vi.mocked(applicationsAPI.refreshReferenceDocLink).mockReset()
})

describe('ReferenceDocsSection — empty state', () => {
  it('renders the multi-file drop hint, format/cap line, and high-value-doc examples', () => {
    renderSection()
    // The empty state now names all three ways in — upload, drop, or
    // add a link.
    expect(screen.getByText(/drop files here, or add a link/i)).toBeInTheDocument()
    // Format + cap line. The MB-framed "25 MB total per app" is the
    // user-visible cap (sum of original file sizes), distinct from
    // the secondary 500 KB extracted-text cap. Matching the MB
    // value loosely so a future cap bump that changes the number
    // still passes the format-list assertion.
    expect(screen.getByText(/\.txt, \.md, \.csv, \.docx, \.xlsx, \.pdf, \.feature/)).toBeInTheDocument()
    expect(screen.getByText(/up to 5 MB each/)).toBeInTheDocument()
    expect(screen.getByText(/25\.0 MB total per app/)).toBeInTheDocument()
    // Best-for list ordered by planner-utility (highest first):
    // Gherkin scenarios > manual test plans > acceptance criteria >
    // PRDs > user stories. PRD is expanded inline — the 'D' is the
    // 'Document' part of the acronym, must be present.
    expect(screen.getByText(/Best for: Gherkin \.feature files, manual test plans, acceptance criteria, product requirements documents \(PRDs\), or user stories/)).toBeInTheDocument()
    // Populated-state footer is still absent when empty (it only
    // shows once at least one doc is uploaded — see the populated-
    // state test below).
    expect(screen.queryByText(/\d+ files? · .* of .* total$/i)).not.toBeInTheDocument()
  })
})

describe('ReferenceDocsSection — populated state', () => {
  it('lists each doc with filename + size and a remove button', () => {
    renderSection({
      docs: [
        makeDoc({ id: 'd1', filename: 'spec.md', sizeBytes: 2048, originalSizeBytes: 2048 }),
        makeDoc({ id: 'd2', filename: 'help.txt', sizeBytes: 4096, originalSizeBytes: 4096 }),
      ],
    })
    expect(screen.getByText('spec.md')).toBeInTheDocument()
    expect(screen.getByText('help.txt')).toBeInTheDocument()
    expect(screen.getByLabelText('Remove spec.md')).toBeInTheDocument()
    expect(screen.getByLabelText('Remove help.txt')).toBeInTheDocument()
    // Footer line: "2 files · 6 KB of 25.0 MB total" — the
    // user-visible cap is the 25 MB original-file aggregate, not
    // the extracted-text cap. With two docs at 2048 + 4096 bytes
    // originalSizeBytes the total is 6 KB.
    expect(screen.getByText(/2 files · 6 KB of 25\.0 MB total/)).toBeInTheDocument()
  })

  it('singularizes the file-count label when there is exactly one doc', () => {
    renderSection({
      docs: [makeDoc({ id: 'd1', filename: 'only.md', originalSizeBytes: 1024 })],
    })
    expect(screen.getByText(/1 file · /)).toBeInTheDocument()
  })
})

describe('ReferenceDocsSection — upload', () => {
  it('uploads the selected file and calls onChange', async () => {
    vi.mocked(applicationsAPI.uploadReferenceDoc).mockResolvedValueOnce({
      id: 'd-new', filename: 'new.txt', mimeType: 'text/plain',
      sizeBytes: 5, originalSizeBytes: 5, contentHash: 'h', extractorVersion: 'passthrough@1',
      uploadedAt: new Date(), uploadedBy: 'u-1',
    })
    const onChange = vi.fn()
    const { container } = renderSection({ onChange })
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File(['hello'], 'new.txt', { type: 'text/plain' })
    await userEvent.upload(input, file)
    await waitFor(() => {
      expect(applicationsAPI.uploadReferenceDoc).toHaveBeenCalledWith('app-1', file)
    })
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('exposes the `multiple` attribute on the hidden file input', () => {
    // OS picker honors the attribute → users can shift-click /
    // ctrl-click multiple files at once. Drag-drop multi-file is
    // covered separately below.
    const { container } = renderSection()
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    expect(input.multiple).toBe(true)
  })

  it('accepts .pdf in the hidden file input accept attribute', () => {
    // The accept attribute is the load-bearing signal that the OS
    // picker offers PDFs alongside the other supported formats. The
    // server's MIME + extension check is the authoritative gate;
    // this assertion just pins the UI side of the contract so a
    // future refactor doesn't silently drop .pdf from the allowlist.
    const { container } = renderSection()
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    expect(input.accept).toContain('.pdf')
    expect(input.accept).toContain('application/pdf')
  })

  it('offers Excel workbooks in the picker, and names Excel in the link hint', () => {
    const { container } = renderSection()
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    expect(input.accept).toContain('.xlsx')
    expect(input.accept).toContain('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')

    fireEvent.click(screen.getByRole('button', { name: 'Add link' }))
    expect(
      screen.getByText(
        'We read the page once and save a copy of its text. Works with a web page, or a PDF, Word, Excel, Markdown, text, CSV, or .feature file at a link.',
      ),
    ).toBeInTheDocument()
  })

  it('surfaces the server error inline on upload failure', async () => {
    vi.mocked(applicationsAPI.uploadReferenceDoc).mockRejectedValueOnce(
      new Error('Per-file cap exceeded (5 MB)'),
    )
    const onChange = vi.fn()
    const { container } = renderSection({ onChange })
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File(['x'], 'huge.txt', { type: 'text/plain' })
    await userEvent.upload(input, file)
    await screen.findByText(/Per-file cap exceeded \(5 MB\)/)
    expect(onChange).not.toHaveBeenCalled()
  })
})

describe('ReferenceDocsSection — delete', () => {
  it('confirms, then deletes the right doc by id and refreshes via onChange', async () => {
    vi.mocked(applicationsAPI.deleteReferenceDoc).mockResolvedValueOnce(undefined)
    const onChange = vi.fn()
    renderSection({
      docs: [makeDoc({ id: 'd1', filename: 'spec.md' })],
      onChange,
    })
    await userEvent.click(screen.getByLabelText('Remove spec.md'))
    // Confirmation gate. The mutation only fires after the
    // destructive primary in the themed dialog is clicked.
    expect(await screen.findByText(/Delete this reference document\?/i)).toBeInTheDocument()
    expect(applicationsAPI.deleteReferenceDoc).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Delete document' }))
    await waitFor(() => {
      expect(applicationsAPI.deleteReferenceDoc).toHaveBeenCalledWith('app-1', 'd1')
    })
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('does NOT delete when the user cancels the confirm dialog', async () => {
    const onChange = vi.fn()
    renderSection({
      docs: [makeDoc({ id: 'd1', filename: 'spec.md' })],
      onChange,
    })
    await userEvent.click(screen.getByLabelText('Remove spec.md'))
    await screen.findByText(/Delete this reference document\?/i)
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(applicationsAPI.deleteReferenceDoc).not.toHaveBeenCalled()
    expect(onChange).not.toHaveBeenCalled()
  })
})

describe('ReferenceDocsSection — concurrent-upload guard', () => {
  it('ignores a second drop while an upload is already in flight', async () => {
    // First upload's promise stays unresolved so we can observe the
    // guard kicking in on the second drop.
    let resolveFirst: (v: ReferenceDocMeta) => void = () => {}
    vi.mocked(applicationsAPI.uploadReferenceDoc).mockImplementationOnce(
      () => new Promise((res) => { resolveFirst = res }),
    )
    const onChange = vi.fn()
    renderSection({ onChange })
    const dropTarget = screen.getByText(/Drop files here/i).closest('div')!.parentElement!
    const file1 = new File(['a'], 'first.txt', { type: 'text/plain' })
    const file2 = new File(['b'], 'second.txt', { type: 'text/plain' })
    fireEvent.drop(dropTarget, { dataTransfer: { files: [file1] } })
    await waitFor(() => {
      expect(applicationsAPI.uploadReferenceDoc).toHaveBeenCalledTimes(1)
    })
    // Second drop while the first is still in flight — must be ignored.
    fireEvent.drop(dropTarget, { dataTransfer: { files: [file2] } })
    // Give React a tick to schedule any (incorrect) follow-up call.
    await new Promise((r) => setTimeout(r, 0))
    expect(applicationsAPI.uploadReferenceDoc).toHaveBeenCalledTimes(1)
    // Resolving the first one releases the guard.
    resolveFirst({
      id: 'd1', filename: 'first.txt', mimeType: 'text/plain',
      sizeBytes: 1, originalSizeBytes: 1, contentHash: 'h', extractorVersion: 'passthrough@1',
      uploadedAt: new Date(), uploadedBy: 'u-1',
    })
    await waitFor(() => { expect(onChange).toHaveBeenCalledTimes(1) })
  })
})

describe('ReferenceDocsSection — drag-drop', () => {
  it('routes a dropped file through the same upload path', async () => {
    vi.mocked(applicationsAPI.uploadReferenceDoc).mockResolvedValueOnce({
      id: 'd-new', filename: 'dropped.md', mimeType: 'text/markdown',
      sizeBytes: 3, originalSizeBytes: 3, contentHash: 'h', extractorVersion: 'passthrough@1',
      uploadedAt: new Date(), uploadedBy: 'u-1',
    })
    const onChange = vi.fn()
    renderSection({ onChange })
    // The drop target is the bordered panel wrapping the empty-state
    // hint. Querying by text + climbing to the styled parent is the
    // cleanest way to reach it without coupling to class names.
    const dropTarget = screen.getByText(/Drop files here/i).closest('div')!.parentElement!
    const file = new File(['md'], 'dropped.md', { type: 'text/markdown' })
    fireEvent.drop(dropTarget, {
      dataTransfer: { files: [file] },
    })
    await waitFor(() => {
      expect(applicationsAPI.uploadReferenceDoc).toHaveBeenCalledWith('app-1', file)
    })
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('routes a multi-file drop sequentially through the upload API and calls onChange once', async () => {
    // Two files dropped at once — the upload path should call the
    // API for each, in order, and fire `onChange` exactly once at
    // the end (not per-file) so the parent list re-renders just
    // once.
    vi.mocked(applicationsAPI.uploadReferenceDoc)
      .mockResolvedValueOnce({
        id: 'd1', filename: 'one.md', mimeType: 'text/markdown',
        sizeBytes: 1, originalSizeBytes: 1, contentHash: 'h', extractorVersion: 'passthrough@1',
        uploadedAt: new Date(), uploadedBy: 'u-1',
      })
      .mockResolvedValueOnce({
        id: 'd2', filename: 'two.md', mimeType: 'text/markdown',
        sizeBytes: 1, originalSizeBytes: 1, contentHash: 'h', extractorVersion: 'passthrough@1',
        uploadedAt: new Date(), uploadedBy: 'u-1',
      })
    const onChange = vi.fn()
    renderSection({ onChange })
    const dropTarget = screen.getByText(/Drop files here/i).closest('div')!.parentElement!
    const file1 = new File(['a'], 'one.md', { type: 'text/markdown' })
    const file2 = new File(['b'], 'two.md', { type: 'text/markdown' })
    fireEvent.drop(dropTarget, { dataTransfer: { files: [file1, file2] } })
    await waitFor(() => {
      expect(applicationsAPI.uploadReferenceDoc).toHaveBeenCalledTimes(2)
    })
    // First call argued one.md, second argued two.md — sequential
    // ordering (rather than `Promise.all`) is load-bearing for the
    // server's atomic cap-check.
    expect(applicationsAPI.uploadReferenceDoc).toHaveBeenNthCalledWith(1, 'app-1', file1)
    expect(applicationsAPI.uploadReferenceDoc).toHaveBeenNthCalledWith(2, 'app-1', file2)
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('on partial multi-file failure surfaces a rolled-up error listing each failing file', async () => {
    // First succeeds, second is rejected by the cap. Error panel
    // should list the failure with the file's name + the server's
    // message; onChange should still fire because at least one
    // file uploaded (the parent needs to refresh to show it).
    vi.mocked(applicationsAPI.uploadReferenceDoc)
      .mockResolvedValueOnce({
        id: 'd1', filename: 'small.md', mimeType: 'text/markdown',
        sizeBytes: 1, originalSizeBytes: 1, contentHash: 'h', extractorVersion: 'passthrough@1',
        uploadedAt: new Date(), uploadedBy: 'u-1',
      })
      .mockRejectedValueOnce(new Error('Total file-size cap exceeded'))
    const onChange = vi.fn()
    renderSection({ onChange })
    const dropTarget = screen.getByText(/Drop files here/i).closest('div')!.parentElement!
    const file1 = new File(['a'], 'small.md', { type: 'text/markdown' })
    const file2 = new File(['b'.repeat(1024)], 'huge.md', { type: 'text/markdown' })
    fireEvent.drop(dropTarget, { dataTransfer: { files: [file1, file2] } })
    await screen.findByText(/1 of 2 uploaded/)
    expect(screen.getByText(/huge\.md: Total file-size cap exceeded/)).toBeInTheDocument()
    expect(onChange).toHaveBeenCalledTimes(1)
    // A batch can list any number of files, so the message has a fixed
    // height and takes focus for the keyboard to scroll it.
    expect(screen.getByRole('alert')).toHaveClass('max-h-64', 'overflow-y-auto')
    expect(screen.getByRole('alert')).toHaveAttribute('tabindex', '0')
  })

  it('surfaces a refresh failure when at least one upload succeeded', async () => {
    // The upload succeeds but the parent's `onChange` (which
    // re-fetches the app) rejects with a network error. The error
    // panel should append a "Uploaded N file(s) but failed to
    // refresh: …" line so the user knows the upload landed but
    // the displayed list may be stale.
    vi.mocked(applicationsAPI.uploadReferenceDoc).mockResolvedValueOnce({
      id: 'd-new', filename: 'ok.md', mimeType: 'text/markdown',
      sizeBytes: 1, originalSizeBytes: 1, contentHash: 'h', extractorVersion: 'passthrough@1',
      uploadedAt: new Date(), uploadedBy: 'u-1',
    })
    const onChange = vi.fn().mockRejectedValueOnce(new Error('Network down'))
    renderSection({ onChange })
    const dropTarget = screen.getByText(/Drop files here/i).closest('div')!.parentElement!
    const file = new File(['ok'], 'ok.md', { type: 'text/markdown' })
    fireEvent.drop(dropTarget, { dataTransfer: { files: [file] } })
    await screen.findByText(/Uploaded 1 file but failed to refresh: Network down/)
    // The upload itself completed so the in-flight guard should
    // have been released — verify by ensuring the button is no
    // longer in "Uploading…" state.
    expect(screen.queryByText('Uploading…')).toBeNull()
  })

  it('skips the refresh when every file in a multi-file drop fails', async () => {
    vi.mocked(applicationsAPI.uploadReferenceDoc)
      .mockRejectedValueOnce(new Error('Unsupported format'))
      .mockRejectedValueOnce(new Error('Unsupported format'))
    const onChange = vi.fn()
    renderSection({ onChange })
    const dropTarget = screen.getByText(/Drop files here/i).closest('div')!.parentElement!
    const file1 = new File(['a'], 'bad1.bin', { type: 'application/octet-stream' })
    const file2 = new File(['b'], 'bad2.bin', { type: 'application/octet-stream' })
    fireEvent.drop(dropTarget, { dataTransfer: { files: [file1, file2] } })
    await screen.findByText(/0 of 2 uploaded/)
    expect(onChange).not.toHaveBeenCalled()
  })
})

describe('ReferenceDocsSection — extraction-status pill', () => {
  it('renders no pill for docs with undefined or done extractionStatus', () => {
    // Two doc rows: one legacy (status undefined), one completed
    // (status 'done'). Neither should show a pill — the row reads
    // as plain "this doc is ready" without visual clutter.
    renderSection({
      docs: [
        makeDoc({ id: 'legacy', filename: 'legacy.md' }),
        makeDoc({ id: 'done', filename: 'done.md', extractionStatus: 'done' }),
      ],
    })
    expect(screen.queryByText(/Queued/i)).toBeNull()
    expect(screen.queryByText(/Extracting/i)).toBeNull()
    expect(screen.queryByText(/Failed/i)).toBeNull()
  })

  it('renders a "Queued" pill for pending docs', () => {
    renderSection({
      docs: [makeDoc({ id: 'q', filename: 'queued.pdf', extractionStatus: 'pending' })],
    })
    expect(screen.getByText('Queued')).toBeInTheDocument()
  })

  it('renders an "Extracting…" pill for in-progress docs', () => {
    renderSection({
      docs: [makeDoc({ id: 'x', filename: 'busy.pdf', extractionStatus: 'extracting' })],
    })
    // Ellipsis-character match — copy uses the Unicode HORIZONTAL
    // ELLIPSIS character rather than "...". Matching the literal so
    // a future change to either form trips the test.
    expect(screen.getByText('Extracting…')).toBeInTheDocument()
  })

  it('renders a clickable "Failed" pill that toggles a plain reason + Retry button, never the raw error', async () => {
    renderSection({
      docs: [
        makeDoc({
          id: 'f',
          filename: 'broken.pdf',
          extractionStatus: 'failed',
          extractionFailureReason: 'AI_APICallError: 429 Too Many Requests',
          extractionFailureKind: 'busy',
          extractionTries: 2,
        }),
      ],
    })
    // Collapsed by default — the reason is not in the DOM until expanded.
    expect(screen.queryByText(/Model provider busy/)).toBeNull()
    expect(screen.queryByRole('button', { name: /Retry extraction for broken\.pdf/i })).toBeNull()

    // Click the pill to expand.
    await userEvent.click(screen.getByRole('button', { name: /failed/i }))

    expect(screen.getByText('Model provider busy after 2 tries.')).toBeInTheDocument()
    expect(screen.queryByText(/AI_APICallError/)).toBeNull()
    expect(screen.getByRole('button', { name: /Retry extraction for broken\.pdf/i })).toBeInTheDocument()

    // Click again to collapse.
    await userEvent.click(screen.getByRole('button', { name: /failed/i }))
    expect(screen.queryByText(/Model provider busy/)).toBeNull()
  })

  it('shows a general line, not the stored error, for a failure saved before failure kinds', async () => {
    renderSection({
      docs: [
        makeDoc({
          id: 'f2',
          filename: 'mystery.pdf',
          extractionStatus: 'failed',
          extractionFailureReason: 'No object generated: the model did not return a response.',
        }),
      ],
    })
    await userEvent.click(screen.getByRole('button', { name: /failed/i }))
    expect(screen.getByText('Reading this document failed.')).toBeInTheDocument()
    expect(screen.queryByText(/No object generated/)).toBeNull()
  })

  it('shows how far a read in rounds has got', () => {
    renderSection({
      docs: [makeDoc({
        id: 'big', filename: 'big.docx', extractionStatus: 'extracting',
        readProgress: { partIds: Array.from({ length: 120 }, (_, i) => `p${i}`), partsDone: 40, roundSize: 6 },
      })],
    })
    expect(screen.getByText('Reading · 40 of 120 requirements')).toBeInTheDocument()
  })

  it('shows Finding requirements while the parts are found, and Extracting for a one-round read', () => {
    renderSection({
      docs: [
        makeDoc({ id: 'a', filename: 'a.pdf', extractionStatus: 'extracting', readProgress: { partIds: [], partsDone: 0, roundSize: 6 } }),
        makeDoc({ id: 'b', filename: 'b.pdf', extractionStatus: 'extracting', readProgress: { partIds: ['p1', 'p2'], partsDone: 0, roundSize: 6 } }),
      ],
    })
    expect(screen.getByText('Finding requirements…')).toBeInTheDocument()
    expect(screen.getByText('Extracting…')).toBeInTheDocument()
  })

  it('offers Read the rest for a read that stopped part-way, and it carries on rather than starting over', async () => {
    vi.mocked(applicationsAPI.reproposeForDoc).mockResolvedValueOnce({ deletedExisting: 0 })
    renderSection({
      docs: [makeDoc({
        id: 'half', filename: 'half.docx', extractionStatus: 'failed',
        extractionFailureKind: 'no-response', extractionTries: 2,
        readProgress: { partIds: Array.from({ length: 120 }, (_, i) => `p${i}`), partsDone: 40, roundSize: 6 },
      })],
    })
    await userEvent.click(screen.getByRole('button', { name: /failed/i }))
    expect(screen.getByText(
      'Stopped after 40 of 120 requirements: no response from model after 2 tries. The 40 already read are kept.',
    )).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /Read the rest of half\.docx/i }))
    await waitFor(() => {
      expect(applicationsAPI.reproposeForDoc).toHaveBeenCalledWith('app-1', 'half', { continue: true })
    })
  })

  it('carries on a first round that failed, instead of starting over and losing its smaller size', async () => {
    vi.mocked(applicationsAPI.reproposeForDoc).mockResolvedValueOnce({ deletedExisting: 0 })
    renderSection({
      docs: [makeDoc({
        id: 'first', filename: 'first.docx', extractionStatus: 'failed', extractionFailureKind: 'no-response', extractionTries: 2,
        readProgress: { partIds: ['p1', 'p2', 'p3'], partsDone: 0, roundSize: 1 },
      })],
    })
    await userEvent.click(screen.getByRole('button', { name: /failed/i }))
    await userEvent.click(screen.getByRole('button', { name: /Retry extraction for first\.docx/i }))
    await waitFor(() => {
      expect(applicationsAPI.reproposeForDoc).toHaveBeenCalledWith('app-1', 'first', { continue: true })
    })
  })

  it('shows a retrying document as amber with why and when, and offers no Retry', () => {
    renderSection({
      docs: [
        makeDoc({
          id: 'r',
          filename: 'slow.pdf',
          extractionStatus: 'retrying',
          extractionFailureReason: 'No object generated: the model did not return a response.',
          extractionFailureKind: 'no-response',
          extractionRetryAt: new Date(Date.now() + 110_000).toISOString(),
        }),
      ],
    })
    expect(screen.getByText('Retrying')).toBeInTheDocument()
    expect(screen.getByText('No response from model, retrying in 2 mins')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /failed/i })).toBeNull()
    expect(screen.queryByRole('button', { name: /Retry extraction/i })).toBeNull()
    expect(screen.queryByText(/No object generated/)).toBeNull()
  })

  it('Retry button calls reproposeForDoc with the right ids and triggers onChange', async () => {
    vi.mocked(applicationsAPI.reproposeForDoc).mockResolvedValueOnce({ deletedExisting: 0 })
    const onChange = vi.fn()
    renderSection({
      docs: [
        makeDoc({
          id: 'f3',
          filename: 'fail.pdf',
          extractionStatus: 'failed',
          extractionFailureReason: 'Transient network error',
        }),
      ],
      onChange,
    })
    await userEvent.click(screen.getByRole('button', { name: /failed/i }))
    await userEvent.click(screen.getByRole('button', { name: /Retry extraction for fail\.pdf/i }))
    await waitFor(() => {
      expect(applicationsAPI.reproposeForDoc).toHaveBeenCalledWith('app-1', 'f3', {})
    })
    expect(onChange).toHaveBeenCalledTimes(1)
    // After Retry the row collapses (the prior failure reason is
    // no longer relevant once a fresh attempt is in flight).
    expect(screen.queryByText('Transient network error')).toBeNull()
  })

  it('surfaces a retry failure inline without collapsing the row', async () => {
    vi.mocked(applicationsAPI.reproposeForDoc).mockRejectedValueOnce(
      new Error('Service temporarily unavailable'),
    )
    const onChange = vi.fn()
    renderSection({
      docs: [
        makeDoc({
          id: 'f4',
          filename: 'flaky.pdf',
          extractionStatus: 'failed',
          extractionFailureReason: 'Original failure',
        }),
      ],
      onChange,
    })
    await userEvent.click(screen.getByRole('button', { name: /failed/i }))
    await userEvent.click(screen.getByRole('button', { name: /Retry extraction for flaky\.pdf/i }))
    await screen.findByText(/Service temporarily unavailable/)
    expect(onChange).not.toHaveBeenCalled()
  })
})

// ── Add / Refresh by link ─────────────────────────────────

/** A link-sourced reference doc row. */
function makeLinkDoc(overrides: Partial<ReferenceDoc> = {}): ReferenceDoc {
  return makeDoc({
    id: 'link-1',
    filename: 'Search requirements',
    mimeType: 'text/html',
    origin: 'link',
    sourceUrl: 'https://wiki.acme.com/qa/search',
    fetchedAt: '2026-07-20T00:00:00.000Z',
    ...overrides,
  })
}

describe('ReferenceDocsSection — add a link', () => {
  it('opens the composer and submits a link, then refreshes the parent', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    vi.mocked(applicationsAPI.addReferenceDocLink).mockResolvedValueOnce(
      {} as ReferenceDocMeta,
    )
    renderSection({ onChange })

    await user.click(screen.getByRole('button', { name: 'Add link' }))
    await user.type(
      screen.getByPlaceholderText(/paste a link/i),
      'https://wiki.acme.com/qa/search',
    )
    await user.click(screen.getByRole('button', { name: /^add$/i }))

    await waitFor(() =>
      expect(applicationsAPI.addReferenceDocLink).toHaveBeenCalledWith(
        'app-1',
        'https://wiki.acme.com/qa/search',
      ),
    )
    expect(onChange).toHaveBeenCalled()
  })

  it('surfaces the server reason when an add is refused', async () => {
    const user = userEvent.setup()
    vi.mocked(applicationsAPI.addReferenceDocLink).mockRejectedValueOnce(
      new Error('That link is already saved here. Use Refresh from link to re-read it.'),
    )
    renderSection()
    await user.click(screen.getByRole('button', { name: 'Add link' }))
    await user.type(screen.getByPlaceholderText(/paste a link/i), 'https://x/')
    await user.click(screen.getByRole('button', { name: /^add$/i }))
    expect(await screen.findByText(/already saved here/i)).toBeInTheDocument()
  })
})

describe('ReferenceDocsSection — link rows', () => {
  it('renders the link, the saved-on date, and a Refresh action', () => {
    renderSection({ docs: [makeLinkDoc()] })
    expect(screen.getByText('https://wiki.acme.com/qa/search')).toBeInTheDocument()
    // The row's label says Link, so the date reads "Saved <date>".
    expect(screen.getByText(/^Saved \w+ \d+, 2026$/)).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: /Refresh Search requirements from its link/i }),
    ).toBeInTheDocument()
  })

  it('Refresh from link calls the API and refreshes the parent', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    vi.mocked(applicationsAPI.refreshReferenceDocLink).mockResolvedValueOnce({
      suggestionsStale: false,
    })
    renderSection({ docs: [makeLinkDoc()], onChange })
    await user.click(
      screen.getByRole('button', { name: /Refresh Search requirements from its link/i }),
    )
    await waitFor(() =>
      expect(applicationsAPI.refreshReferenceDocLink).toHaveBeenCalledWith('app-1', 'link-1'),
    )
    expect(onChange).toHaveBeenCalled()
  })

  it('shows the content-changed nudge and Re-propose reuses reproposeForDoc', async () => {
    const user = userEvent.setup()
    vi.mocked(applicationsAPI.reproposeForDoc).mockResolvedValueOnce({ deletedExisting: 0 })
    renderSection({ docs: [makeLinkDoc({ suggestionsStale: true })] })
    expect(screen.getByText(/content changed/i)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /re-propose to update/i }))
    await waitFor(() =>
      expect(applicationsAPI.reproposeForDoc).toHaveBeenCalledWith('app-1', 'link-1', {}),
    )
  })

  it('does not render link provenance for an upload doc', () => {
    renderSection({ docs: [makeDoc({ id: 'up-1', filename: 'plain.md', origin: 'upload' })] })
    expect(screen.queryByText(/^Saved /)).not.toBeInTheDocument()
    expect(screen.queryByText('Link')).not.toBeInTheDocument()
  })
})

/**
 * What a finished row says.
 *
 * Before this, `done` rendered nothing: a doc that produced twelve
 * tests and one that produced none were indistinguishable, and there
 * was nothing to click.
 */
describe('ReferenceDocsSection — extraction results', () => {
  it('shows the count and a View link when the doc produced suggestions', () => {
    renderSection({
      // A variant is a precondition for the link: the destination
      // refuses to render without one.
      selectedVariantId: 'v-7',
      docs: [makeDoc({ id: 'doc-9', extractionStatus: 'done', candidateCount: 12 })],
    })
    expect(screen.getByText(/12 tests found/)).toBeInTheDocument()
    const view = screen.getByRole('link', { name: 'View' })
    expect(view).toHaveAttribute(
      'href',
      expect.stringContaining('referenceDocId=doc-9'),
    )
    expect(view.getAttribute('href')).toContain('stage=proposed')
    expect(view.getAttribute('href')).toContain('appId=app-1')
  })

  it('carries the selected variant so the link does not land on the entry-barrier', () => {
    // Tests -> Proposed renders "pick from the header" unless an app
    // AND a variant are both selected, so an app-only link would drop
    // the user there instead of on their filtered list.
    renderSection({
      selectedVariantId: 'v-7',
      docs: [makeDoc({ id: 'doc-9', extractionStatus: 'done', candidateCount: 3 })],
    })
    const href = screen.getByRole('link', { name: 'View' }).getAttribute('href') ?? ''
    expect(href).toContain('appId=app-1')
    expect(href).toContain('variantId=v-7')
  })

  it('states the count but offers no link when there is no variant to land on', () => {
    // Tests -> Proposed refuses to render without a selected variant.
    // An app whose variants list is empty clears the global selection,
    // so a link here would land on "Pick an app and variant" — advice
    // the user cannot act on, because none exists. The count is still
    // true and useful, so it stays.
    renderSection({
      docs: [makeDoc({ id: 'doc-9', extractionStatus: 'done', candidateCount: 3 })],
    })
    expect(screen.getByText(/3 tests found/)).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'View' })).not.toBeInTheDocument()
  })

  it('still says "No tests found" when there is no variant', () => {
    renderSection({
      docs: [makeDoc({ extractionStatus: 'done', candidateCount: 0 })],
    })
    expect(screen.getByText('No tests found')).toBeInTheDocument()
  })

  it('says one test, singular, for a single suggestion', () => {
    renderSection({
      selectedVariantId: 'v-7',
      docs: [makeDoc({ extractionStatus: 'done', candidateCount: 1 })],
    })
    expect(screen.getByText(/1 test found/)).toBeInTheDocument()
    expect(screen.queryByText(/1 tests found/)).not.toBeInTheDocument()
  })

  it('says so plainly, with nothing to click, when the doc produced none', () => {
    renderSection({
      docs: [makeDoc({ extractionStatus: 'done', candidateCount: 0 })],
    })
    expect(screen.getByText('No tests found')).toBeInTheDocument()
    // A glossary legitimately yields nothing — there is no action to
    // offer, and offering one would invite a pointless re-extraction.
    expect(screen.queryByRole('link', { name: 'View' })).not.toBeInTheDocument()
  })

  it('stays silent when the backend did not send a count', () => {
    // An older response shape. Saying "No tests found" here would be a
    // lie about a doc that may well have produced plenty.
    renderSection({
      docs: [makeDoc({ extractionStatus: 'done', candidateCount: undefined })],
    })
    expect(screen.queryByText('No tests found')).not.toBeInTheDocument()
    expect(screen.queryByText(/tests found/)).not.toBeInTheDocument()
  })

  it('leaves the in-progress and failed states alone', () => {
    renderSection({
      docs: [
        makeDoc({ id: 'd1', filename: 'a.pdf', extractionStatus: 'pending', candidateCount: 0 }),
        makeDoc({ id: 'd2', filename: 'b.pdf', extractionStatus: 'extracting', candidateCount: 0 }),
        makeDoc({ id: 'd3', filename: 'c.pdf', extractionStatus: 'failed', candidateCount: 0 }),
      ],
    })
    expect(screen.getByText('Queued')).toBeInTheDocument()
    expect(screen.getByText(/Extracting/)).toBeInTheDocument()
    expect(screen.getByText(/Failed/)).toBeInTheDocument()
    // None of the three is finished, so none claims a result — even
    // though a count of 0 was supplied alongside each.
    expect(screen.queryByText('No tests found')).not.toBeInTheDocument()
  })
})

/**
 * The per-document kinds control.
 *
 * The choice lives on each document now: a doc with no override suggests
 * the default, every kind; an override lists its kinds and is edited inline.
 * The last box cannot be unticked — a document that suggests nothing has
 * no use.
 */
describe('ReferenceDocsSection — per-document kinds of tests', () => {
  it('reads "Positive, Negative, Edge case (default)" for a document with no override', () => {
    renderSection({ docs: [makeDoc()] })
    // Scoped to the row: the line above the list names the same kinds.
    const suggestingRow = screen.getByText('Suggesting').parentElement!
    expect(within(suggestingRow).getByText('Positive, Negative, Edge case')).toBeInTheDocument()
    expect(within(suggestingRow).getByText('(default)')).toBeInTheDocument()
    expect(screen.queryByText('custom')).not.toBeInTheDocument()
  })

  it('lists an override and marks it custom', () => {
    renderSection({ docs: [makeDoc({ proposerIntents: ['happy-path', 'negative'] })] })
    expect(screen.getByText('Positive, Negative')).toBeInTheDocument()
    expect(screen.getByText('custom')).toBeInTheDocument()
  })

  it('opens the three-box editor on Edit and saves an override', async () => {
    const onChange = vi.fn()
    ;(applicationsAPI.setReferenceDocKinds as ReturnType<typeof vi.fn>).mockResolvedValue(undefined)
    renderSection({ docs: [makeDoc()], onChange })
    fireEvent.click(screen.getByText('Edit'))
    // Every kind is pre-checked: the current effective default.
    expect(screen.getByLabelText(/Positive/)).toBeChecked()
    expect(screen.getByLabelText(/Negative/)).toBeChecked()
    expect(screen.getByLabelText(/Edge case/)).toBeChecked()
    fireEvent.click(screen.getByLabelText(/Edge case/))
    fireEvent.click(screen.getByText('Done'))
    await waitFor(() => expect(applicationsAPI.setReferenceDocKinds).toHaveBeenCalledTimes(1))
    // Canonical order, not click order.
    expect(applicationsAPI.setReferenceDocKinds).toHaveBeenCalledWith('app-1', 'doc-1', ['happy-path', 'negative'])
    expect(onChange).toHaveBeenCalled()
  })

  it('saves Positive only as the document\'s own setting, now that it is not the default', async () => {
    ;(applicationsAPI.setReferenceDocKinds as ReturnType<typeof vi.fn>).mockResolvedValue(undefined)
    renderSection({ docs: [makeDoc()] })
    fireEvent.click(screen.getByText('Edit'))
    fireEvent.click(screen.getByLabelText(/Negative/))
    fireEvent.click(screen.getByLabelText(/Edge case/))
    fireEvent.click(screen.getByText('Done'))
    await waitFor(() =>
      expect(applicationsAPI.setReferenceDocKinds).toHaveBeenCalledWith('app-1', 'doc-1', ['happy-path']),
    )
  })

  it('clears an override when Done picks exactly the default kinds', async () => {
    ;(applicationsAPI.setReferenceDocKinds as ReturnType<typeof vi.fn>).mockResolvedValue(undefined)
    renderSection({ docs: [makeDoc({ proposerIntents: ['happy-path'] })] })
    fireEvent.click(screen.getByText('Edit'))
    fireEvent.click(screen.getByLabelText(/Negative/))
    fireEvent.click(screen.getByLabelText(/Edge case/))
    fireEvent.click(screen.getByText('Done'))
    await waitFor(() =>
      expect(applicationsAPI.setReferenceDocKinds).toHaveBeenCalledWith('app-1', 'doc-1', null),
    )
  })

  it('spends no request when Done leaves a default document on the default', async () => {
    renderSection({ docs: [makeDoc()] })
    fireEvent.click(screen.getByText('Edit'))
    fireEvent.click(screen.getByText('Done'))
    await waitFor(() => expect(screen.queryByText('Done')).not.toBeInTheDocument())
    expect(applicationsAPI.setReferenceDocKinds).not.toHaveBeenCalled()
  })

  it('refuses to untick the last box', () => {
    renderSection({ docs: [makeDoc({ proposerIntents: ['happy-path'] })] })
    fireEvent.click(screen.getByText('Edit'))
    fireEvent.click(screen.getByLabelText(/Positive/))
    expect(screen.getByRole('alert')).toHaveTextContent(/at least one kind/i)
    expect(screen.getByLabelText(/Positive/)).toBeChecked()
  })

  it('clears an override with Use default', async () => {
    ;(applicationsAPI.setReferenceDocKinds as ReturnType<typeof vi.fn>).mockResolvedValue(undefined)
    renderSection({ docs: [makeDoc({ proposerIntents: ['negative'] })] })
    fireEvent.click(screen.getByText('Edit'))
    expect(screen.getByText('Use default (Positive, Negative, Edge case)')).toBeInTheDocument()
    fireEvent.click(screen.getByText(/Use default/))
    await waitFor(() =>
      expect(applicationsAPI.setReferenceDocKinds).toHaveBeenCalledWith('app-1', 'doc-1', null),
    )
  })

  it('shows the teach line above the list, naming the default kinds', () => {
    renderSection({ docs: [makeDoc()] })
    expect(screen.getByText(/Open any one to change what it suggests/)).toBeInTheDocument()
    expect(screen.getByText(/New documents and links suggest/)).toHaveTextContent(
      'New documents and links suggest Positive, Negative, Edge case tests.',
    )
  })
})

describe('ReferenceDocsSection — suggestions left out by the kinds', () => {
  it('gives the count instead of "No tests found" when the read kept none, with a Left out row', () => {
    renderSection({
      docs: [makeDoc({ extractionStatus: 'done', candidateCount: 0, skippedByKindCount: 15, proposerIntents: ['happy-path'] })],
    })
    expect(screen.queryByText('No tests found')).not.toBeInTheDocument()
    expect(screen.getByText('15 left out')).toBeInTheDocument()
    expect(screen.getByText('Left out')).toBeInTheDocument()
    expect(screen.getByText(/^For additional suggestions,/)).toHaveTextContent(
      'For additional suggestions, Edit settings, and read the document again.',
    )
  })

  it('opens the kinds editor from the Left out row', () => {
    renderSection({
      docs: [makeDoc({ extractionStatus: 'done', candidateCount: 0, skippedByKindCount: 1, proposerIntents: ['happy-path'] })],
    })
    const edits = screen.getAllByRole('button', { name: 'Edit' })
    fireEvent.click(edits[edits.length - 1])
    expect(screen.getByText('Kinds to suggest from this document')).toBeInTheDocument()
  })

  it('keeps the found count and adds the Left out row when some were kept', () => {
    renderSection({
      docs: [makeDoc({ extractionStatus: 'done', candidateCount: 9, skippedByKindCount: 6, proposerIntents: ['happy-path'] })],
    })
    expect(screen.getByText(/9 tests found/)).toBeInTheDocument()
    expect(screen.queryByText(/left out$/)).not.toBeInTheDocument()
    expect(screen.getByText('Left out')).toBeInTheDocument()
  })

  it('still says "No tests found" when nothing was found and nothing left out', () => {
    renderSection({ docs: [makeDoc({ extractionStatus: 'done', candidateCount: 0, skippedByKindCount: 0 })] })
    expect(screen.getByText('No tests found')).toBeInTheDocument()
    expect(screen.queryByText('Left out')).not.toBeInTheDocument()
  })

  it('hides the Left out row while a new read is under way', () => {
    renderSection({ docs: [makeDoc({ extractionStatus: 'extracting', skippedByKindCount: 15 })] })
    expect(screen.queryByText('Left out')).not.toBeInTheDocument()
  })
})

describe('ReferenceDocsSection — the out-of-date note while a re-read is under way', () => {
  for (const status of ['pending', 'extracting', 'retrying'] as const) {
    it(`is hidden while the read is ${status}`, () => {
      renderSection({ docs: [makeDoc({ suggestionsStale: true, staleReason: 'settings', extractionStatus: status })] })
      expect(screen.queryByText(/before you changed the kinds of tests/)).not.toBeInTheDocument()
    })
  }

  it('is hidden as soon as Re-propose is clicked, before the status comes back', async () => {
    let finish: () => void = () => {}
    ;(applicationsAPI.reproposeForDoc as ReturnType<typeof vi.fn>).mockImplementation(
      () => new Promise<void>(resolve => { finish = resolve }),
    )
    renderSection({ docs: [makeDoc({ suggestionsStale: true, staleReason: 'settings', extractionStatus: 'done' })] })
    fireEvent.click(screen.getByText('Re-propose to update'))
    await waitFor(() =>
      expect(screen.queryByText(/before you changed the kinds of tests/)).not.toBeInTheDocument(),
    )
    finish()
  })
})

describe('ReferenceDocsSection — why a document is out of date', () => {
  it('names a settings change as the cause', () => {
    renderSection({
      docs: [makeDoc({ suggestionsStale: true, staleReason: 'settings' })],
    })
    expect(screen.getByText(/before you changed the kinds of tests/)).toBeInTheDocument()
  })

  it('still names a content change as the cause', () => {
    renderSection({
      docs: [makeDoc({ origin: 'link', suggestionsStale: true, staleReason: 'content' })],
    })
    expect(screen.getByText(/Content changed since these proposed tests were made/)).toBeInTheDocument()
  })

  it('shows the nudge on an uploaded document, not only a linked one', () => {
    // A settings change makes every document stale, including uploads,
    // which the nudge used to skip entirely.
    renderSection({
      docs: [makeDoc({ origin: 'upload', suggestionsStale: true, staleReason: 'settings' })],
    })
    expect(screen.getByText(/before you changed the kinds of tests/)).toBeInTheDocument()
  })
})

describe('ReferenceDocsSection — a failed per-document kinds save', () => {
  it('tells the user instead of failing silently in the console', async () => {
    // The save reaches the network. Floating the promise would leave the
    // editor looking saved while the change never landed.
    ;(applicationsAPI.setReferenceDocKinds as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('Network request failed'),
    )
    renderSection({ docs: [makeDoc()] })

    fireEvent.click(screen.getByText('Edit'))
    fireEvent.click(screen.getByLabelText(/Negative/))
    fireEvent.click(screen.getByText('Done'))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/Couldn't update the kinds of test/)
    expect(alert).toHaveTextContent(/Network request failed/)
  })
})

describe('ReferenceDocsSection — embedded mode', () => {
  it('hides the intro sentence and the heading, keeps the actions and rows', () => {
    renderSection({ embedded: true, docs: [makeDoc({ id: 'd1', filename: 'spec.md' })] })
    // The "Manage sources" control frames this now, so its own heading
    // and teaching sentence are dropped.
    expect(screen.queryByText('Reference documents')).toBeNull()
    expect(screen.queryByText(/New documents and links suggest/i)).toBeNull()
    // The add controls and the document row are unchanged.
    expect(screen.getByRole('button', { name: 'Add link' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Upload/i })).toBeInTheDocument()
    expect(screen.getByText('spec.md')).toBeInTheDocument()
  })

  it('shows the intro and heading when not embedded', () => {
    renderSection({ docs: [makeDoc({ id: 'd1', filename: 'spec.md' })] })
    expect(screen.getByText('Reference documents')).toBeInTheDocument()
    expect(screen.getByText(/New documents and links suggest/i)).toBeInTheDocument()
  })

  it('with no documents, shows the empty drop box only after Upload document is pressed', async () => {
    renderSection({ embedded: true })
    expect(screen.queryByText('No reference docs yet')).toBeNull()
    expect(screen.getByRole('button', { name: 'Add link' })).toBeInTheDocument()

    // The picker is the hidden file input; pressing the button still opens it.
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    const pick = vi.spyOn(input, 'click')
    await userEvent.click(screen.getByRole('button', { name: 'Upload document' }))
    expect(pick).toHaveBeenCalledTimes(1)
    // No file was chosen, and the box stays so files can be dropped on it.
    expect(screen.getByText('No reference docs yet')).toBeInTheDocument()
    expect(screen.getByText(/Best for: Gherkin/)).toBeInTheDocument()
  })

  it('takes a dropped file on the box that Upload document showed', async () => {
    vi.mocked(applicationsAPI.uploadReferenceDoc).mockResolvedValueOnce({
      id: 'd-new', filename: 'dropped.md', mimeType: 'text/markdown',
      sizeBytes: 3, originalSizeBytes: 3, contentHash: 'h', extractorVersion: 'passthrough@1',
      uploadedAt: new Date(), uploadedBy: 'u-1',
    })
    renderSection({ embedded: true })
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    vi.spyOn(input, 'click').mockImplementation(() => {})
    await userEvent.click(screen.getByRole('button', { name: 'Upload document' }))
    const dropTarget = screen.getByText(/Drop files here/i).closest('div')!.parentElement!
    const file = new File(['md'], 'dropped.md', { type: 'text/markdown' })
    fireEvent.drop(dropTarget, { dataTransfer: { files: [file] } })
    await waitFor(() => {
      expect(applicationsAPI.uploadReferenceDoc).toHaveBeenCalledWith('app-1', file)
    })
  })

  it('keeps the document list when embedded', () => {
    renderSection({ embedded: true, docs: [makeDoc({ id: 'd1', filename: 'spec.md' })] })
    expect(screen.getByText('spec.md')).toBeInTheDocument()
    expect(screen.queryByText('No reference docs yet')).toBeNull()
  })
})

describe('ReferenceDocsSection — the button row and its slots', () => {
  it('names the upload button for the kind of source it adds', () => {
    renderSection()
    expect(screen.getByRole('button', { name: 'Upload document' })).toBeInTheDocument()
  })

  it('says Uploading… while a file uploads', async () => {
    vi.mocked(applicationsAPI.uploadReferenceDoc).mockReturnValueOnce(new Promise(() => {}))
    renderSection()
    const dropTarget = screen.getByText(/Drop files here/i).closest('div')!.parentElement!
    fireEvent.drop(dropTarget, { dataTransfer: { files: [new File(['a'], 'a.md', { type: 'text/markdown' })] } })
    const button = await screen.findByRole('button', { name: 'Uploading…' })
    expect(button).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Upload document' })).toBeNull()
  })

  it('puts more buttons after Upload document, and the slot below right under the row', () => {
    renderSection({
      docs: [makeDoc({ id: 'd1', filename: 'spec.md' })],
      moreActions: <button type="button">Extra</button>,
      belowActions: <p>Under the row</p>,
    })
    const upload = screen.getByRole('button', { name: 'Upload document' })
    const extra = screen.getByRole('button', { name: 'Extra' })
    // Same row, after Upload document. Each button sits in the wrapper
    // that shows its tip.
    const uploadSlot = upload.parentElement!
    expect(extra.parentElement).toBe(uploadSlot.parentElement)
    expect(uploadSlot.nextElementSibling).toBe(extra)
    // Right under the row, before the documents.
    const below = screen.getByText('Under the row')
    expect(below.previousElementSibling).toContainElement(upload)
    expect(below.compareDocumentPosition(screen.getByText('spec.md')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})

describe('ReferenceDocsSection — the tip on each button', () => {
  it('names the action on each button, and shows a tip on pointer or keyboard focus', async () => {
    const user = userEvent.setup()
    renderSection()
    const addLink = screen.getByRole('button', { name: 'Add link' })
    const upload = screen.getByRole('button', { name: 'Upload document' })
    expect(screen.queryByRole('tooltip')).toBeNull()

    await user.hover(addLink)
    expect(screen.getByRole('tooltip')).toHaveTextContent(
      'Paste a link to a web page or a file. We read it once and save a copy of its text.',
    )
    expect(addLink).toHaveAccessibleDescription(screen.getByRole('tooltip').textContent!)
    await user.unhover(addLink)
    expect(screen.queryByRole('tooltip')).toBeNull()

    fireEvent.focus(upload)
    expect(screen.getByRole('tooltip')).toHaveTextContent(
      'Add a file from your computer: .txt, .md, .csv, .docx, .xlsx, .pdf or .feature, up to 5 MB each. You can also drop files on the list.',
    )
    fireEvent.blur(upload)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('offers .csv in the file picker', () => {
    const { container } = renderSection()
    const accept = container.querySelector('input[type="file"]')!.getAttribute('accept')!.split(',')
    expect(accept).toEqual(expect.arrayContaining(['.txt', '.md', '.csv', '.docx', '.pdf', '.feature', 'text/csv']))
  })
})

describe("ReferenceDocsSection — a document's labeled rows", () => {
  const PARTS = [
    { id: 'p1', title: 'Search databases', quote: 'You can query three databases.' },
    { id: 'p2', title: 'Glossary', quote: 'Terms used in this guide.' },
  ]
  /** The labels in the left column of a document's rows, in order. */
  const rowLabels = (container: HTMLElement) =>
    Array.from(container.querySelectorAll('.grid-cols-\\[84px_1fr\\] > span:first-child')).map((el) => el.textContent)

  it('labels each row in a column, in order, for a link document with found parts', () => {
    const { container } = renderSection({
      docs: [makeLinkDoc({ extractionStatus: 'done', partsContentHash: 'hash', parts: PARTS })],
    })
    expect(rowLabels(container)).toEqual(['Suggesting', 'Counts as', 'Found', 'Link'])
    expect(screen.getByRole('button', { name: /found · Review/ })).toBeInTheDocument()
    expect(screen.getByLabelText('Added by link')).toBeInTheDocument()
    expect(screen.queryByLabelText('Uploaded file')).toBeNull()
  })

  it('leaves out Found while a document is read, and Link for an upload, which gets a file icon', () => {
    const { container } = renderSection({
      docs: [makeDoc({ id: 'up-1', filename: 'plain.md', origin: 'upload', extractionStatus: 'extracting', parts: PARTS })],
    })
    expect(rowLabels(container)).toEqual(['Suggesting', 'Counts as'])
    expect(screen.getByLabelText('Uploaded file')).toBeInTheDocument()
  })

  it('leaves out Found when the read found nothing', () => {
    const { container } = renderSection({ docs: [makeDoc({ extractionStatus: 'done', parts: [] })] })
    expect(rowLabels(container)).toEqual(['Suggesting', 'Counts as'])
  })

  it('keeps the Counts as control working without its own label', async () => {
    const user = userEvent.setup()
    vi.mocked(applicationsAPI.setReferenceDocCountsAs).mockResolvedValueOnce(undefined as never)
    renderSection({ docs: [makeDoc({ effectiveKind: 'reference', kindSource: 'suggested' })] })
    const group = screen.getByRole('group', { name: 'What spec.md counts as' })
    // The row holds the words "Counts as" once; the control adds none.
    expect(screen.getAllByText('Counts as')).toHaveLength(1)
    await user.click(within(group).getByRole('button', { name: 'Requirements' }))
    await waitFor(() => expect(applicationsAPI.setReferenceDocCountsAs).toHaveBeenCalled())
  })
})

/**
 * The "Counts as" line: what each document counts as, and who decided.
 * The server resolves the selected kind and its source; the row only
 * words it. Strings and hover text are the mockup's, word for word.
 */
describe('ReferenceDocsSection — what a document counts as', () => {
  const option = (name: string) => screen.getByRole('button', { name })

  beforeEach(() => {
    vi.mocked(applicationsAPI.setReferenceDocCountsAs).mockReset().mockResolvedValue(undefined)
  })

  it('selects the suggestion and shows its reason', () => {
    renderSection({
      docs: [makeDoc({
        suggestedKind: 'reference',
        suggestedKindReason: 'this reads like a how-to guide.',
        effectiveKind: 'reference',
        kindSource: 'suggested',
      })],
    })
    expect(screen.getByText('Counts as')).toBeInTheDocument()
    expect(option('Reference')).toHaveAttribute('aria-pressed', 'true')
    expect(option('Requirements')).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByText('Suggested by OttoTester: this reads like a how-to guide.')).toBeInTheDocument()
  })

  it('says only "Suggested by OttoTester." when the suggestion came without a reason', () => {
    renderSection({
      docs: [makeDoc({ suggestedKind: 'requirements', effectiveKind: 'requirements', kindSource: 'suggested' })],
    })
    expect(option('Requirements')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText('Suggested by OttoTester.')).toBeInTheDocument()
  })

  it('selects Reference with no note when nobody has said', () => {
    renderSection({ docs: [makeDoc({ effectiveKind: 'reference', kindSource: 'none' })] })
    expect(option('Reference')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByText(/Suggested by OttoTester/)).toBeNull()
    expect(screen.queryByText('You chose this.')).toBeNull()
  })

  it('selects Reference with no note when the server sent no kind at all', () => {
    renderSection({ docs: [makeDoc()] })
    expect(option('Reference')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByText(/Suggested by OttoTester/)).toBeNull()
    expect(screen.queryByText('You chose this.')).toBeNull()
  })

  it('shows "You chose this." for the user\'s own choice', () => {
    renderSection({
      docs: [makeDoc({ kind: 'defects', effectiveKind: 'defects', kindSource: 'user' })],
    })
    expect(option('Defects')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText('You chose this.')).toBeInTheDocument()
  })

  it('saves a click on the already-selected suggestion, which confirms it', async () => {
    const onChange = vi.fn()
    renderSection({
      onChange,
      docs: [makeDoc({ suggestedKind: 'reference', effectiveKind: 'reference', kindSource: 'suggested' })],
    })
    fireEvent.click(option('Reference'))
    await waitFor(() =>
      expect(applicationsAPI.setReferenceDocCountsAs).toHaveBeenCalledWith('app-1', 'doc-1', 'reference'),
    )
    await waitFor(() => expect(onChange).toHaveBeenCalled())
  })

  it('saves a click on Reference when nobody had said, so it becomes the user\'s choice', async () => {
    renderSection({ docs: [makeDoc({ effectiveKind: 'reference', kindSource: 'none' })] })
    fireEvent.click(option('Reference'))
    await waitFor(() =>
      expect(applicationsAPI.setReferenceDocCountsAs).toHaveBeenCalledWith('app-1', 'doc-1', 'reference'),
    )
  })

  it('does nothing when the user clicks their own existing choice', () => {
    renderSection({ docs: [makeDoc({ kind: 'defects', effectiveKind: 'defects', kindSource: 'user' })] })
    fireEvent.click(option('Defects'))
    expect(applicationsAPI.setReferenceDocCountsAs).not.toHaveBeenCalled()
  })

  it('saves a different kind and, once reloaded, shows it as the user\'s choice', async () => {
    const onChange = vi.fn()
    const before = makeDoc({ suggestedKind: 'reference', effectiveKind: 'reference', kindSource: 'suggested' })
    const { rerender } = renderSection({ onChange, docs: [before] })
    fireEvent.click(option('Requirements'))
    await waitFor(() =>
      expect(applicationsAPI.setReferenceDocCountsAs).toHaveBeenCalledWith('app-1', 'doc-1', 'requirements'),
    )
    await waitFor(() => expect(onChange).toHaveBeenCalled())
    // The parent re-fetches; the server now reports the user's choice.
    rerender(
      <MemoryRouter>
        <ConfirmProvider>
          <ReferenceDocsSection
            appId="app-1"
            docs={[{ ...before, kind: 'requirements', effectiveKind: 'requirements', kindSource: 'user' }]}
            totalOriginalCapBytes={ORIGINAL_CAP}
            onChange={onChange}
          />
        </ConfirmProvider>
      </MemoryRouter>,
    )
    expect(option('Requirements')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText('You chose this.')).toBeInTheDocument()
  })

  it('carries the mockup\'s hover text on each option', () => {
    renderSection({ docs: [makeDoc()] })
    expect(option('Requirements')).toHaveAttribute(
      'title',
      'Its parts are things the app must do. Each counts toward Requirements covered.',
    )
    expect(option('Defects')).toHaveAttribute(
      'title',
      'Its parts are bugs that must not come back. Each counts toward Defects covered.',
    )
    expect(option('Reference')).toHaveAttribute(
      'title',
      'It describes how the app works. Its proposed tests are written and run, but it adds no requirements or defects.',
    )
  })

  it('gives each option its hover text as a description, so focus reaches it too', () => {
    renderSection({ docs: [makeDoc()] })
    expect(option('Requirements')).toHaveAccessibleDescription(
      'Its parts are things the app must do. Each counts toward Requirements covered.',
    )
    expect(option('Defects')).toHaveAccessibleDescription(
      'Its parts are bugs that must not come back. Each counts toward Defects covered.',
    )
    expect(option('Reference')).toHaveAccessibleDescription(
      'It describes how the app works. Its proposed tests are written and run, but it adds no requirements or defects.',
    )
  })

  it('tells the user when the save fails', async () => {
    vi.mocked(applicationsAPI.setReferenceDocCountsAs).mockRejectedValue(new Error('Network request failed'))
    renderSection({ docs: [makeDoc()] })
    fireEvent.click(option('Defects'))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/Couldn't save what this document counts as/)
  })
})

describe('a document of existing tests', () => {
  const existing = (over: Partial<ReferenceDoc> = {}) => makeDoc({
    id: 'doc-zip',
    filename: 'grants-e2e.zip',
    mimeType: 'application/zip',
    originalSizeBytes: 20 * 1024 * 1024,
    contents: 'existing-tests',
    proposePer: 'block',
    parts: [
      { id: 'p1', title: 'signs in', sourceTest: { file: 'login/login.spec.ts', block: 0, title: 'signs in' } },
      { id: 'p2', title: 'shows results', sourceTest: { file: 'search/search.spec.ts', block: 0, title: 'shows results' }, unreadReason: 'It builds its steps from a list when it runs, so they can\'t be read.', unreadBy: 'proposer' },
      { id: 'p3', title: 'apply/sf424.spec.ts', sourceTest: { file: 'apply/sf424.spec.ts' }, unreadReason: "It uses helpers/fill, which isn't in the zip.", unreadBy: 'reader' },
    ],
    ...over,
  })

  const line = (name: RegExp = /Check this source/) => screen.getByRole('button', { name })
  const list = (file = 'grants-e2e.zip') => screen.queryByRole('region', { name: `Tests not proposed from ${file}` })
  const MESSAGE = 'Some tests may be missing, or missing checks. This happens when OttoTester could not find or read all the code your tests use, or your Playwright config. To fix it, zip your tests with all the code they use, plus your playwright.config, tsconfig.json and package.json. Then remove this zip and add the new one.'
  /** Every paragraph on screen, its words as read. */
  const paragraphs = () => screen.queryAllByText((_, el) => el?.tagName === 'P').map(p => p.textContent?.replace(/\s+/g, ' ').trim())

  it('closes its details to one line, with no list, message, Counts as picker or Suggesting row', async () => {
    renderSection({ docs: [existing({ extractionStatus: 'done', candidateCount: 1 })], selectedVariantId: 'v-7' })
    expect(screen.getByText('Existing tests')).toBeInTheDocument()
    expect(screen.getByText('1 of 3 proposed')).toBeInTheDocument()
    expect(line()).toHaveAccessibleName('2 not proposed, Check this source, in grants-e2e.zip')
    expect(line()).toHaveTextContent(/^2 not proposed, · Check this source, in grants-e2e\.zip$/)
    expect(line()).toHaveAttribute('aria-expanded', 'false')
    // The closed body stays in the page, empty, so the line
    // always names it.
    // React Aria links the line to the body's id after it renders.
    await waitFor(() => expect(document.getElementById(line().getAttribute('aria-controls')!)).toBeEmptyDOMElement())
    expect(screen.queryByText('One proposed test for each test')).toBeNull()
    expect(list()).toBeNull()
    expect(paragraphs()).not.toContain(MESSAGE)
    expect(screen.queryByText('Counts as')).toBeNull()
    expect(screen.queryByText('Suggesting')).toBeNull()
  })

  it('opens to what each proposed test is made from, the one message, and every test not proposed with its reason', async () => {
    const user = userEvent.setup()
    renderSection({ docs: [existing({ extractionStatus: 'done', candidateCount: 1 })] })
    line().focus()
    await user.keyboard('{Enter}')
    expect(line()).toHaveAttribute('aria-expanded', 'true')
    expect(line()).toHaveFocus()
    expect(line()).toHaveAccessibleName('2 not proposed, Check this source, in grants-e2e.zip')
    const body = document.getElementById(line().getAttribute('aria-controls')!)!
    expect(body).toContainElement(list())
    expect(screen.getByText('One proposed test for each test')).toBeInTheDocument()
    expect(paragraphs()).toContain(MESSAGE)
    expect(screen.getByText("1 test and 1 test file couldn't be turned into proposed tests.")).toBeInTheDocument()
    const files = within(list()!).getAllByRole('listitem').filter(li => li.querySelector('code')).map(li => li.textContent)
    expect(files).toEqual([
      "search/search.spec.ts1 testIt builds its steps from a list when it runs, so they can't be read.“shows results”",
      "apply/sf424.spec.tswhole fileIt uses helpers/fill, which isn't in the zip.",
    ])
    // The list takes focus after the line, so the keyboard can scroll it.
    await user.tab()
    expect(list()).toHaveFocus()
    expect(list()).toHaveClass('max-h-64', 'overflow-y-auto')
    line().focus()
    await user.keyboard(' ')
    expect(line()).toHaveAttribute('aria-expanded', 'false')
    expect(line()).toHaveFocus()
    expect(list()).toBeNull()
  })

  it('says the same thing with no count when every test was proposed but an import may have been read wrongly', async () => {
    const user = userEvent.setup()
    renderSection({ docs: [existing({ extractionStatus: 'done', candidateCount: 1, importsUnsure: true, parts: existing().parts!.slice(0, 1) })] })
    expect(line()).toHaveAccessibleName('Check this source, in grants-e2e.zip')
    await user.click(line())
    expect(paragraphs()).toContain(MESSAGE)
    expect(screen.queryByText('Found')).toBeNull()
    expect(screen.queryByText('Not proposed')).toBeNull()
    expect(list()).toBeNull()
  })

  it('has no line when every test was proposed and nothing else needs a look, only the Proposes row', () => {
    renderSection({ docs: [existing({ extractionStatus: 'done', candidateCount: 1, proposePer: 'file', parts: existing().parts!.slice(0, 1) })] })
    expect(screen.queryByRole('button', { name: /Check this source/ })).toBeNull()
    expect(screen.getByText('One proposed test for each test file')).toBeInTheDocument()
  })

  it('says on the Proposes row that a test run signed in and signed out became two, only for a zip where one did', () => {
    const [part] = existing().parts!
    const halves = [
      { ...part!, sourceTest: { ...part!.sourceTest!, signedIn: true } },
      { ...part!, id: `${part!.id}-out`, sourceTest: { ...part!.sourceTest!, signedIn: false } },
    ]
    renderSection({ docs: [existing({ extractionStatus: 'done', candidateCount: 2, proposePer: 'file', parts: halves })] })
    expect(screen.getByText('One proposed test for each test file, two where it runs signed in and signed out')).toBeInTheDocument()
  })

  it.each(['pending', 'extracting', 'retrying', 'failed'] as const)('says "so far" on the line and in the count while %s', async (extractionStatus) => {
    const user = userEvent.setup()
    renderSection({ docs: [existing({ extractionStatus })] })
    expect(line()).toHaveAccessibleName('2 not proposed so far, Check this source, in grants-e2e.zip')
    await user.click(line())
    expect(screen.getByText("1 test and 1 test file couldn't be turned into proposed tests so far.")).toBeInTheDocument()
  })

  it('stays open through a refresh that brings more tests, keeping the same list so its scroll place is kept, and stays closed when closed', async () => {
    const user = userEvent.setup()
    const tree = (docs: ReferenceDoc[]) => (
      <MemoryRouter>
        <ConfirmProvider>
          <ReferenceDocsSection appId="app-1" docs={docs} totalOriginalCapBytes={ORIGINAL_CAP} onChange={() => {}} />
        </ConfirmProvider>
      </MemoryRouter>
    )
    const reading = existing({ extractionStatus: 'extracting' })
    const other = existing({ id: 'doc-zip-2', filename: 'other.zip', extractionStatus: 'extracting' })
    const view = render(tree([reading, other]))
    await user.click(line(/in grants-e2e\.zip/))
    const before = list()!
    before.scrollTop = 40

    const more = {
      ...reading,
      extractionStatus: 'done' as const,
      parts: [
        ...reading.parts!,
        { id: 'p4', title: 'clears results', sourceTest: { file: 'search/search.spec.ts', block: 1, title: 'clears results' }, unreadReason: "It builds its steps from a list when it runs, so they can't be read.", unreadBy: 'proposer' as const },
      ],
    }
    view.rerender(tree([more, { ...other }]))
    expect(line(/in grants-e2e\.zip/)).toHaveAccessibleName('3 not proposed, Check this source, in grants-e2e.zip')
    expect(line(/in grants-e2e\.zip/)).toHaveAttribute('aria-expanded', 'true')
    expect(list()).toBe(before)
    expect(list()!.scrollTop).toBe(40)
    // The new test joins its file, under the reason they share.
    expect(within(list()!).getByText('2 tests')).toBeInTheDocument()
    expect(within(list()!).getAllByText(/builds its steps from a list/)).toHaveLength(1)
    // Opening one left the other closed, and the refresh did too.
    expect(line(/in other\.zip/)).toHaveAttribute('aria-expanded', 'false')
  })

  it('opens apart from the failure detail of the same zip', async () => {
    const user = userEvent.setup()
    renderSection({ docs: [existing({ extractionStatus: 'failed' })] })
    await user.click(screen.getByRole('button', { name: /Failed/ }))
    expect(line()).toHaveAttribute('aria-expanded', 'false')
    await user.click(line())
    expect(screen.getByRole('button', { name: /Failed/ })).toHaveAttribute('aria-expanded', 'true')
    expect(list()).not.toBeNull()
  })

  it('starts closed each time the sources list is opened', async () => {
    const user = userEvent.setup()
    const first = renderSection({ docs: [existing({ extractionStatus: 'done' })] })
    await user.click(line())
    first.unmount()
    renderSection({ docs: [existing({ extractionStatus: 'done' })] })
    expect(line()).toHaveAttribute('aria-expanded', 'false')
  })

  it('leaves an ordinary document without the line', () => {
    renderSection({ docs: [makeDoc({ extractionStatus: 'done', candidateCount: 2 })] })
    expect(screen.queryByRole('button', { name: /Check this source/ })).toBeNull()
    expect(screen.getByText('Suggesting')).toBeInTheDocument()
  })

  it('reads its progress in tests, and shows no 25 MB total line when the only source is a zip', () => {
    renderSection({
      docs: [existing({ extractionStatus: 'extracting', readProgress: { partIds: ['p1', 'p2', 'p4', 'p5'], partsDone: 3, roundSize: 3, contentHash: 'h' } as never })],
    })
    expect(screen.getByText('Reading · 3 of 4 tests')).toBeInTheDocument()
    expect(screen.queryByText(/ of 25(\.0)? MB total$/)).toBeNull()
    // The zip still shows its own size beside its name.
    expect(screen.getByText(/20(\.0)? MB/)).toBeInTheDocument()
  })

  it('counts only the ordinary documents in the 25 MB total line beside a zip', () => {
    renderSection({
      docs: [
        existing(),
        makeDoc({ id: 'd1', filename: 'spec.md', sizeBytes: 2048, originalSizeBytes: 2048 }),
        makeDoc({ id: 'd2', filename: 'help.txt', sizeBytes: 4096, originalSizeBytes: 4096 }),
      ],
    })
    expect(screen.getByText(/^2 files · 6 KB of 25(\.0)? MB total$/)).toBeInTheDocument()
  })
})
