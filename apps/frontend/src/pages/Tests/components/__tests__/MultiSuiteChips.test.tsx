/**
 * The compact Suites chip on the test page. Its popover is React Aria's:
 * drawn at the page level beside the chip, closed by Escape or a press
 * outside, with focus going back to the chip.
 */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { closeLayerWithEscape, waitForLayerFocus } from '@/__tests__/popupLayer'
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

const dialog = () => screen.queryByRole('dialog', { name: 'Suites this test is in' })

async function renderOpen() {
  render(<MultiSuiteChips compact allSuites={SUITES} testCaseId="tc-1" onChanged={vi.fn()} />)
  const chip = screen.getByRole('button', { name: /Suites/ })
  await userEvent.click(chip)
  await waitForLayerFocus(dialog)
  return chip
}

describe('MultiSuiteChips, compact', () => {
  it('opens a dialog of the suites, and the chip says it is open', async () => {
    const chip = await renderOpen()
    expect(chip).toHaveAttribute('aria-expanded', 'true')
    expect(chip).toHaveAttribute('title', 'Suites this test is in')
    expect(screen.getByText('In suites')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove from Smoke' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Nightly/ })).toBeInTheDocument()
  })

  it('stays open when the popover itself is pressed', async () => {
    await renderOpen()
    await userEvent.click(screen.getByText('In suites'))
    expect(dialog()).not.toBeNull()
  })

  it('closes on a click anywhere else', async () => {
    await renderOpen()
    await userEvent.click(document.body)
    await waitFor(() => expect(dialog()).toBeNull())
  })

  it('shows a failed remove inside the open pop-up, where a screen reader reads it', async () => {
    const { testSuitesAPI } = await import('@/lib/api')
    vi.mocked(testSuitesAPI.update).mockRejectedValueOnce(new Error('The suite is locked'))
    await renderOpen()
    await userEvent.click(screen.getByRole('button', { name: 'Remove from Smoke' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('The suite is locked')
    expect(dialog()!.contains(alert)).toBe(true)
  })

  it('closes on Escape, and gives focus back to the chip', async () => {
    const chip = await renderOpen()
    await closeLayerWithEscape(dialog)
    await waitFor(() => expect(chip).toHaveFocus())
  })
})

describe('MultiSuiteChips, inline', () => {
  it('opens a menu of the suites the test is not in', async () => {
    render(<MultiSuiteChips allSuites={SUITES} testCaseId="tc-1" onChanged={vi.fn()} />)
    await userEvent.click(screen.getByRole('button', { name: 'add' }))
    expect(await screen.findByRole('menuitem', { name: /Nightly/ })).toBeInTheDocument()
  })

  it('shows a disabled "all suites" button, saying why, when the test is in every suite', () => {
    render(<MultiSuiteChips allSuites={[suite('s-1', 'Smoke', ['tc-1'])]} testCaseId="tc-1" onChanged={vi.fn()} />)
    const full = screen.getByRole('button', { name: 'all suites' })
    expect(full).toBeDisabled()
    expect(full).toHaveAttribute('title', 'Already in every suite')
  })
})
