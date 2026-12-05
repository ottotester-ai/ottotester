/**
 * VariationCell — the "Covers" annotation cell in the Test Data Set
 * editor: the class label (click to rename) + a "Please confirm" badge on a
 * guessed row (click to clear). The editor page has no render harness; this
 * pins its interactive core directly.
 */
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { VariationCell } from '@/pages/TestDataSetEditor'
import type { TestDataSetRow } from '@/lib/api'

const row = (over: Partial<TestDataSetRow>): TestDataSetRow => ({
  id: 'r1',
  values: {},
  consumed: false,
  ...over,
})

describe('VariationCell', () => {
  it('renders nothing for a non-variation row (no variationKey)', () => {
    const { container } = render(
      <VariationCell row={row({})} onEditLabel={vi.fn()} onClearReview={vi.fn()} />,
    )
    expect(container).toBeEmptyDOMElement()
    expect(screen.queryByText(/please confirm/i)).not.toBeInTheDocument()
  })

  it('shows the class label and no badge for a high-confidence row', () => {
    render(
      <VariationCell
        row={row({ variationKey: 'quantity::max', label: 'Quantity: largest (999)' })}
        onEditLabel={vi.fn()}
        onClearReview={vi.fn()}
      />,
    )
    expect(screen.getByText('Quantity: largest (999)')).toBeInTheDocument()
    expect(screen.queryByText(/please confirm/i)).not.toBeInTheDocument()
  })

  it('shows a "Please confirm" badge on a guessed row and clears it on click', async () => {
    const onClearReview = vi.fn()
    const user = userEvent.setup()
    render(
      <VariationCell
        row={row({ variationKey: 'coupon::pct', label: 'Coupon: percentage', needsReview: true })}
        onEditLabel={vi.fn()}
        onClearReview={onClearReview}
      />,
    )
    // The soft amber status look, still a real button.
    expect(screen.getByRole('button', { name: /please confirm/i })).toHaveClass('rounded-full', 'bg-amber-100')
    await user.click(screen.getByRole('button', { name: /please confirm/i }))
    expect(onClearReview).toHaveBeenCalledWith('r1')
  })

  it('renames the label on edit → Enter', async () => {
    const onEditLabel = vi.fn()
    const user = userEvent.setup()
    render(
      <VariationCell
        row={row({ variationKey: 'quantity::max', label: 'Old name' })}
        onEditLabel={onEditLabel}
        onClearReview={vi.fn()}
      />,
    )
    await user.click(screen.getByRole('button', { name: 'Old name' }))
    const input = screen.getByDisplayValue('Old name')
    await user.clear(input)
    await user.type(input, 'New name{Enter}')
    expect(onEditLabel).toHaveBeenCalledWith('r1', 'New name')
  })
})
