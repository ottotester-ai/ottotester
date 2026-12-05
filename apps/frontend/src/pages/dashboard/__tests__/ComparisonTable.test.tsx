/**
 * ComparisonTable rendering tests — the per-class test
 * table on the Compare screen: status pills, the empty state, and the
 * per-class truncation note.
 */
import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { ComparisonTable } from '../components/ComparisonTable'
import type { ComparisonTestRow } from '@/types'

function row(
  p: Partial<ComparisonTestRow> & { testScriptId: string },
): ComparisonTestRow {
  return {
    testScriptId: p.testScriptId,
    testName: p.testName ?? `test ${p.testScriptId}`,
    // `=== undefined` not `??` — a row may intentionally carry a `null`
    // status (added / removed), and `null ?? 'passed'` would swallow it.
    aStatus: p.aStatus === undefined ? 'passed' : p.aStatus,
    bStatus: p.bStatus === undefined ? 'passed' : p.bStatus,
    flakeA: p.flakeA ?? false,
    flakeB: p.flakeB ?? false,
  }
}

describe('ComparisonTable', () => {
  it('renders a row per test with both bucket statuses', () => {
    render(
      <ComparisonTable
        cls="regressions"
        count={1}
        aLabel="v2.2"
        bLabel="v2.3"
        rows={[
          row({
            testScriptId: 's1',
            testName: 'login works',
            aStatus: 'passed',
            bStatus: 'failed',
          }),
        ]}
      />,
    )
    expect(screen.getByText('login works')).toBeInTheDocument()
    expect(screen.getByText('pass')).toBeInTheDocument()
    expect(screen.getByText('fail')).toBeInTheDocument()
  })

  it('shows the class-specific empty copy when there are no rows', () => {
    render(
      <ComparisonTable
        cls="regressions"
        count={0}
        aLabel="v2.2"
        bLabel="v2.3"
        rows={[]}
      />,
    )
    expect(screen.getByText(/No regressions/i)).toBeInTheDocument()
  })

  it('notes truncation when the exact count exceeds the rows returned', () => {
    render(
      <ComparisonTable
        cls="stablePass"
        count={500}
        aLabel="v2.2"
        bLabel="v2.3"
        rows={[row({ testScriptId: 's1' })]}
      />,
    )
    expect(
      screen.getByText(/Showing the first 1 of 500/i),
    ).toBeInTheDocument()
  })

  it('renders an em-dash for a null status (added / removed rows)', () => {
    render(
      <ComparisonTable
        cls="added"
        count={1}
        aLabel="v2.2"
        bLabel="v2.3"
        rows={[row({ testScriptId: 's1', aStatus: null, bStatus: 'passed' })]}
      />,
    )
    // aStatus null -> em-dash cell; bStatus passed -> "pass" pill.
    expect(screen.getAllByText('—').length).toBeGreaterThan(0)
    expect(screen.getByText('pass')).toBeInTheDocument()
  })
})
