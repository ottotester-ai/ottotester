/**
 * VariantQualityLayout render tests — the print
 * layout for the variant quality PDF. Asserts the layout consumes
 * its view model end-to-end: context, headline metrics, health
 * badge, attention table, footer with version + live-view link.
 */
import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { VariantQualityLayout } from '../layouts/VariantQualityLayout'
import type { VariantQualityViewModel } from '../types'

function vm(overrides?: Partial<VariantQualityViewModel>): VariantQualityViewModel {
  const base: VariantQualityViewModel = {
    definition: { id: 'variant-quality', version: 1 },
    generatedAt: '2026-05-22T18:30:00.000Z',
    context: {
      appName: 'Acme Checkout',
      variantName: 'Production',
      windowLabel: 'Last 30 days',
      suiteName: null,
      runTypeLabel: 'Replay runs',
    },
    liveViewUrl: 'https://example.test/workspaces/ws-1/variants/var-1/dashboard',
    health: { label: 'Attention needed', tone: 'warning' },
    headline: [
      { label: 'Pass rate', value: '94%', delta: { direction: 'down', text: '▼ 2.1 pts' } },
      { label: 'Runs', value: '48' },
      { label: 'Flaky', value: '3' },
      { label: 'Newly failing', value: '7' },
    ],
    trend: [
      { runId: 'r-1', createdAt: '2026-05-01T00:00:00.000Z', passRate: 0.9 },
      { runId: 'r-2', createdAt: '2026-05-15T00:00:00.000Z', passRate: 0.94 },
    ],
    attention: [
      { testName: 'checkout · applies coupon', kind: 'new', errorType: 'assertion-failure' },
      { testName: 'login · SSO redirect', kind: 'persistent', streak: 3 },
    ],
    coldStart: false,
    // Variant-wide report by default — null signals "no suite
    // filter, skip the inventory section". Tests can override to
    // `[]` (suite filter + no runs) or `[{ ... }]` (suite + runs).
    suiteTests: null,
  }
  return { ...base, ...overrides }
}

describe('VariantQualityLayout', () => {
  it('renders the context header (variant, app, filter scope)', () => {
    render(<VariantQualityLayout viewModel={vm()} />)
    expect(screen.getByText('Production')).toBeInTheDocument()
    expect(screen.getByText('Acme Checkout')).toBeInTheDocument()
    expect(screen.getByText(/Last 30 days/)).toBeInTheDocument()
    expect(screen.getByText(/All suites/)).toBeInTheDocument()
    expect(screen.getByText(/Replay runs/)).toBeInTheDocument()
  })

  it('renders headline metrics with their values and Δ text when present', () => {
    render(<VariantQualityLayout viewModel={vm()} />)
    expect(screen.getByText('94%')).toBeInTheDocument()
    expect(screen.getByText('48')).toBeInTheDocument()
    expect(screen.getByText('7')).toBeInTheDocument()
    expect(screen.getByText('Newly failing')).toBeInTheDocument()
    expect(screen.getByText('▼ 2.1 pts')).toBeInTheDocument()
  })

  it('renders the health verdict badge', () => {
    render(<VariantQualityLayout viewModel={vm()} />)
    expect(screen.getByText('Attention needed')).toBeInTheDocument()
  })

  it('renders triage subsections per bucket (New / Persistent / Flaky) with their tests', () => {
    render(
      <VariantQualityLayout
        viewModel={vm({
          attention: [
            { testName: 'checkout · applies coupon', kind: 'new', errorType: 'assertion-failure' },
            { testName: 'login · SSO redirect', kind: 'persistent', streak: 3 },
            { testName: 'flaky · network jitter', kind: 'flaky' },
          ],
        })}
      />,
    )
    // Each bucket renders as its own subsection with a header line.
    expect(screen.getByText(/New failures \(1\)/)).toBeInTheDocument()
    expect(screen.getByText(/Persistent failures \(1\)/)).toBeInTheDocument()
    expect(screen.getByText(/^Flaky \(1\)/)).toBeInTheDocument()
    // Per-row test names render in their respective subsections.
    expect(screen.getByText('checkout · applies coupon')).toBeInTheDocument()
    expect(screen.getByText('login · SSO redirect')).toBeInTheDocument()
    expect(screen.getByText('flaky · network jitter')).toBeInTheDocument()
  })

  it('omits buckets entirely when they have no rows', () => {
    render(
      <VariantQualityLayout
        viewModel={vm({
          attention: [
            { testName: 'only-new', kind: 'new', errorType: 'assertion-failure' },
          ],
        })}
      />,
    )
    expect(screen.getByText(/New failures \(1\)/)).toBeInTheDocument()
    // Empty buckets don't render — no zero-count subsections.
    expect(screen.queryByText(/Persistent failures/)).toBeNull()
    expect(screen.queryByText(/^Flaky \(/)).toBeNull()
  })

  it('shows the empty-state copy when there are no attention rows', () => {
    render(<VariantQualityLayout viewModel={vm({ attention: [] })} />)
    expect(
      screen.getByText(/No actionable failures/i),
    ).toBeInTheDocument()
  })

  it('shows the cold-start banner when flagged', () => {
    render(<VariantQualityLayout viewModel={vm({ coldStart: true })} />)
    expect(screen.getByText(/Cold start/)).toBeInTheDocument()
  })

  // ── Suite filter — title promotion + tests inventory ───────────────

  it('promotes the suite name to the H1 when a suite filter is applied', () => {
    render(
      <VariantQualityLayout
        viewModel={vm({
          context: {
            appName: 'Acme Checkout',
            variantName: 'Production',
            windowLabel: 'Last 30 days',
            suiteName: 'Smoke',
            runTypeLabel: 'Replay runs',
          },
          suiteTests: [],
        })}
      />,
    )
    // H1 is now the suite name. Variant + app demote to the subtitle.
    expect(screen.getByRole('heading', { level: 1, name: 'Smoke' })).toBeInTheDocument()
    // Variant is still visible — just not as the title.
    expect(screen.getByText(/Production/)).toBeInTheDocument()
    expect(screen.getByText(/Acme Checkout/)).toBeInTheDocument()
  })

  it('keeps variantName as the H1 when no suite filter is applied (variant-wide report)', () => {
    render(<VariantQualityLayout viewModel={vm()} />)
    expect(screen.getByRole('heading', { level: 1, name: 'Production' })).toBeInTheDocument()
  })

  it('skips the "Tests in suite" section entirely when no suite filter (suiteTests === null)', () => {
    render(<VariantQualityLayout viewModel={vm()} />)
    // No section heading, no empty-state placeholder.
    expect(screen.queryByText(/Tests in suite/i)).toBeNull()
    expect(screen.queryByText(/No runs in this window/i)).toBeNull()
  })

  it('renders the "Tests in suite" inventory with name + status + duration when suite-filtered', () => {
    render(
      <VariantQualityLayout
        viewModel={vm({
          context: {
            appName: 'Acme Checkout',
            variantName: 'Production',
            windowLabel: 'Last 30 days',
            suiteName: 'Smoke',
            runTypeLabel: 'Replay runs',
          },
          suiteTests: [
            { testName: 'cart loads', status: 'passed', durationMs: 1_200 },
            { testName: 'checkout submits', status: 'failed', durationMs: 4_300 },
            { testName: 'shipping page', status: 'skipped', durationMs: 0 },
            { testName: 'instant test', status: 'passed', durationMs: 250 },
          ],
        })}
      />,
    )
    expect(screen.getByText(/Tests in suite \(4\)/i)).toBeInTheDocument()
    expect(screen.getByText('cart loads')).toBeInTheDocument()
    expect(screen.getByText('checkout submits')).toBeInTheDocument()
    expect(screen.getByText('shipping page')).toBeInTheDocument()
    // Status badges per row.
    expect(screen.getAllByText('passed').length).toBe(2)
    expect(screen.getByText('failed')).toBeInTheDocument()
    expect(screen.getByText('skipped')).toBeInTheDocument()
    // Duration formatting: sub-second tests render as "<1s" rather
    // than the "—" fallback (which means "no data").
    // Duration formatting: 0 + 250ms render as "<1s" (a "no data"
    // fallback would be wrong here — fast tests are legitimate),
    // 1200ms rounds to "1s", 4300ms rounds to "4s".
    expect(screen.getAllByText('<1s').length).toBe(2)
    expect(screen.getByText('1s')).toBeInTheDocument()
    expect(screen.getByText('4s')).toBeInTheDocument()
  })

  it('keys title promotion on suiteTests (not suiteName) — deleted-suite still renders as a suite report', () => {
    // Edge case: the orchestrator falls back
    // to `suiteName: null` when the suite lookup fails (deleted between
    // selection and download). Keying off suiteName would incorrectly
    // demote the report back to a variant-wide view. The frontend
    // discriminator is `suiteTests !== null` (set by the orchestrator
    // only when suite-filtered, regardless of name resolution).
    render(
      <VariantQualityLayout
        viewModel={vm({
          context: {
            appName: 'Acme Checkout',
            variantName: 'Production',
            windowLabel: 'Last 30 days',
            suiteName: null, // ← lookup failed
            runTypeLabel: 'Replay runs',
          },
          suiteTests: [
            { testName: 'cart loads', status: 'passed', durationMs: 1_200 },
          ],
        })}
      />,
    )
    // H1 falls back to "(unknown suite)" — never blank, never
    // misleadingly the variant name.
    expect(screen.getByRole('heading', { level: 1, name: '(unknown suite)' })).toBeInTheDocument()
    // The "Tests in suite" section still renders.
    expect(screen.getByText(/Tests in suite/i)).toBeInTheDocument()
  })

  it('renders the empty-state placeholder when suite-filtered but no runs in window', () => {
    render(
      <VariantQualityLayout
        viewModel={vm({
          context: {
            appName: 'Acme Checkout',
            variantName: 'Production',
            windowLabel: 'Last 30 days',
            suiteName: 'Smoke',
            runTypeLabel: 'Replay runs',
          },
          suiteTests: [],
        })}
      />,
    )
    expect(screen.getByText(/Tests in suite/i)).toBeInTheDocument()
    expect(screen.getByText(/No runs in this window/i)).toBeInTheDocument()
  })

  it('stamps the report definition (id + version) in the footer', () => {
    render(<VariantQualityLayout viewModel={vm()} />)
    expect(screen.getByText(/variant-quality v1/)).toBeInTheDocument()
  })

  it("prints the generated time and trend dates in the snapshot's zone", () => {
    render(<VariantQualityLayout viewModel={vm({ timeZone: 'America/Los_Angeles' })} />)
    // 18:30 UTC on May 22 is 11:30 AM PDT, in the header and the footer.
    expect(screen.getAllByText(/May 22, 2026, 11:30 AM PDT/)).toHaveLength(2)
    // The first run, at midnight UTC on May 1, was still Apr 30 in Los Angeles.
    expect(screen.getByText('Apr 30, 2026')).toBeInTheDocument()
    expect(screen.getByText('May 14, 2026')).toBeInTheDocument()
  })

  it('prints UTC for a snapshot saved before reports carried a zone', () => {
    render(<VariantQualityLayout viewModel={vm()} />)
    expect(screen.getAllByText(/May 22, 2026, 06:30 PM UTC/)).toHaveLength(2)
    expect(screen.getByText('May 1, 2026')).toBeInTheDocument()
  })

  it('links back to the live dashboard URL in the footer', () => {
    render(<VariantQualityLayout viewModel={vm()} />)
    const link = screen.getByRole('link', {
      name: /workspaces\/ws-1\/variants\/var-1\/dashboard/,
    })
    expect(link).toHaveAttribute(
      'href',
      'https://example.test/workspaces/ws-1/variants/var-1/dashboard',
    )
  })
})
