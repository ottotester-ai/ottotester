/**
 * RunDetailLayout render tests.
 *
 * Same shape as `VariantQualityLayout.test.tsx`: a fixture view model
 * + assertions that the layout consumes it end-to-end (context,
 * summary, regression section, failure breakdown, top-failures table,
 * footer with version + live-view link).
 */
import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { RunDetailLayout } from '../layouts/RunDetailLayout'
import type { RunDetailViewModel } from '../types'

function vm(overrides?: Partial<RunDetailViewModel>): RunDetailViewModel {
  const base: RunDetailViewModel = {
    definition: { id: 'run-detail', version: 1 },
    generatedAt: '2026-05-22T18:30:00.000Z',
    context: {
      appName: 'Acme Checkout',
      variantName: 'Production',
      suiteName: 'smoke',
      runId: 'rid-abc12345-6789-0123-4567-890abcdef012',
      runType: 'replay',
      status: 'completed',
      startedAt: '2026-05-22T18:25:00.000Z',
      completedAt: '2026-05-22T18:29:30.000Z',
      durationMs: 270_000,
      tags: { release: 'v2.3', environment: 'staging' },
    },
    summary: { total: 47, passed: 41, failed: 4, skipped: 2 },
    regression: {
      priorRunId: 'rid-prev1234-aaaa-bbbb-cccc-ddddeeeeffff',
      newlyFailing: 3,
      newlyPassing: 1,
      persistentlyFailing: 1,
      flipped: 2,
    },
    failures: {
      total: 6,
      byDefectType: { product: 4, broken: 2, uncategorized: 0 },
      byCategory: [
        { errorType: 'assertion-failure', count: 4 },
        { errorType: 'selector-not-found', count: 2 },
      ],
      topFailures: [
        {
          testName: 'checkout · applies coupon',
          errorType: 'assertion-failure',
          errorPreview: 'expect(button).toBeEnabled() — got disabled',
        },
        {
          testName: 'login · SSO redirect',
          errorType: 'selector-not-found',
          errorPreview: 'could not find locator [data-test="sso-btn"]',
        },
      ],
    },
    liveViewUrl:
      'https://example.test/workspaces/ws-1/variants/var-1/runs/rid-abc12345',
  }
  return { ...base, ...overrides }
}

describe('RunDetailLayout', () => {
  it('renders the run-identity header (variant, app, suite, runId, status)', () => {
    render(<RunDetailLayout viewModel={vm()} />)
    expect(screen.getByText('Production')).toBeInTheDocument()
    expect(screen.getByText(/Acme Checkout/)).toBeInTheDocument()
    expect(screen.getByText(/Suite: smoke/)).toBeInTheDocument()
    expect(
      screen.getByText('rid-abc12345-6789-0123-4567-890abcdef012'),
    ).toBeInTheDocument()
    expect(screen.getByText('completed')).toBeInTheDocument()
    // The kind badge says it as the screens do.
    expect(screen.getByText('Replay')).toBeInTheDocument()
    expect(screen.queryByText('replay')).not.toBeInTheDocument()
  })

  it('renders the run tags as inline chips', () => {
    render(<RunDetailLayout viewModel={vm()} />)
    expect(screen.getByText('release=v2.3')).toBeInTheDocument()
    expect(screen.getByText('environment=staging')).toBeInTheDocument()
  })

  it('renders the summary tiles with their counts', () => {
    render(<RunDetailLayout viewModel={vm()} />)
    // Tile labels confirm all four tiles render.
    expect(screen.getByText('Total')).toBeInTheDocument()
    expect(screen.getByText('Passed')).toBeInTheDocument()
    expect(screen.getByText('Failed')).toBeInTheDocument()
    expect(screen.getByText('Skipped')).toBeInTheDocument()
    // Values that are unique in the layout.
    expect(screen.getByText('47')).toBeInTheDocument()
    expect(screen.getByText('41')).toBeInTheDocument()
    // 4 and 2 also appear in the regression / failure-breakdown
    // sections — just confirm at least one occurrence (tile labels
    // above already prove the tiles themselves rendered).
    expect(screen.getAllByText('4').length).toBeGreaterThan(0)
    expect(screen.getAllByText('2').length).toBeGreaterThan(0)
  })

  it('renders the regression section with prior run id and per-bucket counts', () => {
    render(<RunDetailLayout viewModel={vm()} />)
    // Anchored regex matches the body chip's text node "vs prior run"
    // exactly, but not the section label "Regression vs prior run".
    expect(screen.getByText(/^vs prior run$/i)).toBeInTheDocument()
    expect(screen.getByText(/rid-prev/)).toBeInTheDocument()
    expect(screen.getByText('New failures')).toBeInTheDocument()
    expect(screen.getByText('Persistent failures')).toBeInTheDocument()
    expect(screen.getByText('Flipped')).toBeInTheDocument()
  })

  it('on a Generation run, says so in the badge and the run page\'s no-comparison sentence', () => {
    render(
      <RunDetailLayout
        viewModel={vm({
          context: {
            ...vm().context,
            runType: 'discovery',
          },
          regression: null,
        })}
      />,
    )
    expect(screen.getByText('Generation')).toBeInTheDocument()
    expect(
      screen.getByText(
        'No comparison with the last run. A Generation run writes a new set of tests each time, so there is nothing to compare.',
      ),
    ).toBeInTheDocument()
    expect(screen.queryByText(/discovery/i)).not.toBeInTheDocument()
  })

  it('shows the first-run note when there is no prior run', () => {
    render(
      <RunDetailLayout
        viewModel={vm({
          regression: {
            priorRunId: null,
            newlyFailing: 0,
            newlyPassing: 0,
            persistentlyFailing: 0,
            flipped: 0,
          },
        })}
      />,
    )
    expect(screen.getByText(/First run on this variant/i)).toBeInTheDocument()
  })

  it('renders the product / broken defect split and per-category list', () => {
    render(<RunDetailLayout viewModel={vm()} />)
    // Labels in the DefectFigure are unique.
    expect(screen.getByText('product defects')).toBeInTheDocument()
    expect(screen.getByText('broken')).toBeInTheDocument()
    // errorType strings appear in both the by-category list AND the
    // top-failures table; just confirm they render.
    expect(
      screen.getAllByText('assertion-failure').length,
    ).toBeGreaterThanOrEqual(1)
    expect(
      screen.getAllByText('selector-not-found').length,
    ).toBeGreaterThanOrEqual(1)
  })

  it('renders the top failing tests table with previews', () => {
    render(<RunDetailLayout viewModel={vm()} />)
    expect(screen.getByText('checkout · applies coupon')).toBeInTheDocument()
    expect(screen.getByText('login · SSO redirect')).toBeInTheDocument()
    expect(
      screen.getByText('expect(button).toBeEnabled() — got disabled'),
    ).toBeInTheDocument()
  })

  it('renders the captured-issues section from the view model', () => {
    render(
      <RunDetailLayout
        viewModel={vm({
          issues: {
            consoleCount: 3,
            networkCount: 1,
            testCount: 2,
            more: 0,
            tests: [
              { testName: 'checkout flow', status: 'failed', consoleCount: 2, networkCount: 1 },
              { testName: 'browse catalog', status: 'passed', consoleCount: 0, networkCount: 1 },
            ],
          },
        })}
      />,
    )
    expect(screen.getByText(/Captured issues \(2 tests\)/)).toBeInTheDocument()
    expect(screen.getByText('checkout flow')).toBeInTheDocument()
    expect(screen.getByText('browse catalog')).toBeInTheDocument()
    // A passing test with issues shows its result alongside a failing one.
    expect(screen.getByText('✓ passed')).toBeInTheDocument()
    expect(screen.getByText('✗ failed')).toBeInTheDocument()
  })

  it('omits the captured-issues section when the run captured nothing', () => {
    render(<RunDetailLayout viewModel={vm()} />) // base fixture has no `issues`
    expect(screen.queryByText(/Captured issues/)).not.toBeInTheDocument()
  })

  it('shows the "…and N more" note when the affected-test list is capped', () => {
    render(
      <RunDetailLayout
        viewModel={vm({
          issues: {
            consoleCount: 20,
            networkCount: 0,
            testCount: 18,
            more: 3,
            tests: [
              { testName: 'only one shown', status: 'failed', consoleCount: 1, networkCount: 0 },
            ],
          },
        })}
      />,
    )
    expect(screen.getByText(/and 3 more/i)).toBeInTheDocument()
  })

  it('shows the no-failures empty state when there are none', () => {
    render(
      <RunDetailLayout
        viewModel={vm({
          summary: { total: 47, passed: 47, failed: 0, skipped: 0 },
          failures: {
            total: 0,
            byDefectType: { product: 0, broken: 0, uncategorized: 0 },
            byCategory: [],
            topFailures: [],
          },
        })}
      />,
    )
    expect(screen.getByText(/No failures in this run/i)).toBeInTheDocument()
  })

  it('stamps the report definition (id + version) in the footer', () => {
    render(<RunDetailLayout viewModel={vm()} />)
    expect(screen.getByText(/run-detail v1/)).toBeInTheDocument()
  })

  it("prints the start and generated times in the snapshot's zone, named", () => {
    render(<RunDetailLayout viewModel={vm({ timeZone: 'America/Los_Angeles' })} />)
    // 18:25 and 18:30 UTC on May 22 are 11:25 and 11:30 AM PDT.
    expect(screen.getByText('Started May 22, 2026, 11:25 AM PDT')).toBeInTheDocument()
    expect(screen.getByText(/run-detail v1 · May 22, 2026, 11:30 AM PDT/)).toBeInTheDocument()
  })

  it('prints UTC for a snapshot saved before reports carried a zone', () => {
    render(<RunDetailLayout viewModel={vm()} />)
    expect(screen.getByText('Started May 22, 2026, 06:25 PM UTC')).toBeInTheDocument()
    expect(screen.getByText(/run-detail v1 · May 22, 2026, 06:30 PM UTC/)).toBeInTheDocument()
  })

  it('does not crash when context.tags is missing (Mongoose snapshot round-trip drops empty objects)', () => {
    // The orchestrator builds `tags: {}` defensively, but Mongoose's
    // Mixed-type snapshot round-trip drops empty objects in
    // production — `context.tags` arrives as `undefined`. Without
    // the consumer guard, `Object.entries(undefined)`
    // throws and the entire layout unmounts → blank PDF. This test
    // pins the guard against future regression.
    const broken = vm()
    delete (broken.context as { tags?: unknown }).tags
    // Just rendering without throwing is the assertion — a crash
    // would propagate out of `render()`.
    render(<RunDetailLayout viewModel={broken} />)
    expect(screen.getByText(/Run Detail Report/i)).toBeInTheDocument()
  })
})
