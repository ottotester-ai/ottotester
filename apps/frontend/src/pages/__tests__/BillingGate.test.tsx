/**
 * BillingGate — the "no working plan" screen.
 *
 * The button points at the account service's sign-in handoff, and the whole
 * action row is hidden when there is nowhere to send the customer, so the
 * screen never shows a button that leads nowhere. It carries no settings or
 * sign-out link, since those lead away from setting up a plan.
 */
import { render, screen, fireEvent } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { BillingGate } = await import('../BillingGate.js')

const HANDOFF = 'https://cloud.ottotester.ai/handoff/start'

const originalLocation = window.location
beforeEach(() => {
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...originalLocation, assign: vi.fn() },
  })
})
afterEach(() => {
  Object.defineProperty(window, 'location', { configurable: true, value: originalLocation })
  vi.clearAllMocks()
})

function renderGate(handoffUrl: string | null, screenName: 'none' | 'no-credit' = 'none') {
  return render(
    <MemoryRouter>
      <BillingGate screen={screenName} handoffUrl={handoffUrl} />
    </MemoryRouter>,
  )
}

describe('BillingGate', () => {
  it('sends the action button to the handoff URL when it is set', () => {
    renderGate(HANDOFF)
    fireEvent.click(screen.getByTestId('billing-gate-action'))
    expect(window.location.assign).toHaveBeenCalledWith(HANDOFF)
  })

  it('sends the secondary button to the handoff URL too', () => {
    renderGate(HANDOFF, 'no-credit')
    fireEvent.click(screen.getByTestId('billing-gate-secondary'))
    expect(window.location.assign).toHaveBeenCalledWith(HANDOFF)
  })

  it('hides both buttons when the handoff is not configured', () => {
    renderGate(null, 'no-credit')
    expect(screen.queryByTestId('billing-gate-action')).not.toBeInTheDocument()
    expect(screen.queryByTestId('billing-gate-secondary')).not.toBeInTheDocument()
  })

  it('shows no settings or sign-out link, with or without a handoff', () => {
    for (const handoff of [HANDOFF, null]) {
      const { unmount } = renderGate(handoff)
      expect(screen.queryByText('Account settings')).not.toBeInTheDocument()
      expect(screen.queryByText('Sign out')).not.toBeInTheDocument()
      unmount()
    }
  })
})
