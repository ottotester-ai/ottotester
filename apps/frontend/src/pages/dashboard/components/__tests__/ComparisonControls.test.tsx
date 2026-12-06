/**
 * ComparisonControls: the reason line beside Compare. The rules live in
 * `compareBlocker` and are tested there. These tests check the panel
 * shows the reason, in the right color, and that Compare follows it.
 */
import { describe, it, expect, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ComparisonControls, type CompareSelection } from '../ComparisonControls'

function renderControls(committed: CompareSelection | null = null) {
  const onApply = vi.fn()
  render(
    <ComparisonControls releases={['v2.2', 'v2.3']} releasesLoading={false} suites={[]} committed={committed} onApply={onApply} />,
  )
  return { onApply, compare: screen.getByRole('button', { name: 'Compare' }) }
}

const reason = () => screen.queryByRole('status')

/** The four date boxes, in screen order: A start, A end, B start, B end. */
const dateBoxes = () => [...screen.getAllByLabelText('Window start'), ...screen.getAllByLabelText('Window end')]
  .sort((x, y) => (x.compareDocumentPosition(y) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1)) as HTMLInputElement[]

describe('ComparisonControls reason line', () => {
  it('opens on Release with a gray line naming Baseline (A)', () => {
    const { compare } = renderControls()
    expect(reason()).toHaveTextContent('Pick a release for Baseline (A).')
    expect(reason()).toHaveClass('text-muted-foreground')
    expect(compare).toBeDisabled()
  })

  it('shows two matching releases in red', () => {
    const { compare } = renderControls({ axis: 'release', a: 'v2.2', b: 'v2.3' })
    const [, b] = screen.getAllByRole('combobox')
    fireEvent.change(b, { target: { value: 'v2.2' } })
    expect(reason()).toHaveTextContent('Pick two different releases.')
    expect(reason()).toHaveClass('text-destructive')
    expect(compare).toBeDisabled()
  })

  it('names each date box until all four are filled, then turns Compare on', async () => {
    const { compare, onApply } = renderControls()
    await userEvent.click(screen.getByRole('button', { name: 'Date range' }))
    expect(reason()).toHaveTextContent('Baseline (A) needs a start date.')

    const [aFrom, aTo, bFrom, bTo] = dateBoxes()
    fireEvent.change(aFrom, { target: { value: '2026-12-01' } })
    expect(reason()).toHaveTextContent('Baseline (A) needs an end date.')
    fireEvent.change(aTo, { target: { value: '2026-12-03' } })
    expect(reason()).toHaveTextContent('Compare to (B) needs a start date.')
    fireEvent.change(bFrom, { target: { value: '2026-12-03' } })
    expect(reason()).toHaveTextContent('Compare to (B) needs an end date.')
    expect(reason()).toHaveClass('text-muted-foreground')
    expect(compare).toBeDisabled()

    // The last box keeps focus: Compare turns on without leaving it.
    bTo.focus()
    fireEvent.change(bTo, { target: { value: '2026-12-04' } })
    expect(document.activeElement).toBe(bTo)
    expect(reason()).toBeNull()
    expect(compare).toBeEnabled()

    await userEvent.click(compare)
    expect(onApply).toHaveBeenCalledWith({ axis: 'date', aFrom: '2026-12-01', aTo: '2026-12-03', bFrom: '2026-12-03', bTo: '2026-12-04' })
  })

  it('shows a reversed window in red and keeps Compare off', () => {
    const { compare, onApply } = renderControls({ axis: 'date', aFrom: '2026-12-01', aTo: '2026-12-03', bFrom: '2026-12-03', bTo: '2026-12-04' })
    fireEvent.change(dateBoxes()[3], { target: { value: '2026-12-02' } })
    expect(reason()).toHaveTextContent('Compare to (B) ends before it starts.')
    expect(reason()).toHaveClass('text-destructive')
    expect(compare).toBeDisabled()
    fireEvent.click(compare)
    expect(onApply).not.toHaveBeenCalled()
  })

  it('shows no line for a valid selection', () => {
    const { compare } = renderControls({ axis: 'release', a: 'v2.2', b: 'v2.3' })
    expect(reason()).toBeNull()
    expect(compare).toBeEnabled()
  })
})
