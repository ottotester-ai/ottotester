/**
 * SettingsSubNav — the `href` (full-navigation) pill.
 *
 * The Billing entry is not an in-app route: it links out of the SPA to the
 * billing page served on the same site through the sign-in handoff. This pins
 * the rendering boundary the pure `getVisibleOrganizationTabs` test cannot
 * reach: an `href` tab renders as a plain anchor to the exact destination,
 * while an ordinary `to` tab still routes internally.
 */
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { describe, it, expect } from 'vitest'
import { SettingsSubNav } from '../SettingsSubNav'

describe('SettingsSubNav — href items', () => {
  const HANDOFF = 'https://cloud.ottotester.ai/handoff/start'

  it('renders an href tab as a full-navigation anchor to the exact URL', () => {
    render(
      <MemoryRouter>
        <SettingsSubNav
          ariaLabel="Organization settings sub-navigation"
          tabs={[
            { to: 'usage', label: 'Usage' },
            { to: 'billing', label: 'Billing', href: HANDOFF },
          ]}
        />
      </MemoryRouter>,
    )

    // The billing pill points straight at the configured handoff URL.
    const billing = screen.getByRole('link', { name: 'Billing' })
    expect(billing.getAttribute('href')).toBe(HANDOFF)

    // An ordinary tab still routes inside the app, not to the external URL.
    const usage = screen.getByRole('link', { name: 'Usage' })
    expect(usage.getAttribute('href')).not.toBe(HANDOFF)
  })
})
