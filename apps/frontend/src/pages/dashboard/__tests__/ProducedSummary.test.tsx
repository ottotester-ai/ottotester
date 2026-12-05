/**
 * Locks the produced-run summary — what a plan/generate-only run
 * shows instead of all-zero execution tiles: the Planned/Generated counts, a
 * plain "created N tests, not run yet" line, and a path to the tests.
 */
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { ProducedSummary } from '../RunDetail'
import type { TestRun } from '@/types'

/** ProducedSummary reads only plannedCount/generatedCount; cast a partial. */
function meta(over: Partial<TestRun>): TestRun {
  return { plannedCount: 0, generatedCount: 0, ...over } as unknown as TestRun
}

/** Match the bold note line specifically (its text spans several nodes). */
const strongText = (re: RegExp) => (_: string, node: Element | null) =>
  node?.tagName === 'STRONG' && re.test(node.textContent ?? '')

describe('ProducedSummary', () => {
  it('shows the planned and generated counts', () => {
    render(<ProducedSummary runMeta={meta({ plannedCount: 12, generatedCount: 9 })} onViewTests={() => {}} />)
    expect(screen.getByText('Planned')).toBeInTheDocument()
    expect(screen.getByText('12')).toBeInTheDocument()
    expect(screen.getByText('Generated')).toBeInTheDocument()
    expect(screen.getByText('9')).toBeInTheDocument()
  })

  it('summarizes how many tests were created (generated preferred), not run', () => {
    render(<ProducedSummary runMeta={meta({ plannedCount: 12, generatedCount: 9 })} onViewTests={() => {}} />)
    expect(screen.getByText(strongText(/9 tests were created/i))).toBeInTheDocument()
    expect(screen.getByText(strongText(/not run yet/i))).toBeInTheDocument()
  })

  it('uses singular wording for a single test', () => {
    render(<ProducedSummary runMeta={meta({ plannedCount: 1, generatedCount: 1 })} onViewTests={() => {}} />)
    expect(screen.getByText(strongText(/1 test was created/i))).toBeInTheDocument()
  })

  it('the View tests button calls onViewTests', () => {
    const onViewTests = vi.fn()
    render(<ProducedSummary runMeta={meta({ plannedCount: 3, generatedCount: 3 })} onViewTests={onViewTests} />)
    fireEvent.click(screen.getByRole('button', { name: /view tests/i }))
    expect(onViewTests).toHaveBeenCalledTimes(1)
  })
})
