/**
 * The review of what a document's read found: the row's pill, the popup
 * with each item's quote and the document's type, the queue that opens
 * the popup by itself, and reading one document again.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { DocumentPartsReview, DocumentReviewQueue, documentPartsReviewKey, hasPartsToReview, isWaitingForReview } from '../DocumentPartsReview'
import { applicationsAPI } from '@/lib/api'
import type { ReferenceDoc } from '@/types'

vi.mock('@/lib/api', () => ({
  applicationsAPI: { confirmReferenceDocParts: vi.fn(), reproposeForDoc: vi.fn() },
}))

function makeDoc(overrides: Partial<ReferenceDoc> = {}): ReferenceDoc {
  return {
    id: 'doc-1', filename: 'spec.pdf', text: 'x', mimeType: 'application/pdf', sizeBytes: 1, originalSizeBytes: 1,
    contentHash: 'h1', extractorVersion: 'unpdf@1.x', uploadedAt: new Date(), uploadedBy: 'u-1',
    extractionStatus: 'done', effectiveKind: 'requirements', kindSource: 'suggested', partsContentHash: 'h1',
    parts: [
      { id: 'p1', title: 'Search databases', quote: 'You can query three databases.' },
      { id: 'p2', title: 'Glossary', quote: 'Terms used in this guide.' },
      { id: 'p3', title: 'Boolean operators', quote: 'Users can combine search terms.' },
    ],
    ...overrides,
  } as ReferenceDoc
}

beforeEach(() => {
  vi.mocked(applicationsAPI.confirmReferenceDocParts).mockReset()
  vi.mocked(applicationsAPI.reproposeForDoc).mockReset()
})

describe('DocumentPartsReview (the row pill)', () => {
  it('asks for a review of any document read but not confirmed, Reference included', () => {
    const { rerender } = render(<DocumentPartsReview appId="app-1" doc={makeDoc()} onChange={vi.fn()} />)
    expect(screen.getByRole('button', { name: '3 requirements found · Review' })).toBeInTheDocument()
    rerender(<DocumentPartsReview appId="app-1" doc={makeDoc({ effectiveKind: 'reference' })} onChange={vi.fn()} />)
    expect(screen.getByRole('button', { name: '3 topics found · Review' })).toBeInTheDocument()
  })

  it('shows nothing while the document is being read', () => {
    const { container } = render(<DocumentPartsReview appId="app-1" doc={makeDoc({ extractionStatus: 'extracting' })} onChange={vi.fn()} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('shows the kept number once confirmed, and says defects for a Defects document', () => {
    const parts = [
      { id: 'p1', title: 'Crash on save', quote: 'Saving crashes.' },
      { id: 'p2', title: 'Notes', quote: 'Notes.', excluded: true },
    ]
    render(<DocumentPartsReview appId="app-1" doc={makeDoc({ effectiveKind: 'defects', parts, partsConfirmedAt: '2026-10-19T00:00:00Z' })} onChange={vi.fn()} />)
    expect(screen.getByRole('button', { name: '1 defect' })).toBeInTheDocument()
  })

  it('opens the popup, and confirms only the ticked items with the chosen type', async () => {
    vi.mocked(applicationsAPI.confirmReferenceDocParts).mockResolvedValue({ kept: 2, excluded: 1, archived: 0 })
    const onChange = vi.fn()
    render(<DocumentPartsReview appId="app-1" doc={makeDoc()} onChange={onChange} />)
    await userEvent.click(screen.getByRole('button', { name: /Review/ }))
    expect(screen.getByRole('heading', { name: 'Review what OttoTester found' })).toBeInTheDocument()
    expect(screen.getByText(/You can query three databases\./)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('checkbox', { name: 'Keep Glossary' }))
    await userEvent.click(screen.getByRole('button', { name: 'Reference' }))
    await userEvent.click(screen.getByRole('button', { name: 'Confirm 2 topics' }))
    await waitFor(() => {
      expect(applicationsAPI.confirmReferenceDocParts).toHaveBeenCalledWith('app-1', 'doc-1', ['p1', 'p3'], 'h1', 'reference')
    })
    expect(onChange).toHaveBeenCalled()
    expect(screen.queryByRole('heading', { name: 'Review what OttoTester found' })).not.toBeInTheDocument()
  })

  it('starts over with the new list when quotes arrive for the same text', async () => {
    const unquoted = makeDoc({ parts: [{ id: 'p1', title: 'Search databases' }, { id: 'p2', title: 'Glossary' }] })
    const quoted = makeDoc({ parts: [
      { id: 'p1', title: 'Search databases', quote: 'You can query three databases.' },
      { id: 'p2', title: 'Glossary', quote: 'Terms used in this guide.' },
    ] })
    expect(documentPartsReviewKey(unquoted)).not.toBe(documentPartsReviewKey(quoted))
    // The same list coming back from a poll keeps the reviewer's ticks.
    expect(documentPartsReviewKey(quoted)).toBe(documentPartsReviewKey(makeDoc({ parts: quoted.parts })))
  })

  it('shows why a confirm was refused', async () => {
    vi.mocked(applicationsAPI.confirmReferenceDocParts).mockRejectedValue(new Error('This document is still being read. Review it when the read finishes.'))
    render(<DocumentPartsReview appId="app-1" doc={makeDoc()} onChange={vi.fn()} />)
    await userEvent.click(screen.getByRole('button', { name: /Review/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Confirm 3 requirements' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('still being read')
  })
})

describe('Reading one document again', () => {
  it('offers it for a list found before quotes were kept, and will not confirm that list', async () => {
    vi.mocked(applicationsAPI.reproposeForDoc).mockResolvedValue({ deletedExisting: 0 })
    const onChange = vi.fn()
    render(<DocumentPartsReview appId="app-1" doc={makeDoc({ parts: [
      { id: 'p1', title: 'Search databases' },
      { id: 'gone', title: 'Gone', quote: 'Old text.', missingFromSourceAt: '2026-10-01T00:00:00Z' },
    ] })} onChange={onChange} />)
    await userEvent.click(screen.getByRole('button', { name: /Review/ }))
    expect(screen.getByRole('checkbox', { name: 'Keep Search databases' })).toBeDisabled()
    expect(screen.getByText('No quote yet')).toBeInTheDocument()
    expect(screen.getByText('No longer in the document')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Confirm 0 requirements' })).toBeDisabled()
    await userEvent.click(screen.getByRole('button', { name: 'Read this document again' }))
    await waitFor(() => expect(applicationsAPI.reproposeForDoc).toHaveBeenCalledWith('app-1', 'doc-1'))
    expect(applicationsAPI.reproposeForDoc).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalled()
  })

  it('offers it for a list found from text the document no longer holds', async () => {
    render(<DocumentPartsReview appId="app-1" doc={makeDoc({ contentHash: 'h2', partsConfirmedAt: '2026-10-19T00:00:00Z' })} onChange={vi.fn()} />)
    await userEvent.click(screen.getByRole('button', { name: /found · Review/ }))
    expect(screen.getByText(/This document changed after these were found/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Confirm 3 requirements' })).toBeDisabled()
  })

  it('does not offer it when every item has a quote from the current text', async () => {
    render(<DocumentPartsReview appId="app-1" doc={makeDoc()} onChange={vi.fn()} />)
    await userEvent.click(screen.getByRole('button', { name: /Review/ }))
    expect(screen.queryByRole('button', { name: 'Read this document again' })).not.toBeInTheDocument()
  })

  it('says why when the document is already being read', async () => {
    vi.mocked(applicationsAPI.reproposeForDoc).mockRejectedValue(new Error('This document is still being read. Try again when it finishes.'))
    render(<DocumentPartsReview appId="app-1" doc={makeDoc({ parts: [{ id: 'p1', title: 'Search databases' }] })} onChange={vi.fn()} />)
    await userEvent.click(screen.getByRole('button', { name: /Review/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Read this document again' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('still being read')
  })
})

describe('DocumentReviewQueue (opens by itself)', () => {
  it('opens for a waiting document without a click, one at a time', async () => {
    const second = makeDoc({ id: 'doc-2', filename: 'guide.pdf', effectiveKind: 'reference' })
    render(<DocumentReviewQueue appId="app-1" docs={[makeDoc(), second]} onChange={vi.fn()} />)
    expect(screen.getByText('spec.pdf')).toBeInTheDocument()
    expect(screen.getByText('1 of 2 waiting')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Later' }))
    expect(screen.getByText('guide.pdf')).toBeInTheDocument()
    expect(screen.queryByText(/of \d+ waiting/)).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Later' }))
    expect(screen.queryByRole('heading', { name: 'Review what OttoTester found' })).not.toBeInTheDocument()
  })

  it('opens again on the next visit for a document put off with Later', async () => {
    const { unmount } = render(<DocumentReviewQueue appId="app-1" docs={[makeDoc()]} onChange={vi.fn()} />)
    await userEvent.click(screen.getByRole('button', { name: 'Later' }))
    expect(screen.queryByText('spec.pdf')).not.toBeInTheDocument()
    unmount()
    render(<DocumentReviewQueue appId="app-1" docs={[makeDoc()]} onChange={vi.fn()} />)
    expect(screen.getByText('spec.pdf')).toBeInTheDocument()
  })

  it('opens when a read finishes while the page is open', () => {
    const { rerender } = render(<DocumentReviewQueue appId="app-1" docs={[makeDoc({ extractionStatus: 'extracting' })]} onChange={vi.fn()} />)
    expect(screen.queryByText('spec.pdf')).not.toBeInTheDocument()
    rerender(<DocumentReviewQueue appId="app-1" docs={[makeDoc()]} onChange={vi.fn()} />)
    expect(screen.getByText('spec.pdf')).toBeInTheDocument()
  })

  it('keeps the open review when an earlier document finishes reading, with its ticks and type', async () => {
    const reading = makeDoc({ id: 'doc-a', filename: 'a.pdf', extractionStatus: 'extracting' })
    const b = makeDoc({ id: 'doc-b', filename: 'b.pdf' })
    const { rerender } = render(<DocumentReviewQueue appId="app-1" docs={[reading, b]} onChange={vi.fn()} />)
    expect(screen.getByText('b.pdf')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('checkbox', { name: 'Keep Glossary' }))
    await userEvent.click(screen.getByRole('button', { name: 'Defects' }))
    rerender(<DocumentReviewQueue appId="app-1" docs={[makeDoc({ id: 'doc-a', filename: 'a.pdf' }), b]} onChange={vi.fn()} />)
    expect(screen.getByText('b.pdf')).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: 'Keep Glossary' })).not.toBeChecked()
    expect(screen.getByRole('button', { name: 'Confirm 2 defects' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Later' }))
    expect(screen.getByText('a.pdf')).toBeInTheDocument()
  })

  it('opens again after a new read that finds the same list, even if the last one was put off', async () => {
    const first = makeDoc({ extractedAt: '2026-10-19T10:00:00Z' })
    const { rerender } = render(<DocumentReviewQueue appId="app-1" docs={[first]} onChange={vi.fn()} />)
    await userEvent.click(screen.getByRole('button', { name: 'Later' }))
    rerender(<DocumentReviewQueue appId="app-1" docs={[makeDoc({ extractedAt: '2026-10-19T10:00:00Z' })]} onChange={vi.fn()} />)
    expect(screen.queryByText('spec.pdf')).not.toBeInTheDocument()
    rerender(<DocumentReviewQueue appId="app-1" docs={[makeDoc({ extractedAt: '2026-10-19T11:00:00Z' })]} onChange={vi.fn()} />)
    expect(screen.getByText('spec.pdf')).toBeInTheDocument()
  })

  it('waits while a review opened from a row is showing, so only one is ever open', async () => {
    const confirmed = makeDoc({ id: 'doc-c', filename: 'done.pdf', partsConfirmedAt: '2026-10-19T00:00:00Z' })
    const reading = makeDoc({ id: 'doc-r', filename: 'new.pdf', extractionStatus: 'extracting' })
    const page = (docs: ReferenceDoc[]) => (
      <>
        <DocumentPartsReview appId="app-1" doc={confirmed} onChange={vi.fn()} />
        <DocumentReviewQueue appId="app-1" docs={docs} onChange={vi.fn()} />
      </>
    )
    const { rerender } = render(page([confirmed, reading]))
    await userEvent.click(screen.getByRole('button', { name: '3 requirements' }))
    rerender(page([confirmed, makeDoc({ id: 'doc-r', filename: 'new.pdf' })]))
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(screen.getByText('done.pdf')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Later' }))
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(screen.getByText('new.pdf')).toBeInTheDocument()
  })

  it('is a named dialog that takes focus when it opens by itself', () => {
    render(<DocumentReviewQueue appId="app-1" docs={[makeDoc()]} onChange={vi.fn()} />)
    const dialog = screen.getByRole('dialog', { name: 'Review what OttoTester found' })
    // Modal: the rest of the page is hidden from screen readers while it is open.
    const outside = [...document.body.children].filter((el) => !el.contains(dialog))
    expect(outside.every((el) => el.getAttribute('aria-hidden') === 'true')).toBe(true)
    expect(dialog.contains(document.activeElement)).toBe(true)
  })

  it('stays shut for confirmed documents and reads that found nothing', () => {
    render(<DocumentReviewQueue appId="app-1" docs={[
      makeDoc({ partsConfirmedAt: '2026-10-19T00:00:00Z' }),
      makeDoc({ id: 'doc-2', parts: [] }),
      makeDoc({ id: 'doc-3', extractionStatus: 'failed' }),
    ]} onChange={vi.fn()} />)
    expect(screen.queryByRole('heading', { name: 'Review what OttoTester found' })).not.toBeInTheDocument()
  })
})

describe('a document of existing tests', () => {
  it('never asks for a review: its parts are the tests the suite holds', () => {
    const suite = makeDoc({ contents: 'existing-tests', filename: 'grants-e2e.zip' })
    expect(hasPartsToReview(suite)).toBe(false)
    expect(isWaitingForReview(suite)).toBe(false)
    expect(isWaitingForReview(makeDoc())).toBe(true)
  })
})
