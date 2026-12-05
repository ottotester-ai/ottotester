/**
 * AppAboutSection — the About section at the top of an app card.
 *
 * Pins what a reader sees in each state: saved text always shows (an
 * empty field reads "Not filled in"); the empty message appears only when
 * all three fields are empty, with Scan for the first variant or Add
 * variant when there is none; the "Last scanned" line names the latest
 * scan and is hidden when nothing was scanned; Edit shows today's three
 * fields, and leaving a changed field saves it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import type { Application, Variant } from '@/types'

const apiMock = vi.hoisted(() => ({ update: vi.fn() }))
vi.mock('@/lib/api', () => ({ applicationsAPI: { update: apiMock.update } }))

const { AppAboutSection } = await import('../AppAboutSection.js')

function app(fields: Partial<Application> = {}): Application {
  return { id: 'app-1', name: 'USPTO Patent', ...fields } as Application
}

function variant(id: string, name: string, scannedAt?: string): Variant {
  return { id, name, applicationId: 'app-1', ...(scannedAt ? { scan: { scannedAt } } : {}) } as unknown as Variant
}

const handlers = () => ({ onScan: vi.fn(), onAddVariant: vi.fn(), onSaved: vi.fn() })

beforeEach(() => {
  apiMock.update.mockReset().mockResolvedValue({})
})

describe('AppAboutSection — saved text', () => {
  it('shows all three fields as text, with the domain in sentence case', () => {
    render(
      <AppAboutSection
        app={app({ applicationSummary: 'Search U.S. patents.', applicationDomain: 'patent search', applicationUsageContext: 'Patent examiners.' })}
        variants={[variant('v1', 'Production')]}
        scanningVariantId={null}
        {...handlers()}
      />,
    )
    expect(screen.getByText('Search U.S. patents.')).toBeInTheDocument()
    expect(screen.getByText('Patent search')).toBeInTheDocument()
    expect(screen.getByText('Patent examiners.')).toBeInTheDocument()
    expect(screen.queryByText(/Not filled in yet/)).not.toBeInTheDocument()
    // Nothing is behind a closed box any more.
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  })

  it('shows "Not filled in" for an empty field when another has text, even with no variant', () => {
    render(<AppAboutSection app={app({ applicationDomain: 'patent search' })} variants={[]} scanningVariantId={null} {...handlers()} />)
    expect(screen.getByText('Patent search')).toBeInTheDocument()
    expect(screen.getAllByText('Not filled in')).toHaveLength(2)
    // Saved text wins over the empty message, whatever the variant count.
    expect(screen.queryByText(/Not filled in yet/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Add variant/ })).not.toBeInTheDocument()
  })
})

describe('AppAboutSection — all three fields empty', () => {
  it('offers to scan the first variant, and the button starts that scan', () => {
    const h = handlers()
    render(<AppAboutSection app={app()} variants={[variant('v1', 'Production'), variant('v2', 'Staging')]} scanningVariantId={null} {...h} />)
    expect(screen.getByText('Not filled in yet. We fill this in when you scan a variant.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Scan Production/ }))
    expect(h.onScan).toHaveBeenCalledWith('v1')
  })

  it('disables the Scan button while a scan is running', () => {
    render(<AppAboutSection app={app()} variants={[variant('v1', 'Production')]} scanningVariantId="v1" {...handlers()} />)
    expect(screen.getByRole('button', { name: /Scan Production/ })).toBeDisabled()
  })

  it('offers Add variant when the app has no variant', () => {
    const h = handlers()
    render(<AppAboutSection app={app()} variants={[]} scanningVariantId={null} {...h} />)
    expect(screen.getByText('Not filled in yet. We fill this in when you scan a variant.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Add variant/ }))
    expect(h.onAddVariant).toHaveBeenCalled()
  })

  it('offers no button while the variants are still loading', () => {
    render(<AppAboutSection app={app()} variants={undefined} scanningVariantId={null} {...handlers()} />)
    expect(screen.getByText(/Not filled in yet/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Scan|Add variant/ })).not.toBeInTheDocument()
  })
})

describe('AppAboutSection — Last scanned line', () => {
  it('names the most recent scan', () => {
    const recent = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString()
    const older = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString()
    render(
      <AppAboutSection
        app={app({ applicationSummary: 'x' })}
        variants={[variant('v1', 'Staging', older), variant('v2', 'Production', recent)]}
        scanningVariantId={null}
        {...handlers()}
      />,
    )
    expect(screen.getByText('Last scanned: from Production, 3 days ago')).toBeInTheDocument()
  })

  it('is hidden when no variant has been scanned', () => {
    render(<AppAboutSection app={app({ applicationSummary: 'x' })} variants={[variant('v1', 'Production')]} scanningVariantId={null} {...handlers()} />)
    expect(screen.queryByText(/Last scanned/)).not.toBeInTheDocument()
  })
})

describe('AppAboutSection — Edit', () => {
  it('is a small outlined button, not plain text', () => {
    render(<AppAboutSection app={app({ applicationSummary: 'x' })} variants={[]} scanningVariantId={null} {...handlers()} />)
    expect(screen.getByRole('button', { name: 'Edit' })).toHaveClass('border', 'h-7')
  })

  it("shows today's three fields with their labels and limits, and saves a changed field on leave", async () => {
    const h = handlers()
    render(<AppAboutSection app={app({ applicationSummary: 'Old summary', applicationDomain: 'patent search' })} variants={[]} scanningVariantId={null} {...h} />)
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))

    const summary = screen.getByLabelText('Application Summary')
    expect(summary).toHaveAttribute('maxLength', '256')
    expect(screen.getByLabelText('Application Domain')).toHaveAttribute('maxLength', '120')
    expect(screen.getByLabelText('Application Usage Context')).toHaveAttribute('maxLength', '500')

    fireEvent.change(summary, { target: { value: 'New summary' } })
    fireEvent.blur(summary)
    await waitFor(() => expect(apiMock.update).toHaveBeenCalledWith('app-1', { applicationSummary: 'New summary' }))
    await waitFor(() => expect(h.onSaved).toHaveBeenCalled())

    // The domain saves lowercase, as before.
    const domain = screen.getByLabelText('Application Domain')
    fireEvent.change(domain, { target: { value: 'Trademark Search' } })
    fireEvent.blur(domain)
    await waitFor(() => expect(apiMock.update).toHaveBeenCalledWith('app-1', { applicationDomain: 'trademark search' }))
  })

  it('does not save a field that was left unchanged', () => {
    render(<AppAboutSection app={app({ applicationSummary: 'Same' })} variants={[]} scanningVariantId={null} {...handlers()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.blur(screen.getByLabelText('Application Summary'))
    expect(apiMock.update).not.toHaveBeenCalled()
  })

  it('returns to the text with Done', () => {
    render(<AppAboutSection app={app({ applicationSummary: 'Same' })} variants={[]} scanningVariantId={null} {...handlers()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(screen.queryByLabelText('Application Summary')).not.toBeInTheDocument()
    expect(screen.getByText('Same')).toBeInTheDocument()
  })
})
