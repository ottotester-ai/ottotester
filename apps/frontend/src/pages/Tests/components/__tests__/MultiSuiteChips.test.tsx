/**
 * The compact Suites chip on the test page.
 *
 * Its popover is portaled to <body>, so the chip's own button is the
 * only thing that says where to put it and what counts as a click
 * outside. Both come from the ref the chip hands back. A caller that
 * stops passing it gets no popover at all, or one that closes the
 * moment the chip is pressed; these tests catch either.
 */
import { render, screen, fireEvent } from '@testing-library/react'
import { describe, it, expect, vi } from 'vitest'
import type { TestSuite } from '@/types'
import { MultiSuiteChips } from '../MultiSuiteChips'

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api')
  return { ...actual, testSuitesAPI: { update: vi.fn(async () => ({})) } }
})

const suite = (id: string, name: string, testCaseIds: string[]) =>
  ({ id, name, testCaseIds, applicationId: 'app-1', variantId: 'v-1', ciProtected: false }) as TestSuite

const SUITES = [suite('s-1', 'Smoke', ['tc-1']), suite('s-2', 'Nightly', [])]

function renderOpen() {
  render(<MultiSuiteChips compact allSuites={SUITES} testCaseId="tc-1" onChanged={vi.fn()} />)
  const chip = screen.getByRole('button', { name: /Suites/ })
  chip.getBoundingClientRect = () =>
    ({ top: 20, bottom: 40, left: 300, right: 400, width: 100, height: 20, x: 300, y: 20, toJSON: () => ({}) }) as DOMRect
  fireEvent.click(chip)
  return chip
}

describe('MultiSuiteChips, compact', () => {
  it('places the popover under the chip, lined up with its right edge', () => {
    renderOpen()
    const popover = screen.getByText('In suites').parentElement!
    expect(popover.style.position).toBe('fixed')
    expect(popover.style.top).toBe('44px')
    // 400 (the chip's right edge) less the popover's 256px width.
    expect(popover.style.left).toBe('144px')
  })

  it('stays open when the chip or the popover is pressed', () => {
    const chip = renderOpen()
    fireEvent.pointerDown(chip)
    expect(screen.getByText('In suites')).toBeInTheDocument()
    fireEvent.pointerDown(screen.getByText('In suites'))
    expect(screen.getByText('In suites')).toBeInTheDocument()
  })

  it('closes on a click anywhere else', () => {
    renderOpen()
    fireEvent.pointerDown(document.body)
    expect(screen.queryByText('In suites')).toBeNull()
  })
})
