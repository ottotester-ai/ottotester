/**
 * ComparisonControls: the reason line beside Compare. The rules live in
 * `compareBlocker` and are tested there. These tests check the panel
 * shows the reason, in the right color, and that Compare follows it.
 */
import { describe, it, expect, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ComparisonControls, type CompareSelection } from '../ComparisonControls'
import { optionLabels, selectedLabel, selectedValue } from '@/__tests__/chooseOption'

function renderControls(committed: CompareSelection | null = null) {
  const onApply = vi.fn()
  render(
    <ComparisonControls releases={['v2.2', 'v2.3']} releasesLoading={false} suites={[]} committed={committed} onApply={onApply} />,
  )
  return { onApply, compare: screen.getByRole('button', { name: 'Compare' }) }
}

const reason = () => screen.queryByRole('status')

/** Type a date into the named field with the keyboard, as `MMDDYYYY`. */
async function typeDate(user: ReturnType<typeof userEvent.setup>, field: string, mmddyyyy: string) {
  const group = screen.getAllByRole('group', { name: field })[0]!
  await user.click(within(group).getByRole('spinbutton', { name: /^month/ }))
  await user.keyboard(mmddyyyy)
}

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

  it('names each date box until all four are typed, then turns Compare on', async () => {
    const user = userEvent.setup()
    const { compare, onApply } = renderControls()
    await user.click(screen.getByRole('button', { name: 'Date range' }))
    expect(reason()).toHaveTextContent('Baseline (A) needs a start date.')

    await typeDate(user, 'Baseline (A) start', '12012026')
    expect(reason()).toHaveTextContent('Baseline (A) needs an end date.')
    await typeDate(user, 'Baseline (A) end', '12032026')
    expect(reason()).toHaveTextContent('Compare to (B) needs a start date.')
    await typeDate(user, 'Compare to (B) start', '12032026')
    expect(reason()).toHaveTextContent('Compare to (B) needs an end date.')

    // Part of the last date: still waiting, in gray.
    await typeDate(user, 'Compare to (B) end', '12')
    expect(reason()).toHaveTextContent('Compare to (B) needs an end date.')
    expect(reason()).toHaveClass('text-muted-foreground')
    expect(compare).toBeDisabled()

    // The rest of it: Compare turns on while the year still has focus.
    await user.keyboard('042026')
    const year = within(screen.getAllByRole('group', { name: 'Compare to (B) end' })[0]!).getByRole('spinbutton', { name: /^year/ })
    expect(year).toHaveFocus()
    expect(reason()).toBeNull()
    expect(compare).toBeEnabled()

    await user.click(compare)
    expect(onApply).toHaveBeenCalledWith({ axis: 'date', aFrom: '2026-12-01', aTo: '2026-12-03', bFrom: '2026-12-03', bTo: '2026-12-04' })
  })

  it('shows a reversed window in red and keeps Compare off', async () => {
    const user = userEvent.setup()
    const { compare, onApply } = renderControls({ axis: 'date', aFrom: '2026-12-01', aTo: '2026-12-03', bFrom: '2026-12-03', bTo: '2026-12-04' })
    await typeDate(user, 'Compare to (B) end', '12022026')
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

describe('ComparisonControls suite filter', () => {
  it('shows a saved suite that no longer exists, instead of a blank picker', () => {
    render(
      <ComparisonControls
        releases={['v2.2', 'v2.3']}
        releasesLoading={false}
        suites={[{ id: 's-1', name: 'Smoke' }]}
        committed={{ axis: 'release', a: 'v2.2', b: 'v2.3', suiteId: 's-gone' }}
        onApply={vi.fn()}
      />,
    )
    const filter = screen.getByLabelText('Suite filter (optional)')
    expect(selectedValue(filter)).toBe('s-gone')
    expect(selectedLabel(filter)).toBe('Unavailable suite')
    expect(optionLabels(filter)).toEqual(['All suites', 'Smoke', 'Unavailable suite'])
  })

  it('lists no extra row when the saved suite still exists', () => {
    render(
      <ComparisonControls
        releases={['v2.2', 'v2.3']}
        releasesLoading={false}
        suites={[{ id: 's-1', name: 'Smoke' }]}
        committed={{ axis: 'release', a: 'v2.2', b: 'v2.3', suiteId: 's-1' }}
        onApply={vi.fn()}
      />,
    )
    const filter = screen.getByLabelText('Suite filter (optional)')
    expect(selectedLabel(filter)).toBe('Smoke')
    expect(optionLabels(filter)).toEqual(['All suites', 'Smoke'])
  })
})
