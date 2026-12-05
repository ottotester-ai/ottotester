/**
 * CandidatePickerPanel — acceptance-criteria
 * coverage.
 *
 * Controlled component: a small stateful harness holds `selectedIds` and feeds
 * the panel's `onChange`, so interactions round-trip the way the dialog wires
 * them. Covers order, row content, toggle+count, clear, the "will be planned"
 * summary (picks seed the planner), the longer-run warning, and the
 * empty state. Selection is now SAVED
 * on the template — that the dialog threads it into the save payload as
 * `pickedCandidateIds` is covered by the dialog test. PRIORITY_BADGE sharing is
 * structural — both consumers import `@/lib/priorityBadge`.
 */
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect } from 'vitest'
import { useState } from 'react'
import { CandidatePickerPanel } from '@/components/CandidatePickerPanel'
import type { CandidateTest } from '@/types'

function makeCandidate(over: Partial<CandidateTest>): CandidateTest {
  return {
    _id: 'id', workspaceId: 'ws', applicationId: 'app', name: 'Name', description: 'Desc',
    tags: [], source: 'proposed', active: true, userEdited: false, wasOrphaned: false,
    contentHash: 'h', proposerVersion: 'v', createdAt: '', updatedAt: '',
    ...over,
  }
}

function Harness({ candidates, scriptedTierById, coverageByCandidate, initialSelected }: {
  candidates: CandidateTest[]
  scriptedTierById?: Record<string, 'proposed' | 'planned' | 'scripted' | 'ready'>
  coverageByCandidate?: Record<string, { name: string; score: number }>
  initialSelected?: string[]
}) {
  const [selected, setSelected] = useState<Set<string>>(new Set(initialSelected ?? []))
  return (
    <CandidatePickerPanel
      candidates={candidates}
      selectedIds={selected}
      onChange={setSelected}
      scriptedTierById={scriptedTierById}
      coverageByCandidate={coverageByCandidate}
    />
  )
}

const sample: CandidateTest[] = [
  makeCandidate({ _id: 'a', name: 'Checkout success', description: 'card order', priority: 'P0' }),
  makeCandidate({ _id: 'b', name: 'Login fails', description: 'wrong password', priority: 'P1' }),
  makeCandidate({ _id: 'c', name: 'Empty cart', description: 'message', priority: 'P2' }),
]

const checkedNames = () =>
  screen.getAllByRole('checkbox')
    .filter(b => b.getAttribute('aria-checked') === 'true')
    .map(b => b.getAttribute('aria-label'))

describe('CandidatePickerPanel', () => {
  it('AC1: renders candidates in the order received (priority order)', () => {
    render(<Harness candidates={sample} />)
    const rows = screen.getAllByRole('checkbox')
    expect(rows.map(r => r.getAttribute('aria-label'))).toEqual(['Checkout success', 'Login fails', 'Empty cart'])
  })

  it('shows a "possible duplicate" badge on a covered, not-yet-scripted candidate', () => {
    render(
      <Harness
        candidates={sample}
        coverageByCandidate={{ b: { name: 'Existing login test', score: 0.91 } }}
      />,
    )
    // The covered candidate ('b') is badged with the matched test name + score.
    // Labeled "possible duplicate of" (not "covered by"), since the
    // dedup judge may now rescue a high-similarity pair.
    expect(screen.getByText(/possible duplicate of .*Existing login test.* \(0\.91\)/i)).toBeInTheDocument()
    // The row stays tickable (not locked) — informational only.
    const loginRow = screen.getByRole('checkbox', { name: 'Login fails' })
    expect(loginRow.getAttribute('aria-disabled')).not.toBe('true')
  })

  it('does NOT show a coverage badge on an already-scripted candidate', () => {
    render(
      <Harness
        candidates={sample}
        scriptedTierById={{ b: 'scripted' }}
        coverageByCandidate={{ b: { name: 'Existing', score: 0.95 } }}
      />,
    )
    // 'b' is scripted → green badge wins; no amber coverage badge.
    expect(screen.queryByText(/possible duplicate of/i)).toBeNull()
    expect(screen.getByText('Already scripted')).toBeInTheDocument()
  })

  it('AC2: each row shows the priority badge, the name, and a checkbox', () => {
    render(<Harness candidates={sample} />)
    expect(screen.getAllByRole('checkbox')).toHaveLength(3)
    expect(screen.getByText('P0')).toBeInTheDocument()
    expect(screen.getByText('P1')).toBeInTheDocument()
    expect(screen.getByText('Checkout success')).toBeInTheDocument()
  })

  it('AC3: clicking a row toggles selection and the count updates', async () => {
    const user = userEvent.setup()
    render(<Harness candidates={sample} />)
    expect(screen.getByTestId('selected-count')).toHaveTextContent('0 selected')

    await user.click(screen.getByRole('checkbox', { name: 'Checkout success' }))
    expect(screen.getByTestId('selected-count')).toHaveTextContent('1 selected')
    expect(checkedNames()).toEqual(['Checkout success'])

    await user.click(screen.getByRole('checkbox', { name: 'Checkout success' }))
    expect(screen.getByTestId('selected-count')).toHaveTextContent('0 selected')
    expect(checkedNames()).toEqual([])
  })

  it('"Clear" deselects all (and there is no "Select top" action)', async () => {
    const user = userEvent.setup()
    render(<Harness candidates={sample} />)
    await user.click(screen.getByRole('checkbox', { name: 'Checkout success' }))
    await user.click(screen.getByRole('checkbox', { name: 'Login fails' }))
    expect(checkedNames()).toHaveLength(2)

    await user.click(screen.getByText('Clear'))
    expect(checkedNames()).toEqual([])
    // The arbitrary "Select top" quick action was dropped.
    expect(screen.queryByText(/select top/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/select all/i)).not.toBeInTheDocument()
  })

  it('the "will be planned" summary appears only when ≥1 selected, with the right count + pluralization', async () => {
    const user = userEvent.setup()
    render(<Harness candidates={sample} />)
    // Hidden with nothing selected, and there is no "Write prompt" action.
    expect(screen.queryByTestId('will-create-summary')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /write prompt/i })).not.toBeInTheDocument()

    // Picks now SEED the planner (plan + live-verify), so the
    // summary reads "will be planned", not "will be created".
    await user.click(screen.getByRole('checkbox', { name: 'Checkout success' }))
    expect(screen.getByTestId('will-create-summary')).toHaveTextContent('1 selected test will be planned')

    await user.click(screen.getByRole('checkbox', { name: 'Empty cart' }))
    expect(screen.getByTestId('will-create-summary')).toHaveTextContent('2 selected tests will be planned')
  })

  it('AC5: the longer-run warning appears when ≥1 selected and disappears when cleared', async () => {
    const user = userEvent.setup()
    render(<Harness candidates={sample} />)
    const warning = /selecting more tests makes the run longer/i
    expect(screen.queryByText(warning)).not.toBeInTheDocument()

    await user.click(screen.getByRole('checkbox', { name: 'Checkout success' }))
    expect(screen.getByText(warning)).toBeInTheDocument()

    await user.click(screen.getByText('Clear'))
    expect(screen.queryByText(warning)).not.toBeInTheDocument()
  })

  it('AC6: with nothing proposed, points at the Proposed tab and shows no checkboxes', () => {
    render(<Harness candidates={[]} />)
    expect(screen.getByText(/Nothing proposed yet/i)).toBeInTheDocument()
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
  })

  it('an already-scripted candidate is badged "Already scripted" and cannot be ticked', async () => {
    const user = userEvent.setup()
    render(<Harness candidates={sample} scriptedTierById={{ a: 'scripted' }} />)
    const row = screen.getByRole('checkbox', { name: 'Checkout success' })
    // aria-disabled (not native disabled) so the row keeps its hover tooltip; the
    // click is a no-op for locked rows.
    expect(row).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByText('Already scripted')).toBeInTheDocument()
    // Clicking does nothing — it stays unchecked and selection is unchanged.
    await user.click(row)
    expect(checkedNames()).toEqual([])
    expect(screen.getByTestId('selected-count')).toHaveTextContent('0 selected')
  })

  it('a candidate with a planned-but-unscripted test reads "Already added" and is disabled', () => {
    render(<Harness candidates={sample} scriptedTierById={{ b: 'planned' }} />)
    expect(screen.getByRole('checkbox', { name: 'Login fails' })).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByText('Already added')).toBeInTheDocument()
  })

  it('a "proposed" tier (no test yet) stays pickable', async () => {
    const user = userEvent.setup()
    render(<Harness candidates={sample} scriptedTierById={{ a: 'proposed' }} />)
    const row = screen.getByRole('checkbox', { name: 'Checkout success' })
    expect(row).toHaveAttribute('aria-disabled', 'false')
    await user.click(row)
    expect(checkedNames()).toEqual(['Checkout success'])
  })

  it('a saved pick that is now scripted stays operable so it can be UN-ticked', async () => {
    const user = userEvent.setup()
    // 'a' is both already selected (a saved pick) AND now scripted.
    render(<Harness candidates={sample} scriptedTierById={{ a: 'scripted' }} initialSelected={['a']} />)
    const row = screen.getByRole('checkbox', { name: 'Checkout success' })
    // Still badged, but NOT locked (it's checked) — so it can be removed.
    expect(screen.getByText('Already scripted')).toBeInTheDocument()
    expect(row).toHaveAttribute('aria-disabled', 'false')
    await user.click(row)
    expect(checkedNames()).toEqual([])
    // Once unticked it becomes locked again (can't re-pick a scripted one).
    expect(screen.getByRole('checkbox', { name: 'Checkout success' })).toHaveAttribute('aria-disabled', 'true')
  })
})
