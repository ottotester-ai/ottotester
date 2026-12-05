/**
 * TriggerAttribution — run-history attribution badge.
 *
 * The component renders a one-line "Triggered by" attribution inside the
 * run list sidebar on the Results page. It is a named export from
 * Results.tsx — page-local, but exported for testability.
 *
 * Covered:
 *   1. Returns null when buildMetadata is absent (manual runs, Option-B
 *      CI-YAML runs that don't carry buildMetadata).
 *   2. Returns null when buildMetadata exists but repoIdentifier is missing
 *      (corrupt / partial data; same null treatment).
 *   3. Renders a "Deploy" pill and environment + repo info for
 *      deployment_status runs.
 *   4. Falls back to "PR" / "Push" pills for legacy run rows that pre-date
 *      the deployment_status migration — those buildMetadata payloads
 *      still carry `pullRequestNumber` or `branch`.
 *   5. Shows a short (7-char) SHA when provided.
 *   6. Hides the SHA segment when sha is absent.
 */
import { render, screen } from '@testing-library/react'
import { describe, it, expect } from 'vitest'
import { TriggerAttribution } from '@/components/TriggerAttribution'

describe('TriggerAttribution', () => {
  it('renders nothing when buildMetadata is undefined', () => {
    const { container } = render(<TriggerAttribution buildMetadata={undefined} />)
    expect(container.firstChild).toBeNull()
  })

  it('renders nothing when buildMetadata has no repoIdentifier', () => {
    const { container } = render(
      <TriggerAttribution
        buildMetadata={{ provider: 'github', sha: 'abc1234' }}
      />,
    )
    expect(container.firstChild).toBeNull()
  })

  it('renders Push pill and branch info for push events', () => {
    render(
      <TriggerAttribution
        buildMetadata={{
          provider: 'github',
          repoIdentifier: 'acme/checkout',
          branch: 'main',
          eventType: 'push',
        }}
      />,
    )
    expect(screen.getByText('Push')).toBeTruthy()
    expect(screen.getByText(/acme\/checkout/)).toBeTruthy()
    expect(screen.getByText(/main/)).toBeTruthy()
  })

  it('renders PR pill and PR number for pull_request events', () => {
    render(
      <TriggerAttribution
        buildMetadata={{
          provider: 'github',
          repoIdentifier: 'acme/checkout',
          pullRequestNumber: 7,
        }}
      />,
    )
    expect(screen.getByText('PR')).toBeTruthy()
    expect(screen.getByText(/PR #7/)).toBeTruthy()
  })

  it('shows short 7-char SHA when provided', () => {
    render(
      <TriggerAttribution
        buildMetadata={{
          provider: 'github',
          repoIdentifier: 'acme/checkout',
          branch: 'main',
          sha: 'abcdef1234567',
        }}
      />,
    )
    // Only the first 7 chars should appear
    expect(screen.getByText('abcdef1')).toBeTruthy()
  })

  // New deployment_status runs carry
  // `environment` + `environmentUrl` on buildMetadata. The attribution
  // surface picks up the Deploy pill rather than misleadingly labeling
  // these runs as Push.
  it('renders the Deploy pill and environment for deployment_status runs', () => {
    render(
      <TriggerAttribution
        buildMetadata={{
          provider: 'github',
          repoIdentifier: 'acme/checkout',
          environment: 'Preview',
          environmentUrl: 'https://acme-checkout-preview.vercel.app',
          sha: 'abcdef1234567',
        }}
      />,
    )
    expect(screen.getByText('Deploy')).toBeTruthy()
    expect(screen.getByText(/deploy to Preview on acme\/checkout/)).toBeTruthy()
  })

  it('renders the Deploy pill when only environmentUrl is set (no environment name)', () => {
    render(
      <TriggerAttribution
        buildMetadata={{
          provider: 'github',
          repoIdentifier: 'acme/checkout',
          environmentUrl: 'https://acme-checkout-preview.vercel.app',
        }}
      />,
    )
    expect(screen.getByText('Deploy')).toBeTruthy()
    // No environment-name segment when only the URL is known — the
    // Deploy pill still tells the operator what kind of trigger fired.
    expect(screen.getByText(/deploy on acme\/checkout/)).toBeTruthy()
  })

  it('omits SHA segment when sha is absent', () => {
    const { container } = render(
      <TriggerAttribution
        buildMetadata={{
          provider: 'github',
          repoIdentifier: 'acme/checkout',
          branch: 'main',
        }}
      />,
    )
    // The <code>/<span class="font-mono"> SHA element should not appear
    expect(container.querySelector('.font-mono')).toBeNull()
  })
})
