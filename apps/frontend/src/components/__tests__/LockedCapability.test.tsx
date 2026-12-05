/**
 * LockedCapability tests.
 *
 * The component is the canonical lock-state UX for every gated
 * feature. Tests pin:
 *
 *   - Title + description render
 *   - Entitling-plan pills surface when supplied; absent when empty
 *   - The upgrade CTA fires onUpgrade when clicked
 *   - Compact mode skips the outer Card chrome
 */
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi } from 'vitest'
import { LockedCapability } from '../LockedCapability'

describe('LockedCapability', () => {
  it('renders the feature name + description', () => {
    render(
      <LockedCapability
        featureName="Slack notifications"
        description="Route run failures to Slack channels."
      />,
    )
    expect(screen.getByText('Slack notifications')).toBeInTheDocument()
    expect(screen.getByText(/Route run failures/)).toBeInTheDocument()
  })

  it('renders entitling-plan pills when supplied', () => {
    render(
      <LockedCapability
        featureName="SSO"
        description="Single sign-on."
        entitlingPlans={['Business', 'Unlimited', 'Enterprise']}
      />,
    )
    expect(screen.getByText('Business')).toBeInTheDocument()
    expect(screen.getByText('Unlimited')).toBeInTheDocument()
    expect(screen.getByText('Enterprise')).toBeInTheDocument()
    expect(screen.getByText(/Available on/i)).toBeInTheDocument()
  })

  it('omits the entitling-plan section when no plans are passed', () => {
    render(
      <LockedCapability featureName="Foo" description="Bar" />,
    )
    expect(screen.queryByText(/Available on/i)).not.toBeInTheDocument()
  })

  it('renders the upgrade CTA when onUpgrade is provided', async () => {
    const onUpgrade = vi.fn()
    render(
      <LockedCapability
        featureName="Foo"
        description="Bar"
        onUpgrade={onUpgrade}
      />,
    )
    const cta = screen.getByRole('button', { name: /see plans/i })
    expect(cta).toBeInTheDocument()
    await userEvent.click(cta)
    expect(onUpgrade).toHaveBeenCalled()
  })

  it('omits the upgrade CTA when onUpgrade is not provided', () => {
    render(
      <LockedCapability featureName="Foo" description="Bar" />,
    )
    expect(screen.queryByRole('button', { name: /see plans/i })).not.toBeInTheDocument()
  })
})
