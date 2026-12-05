/**
 * `DetailedTestResultsView` smoke tests. Verifies the render
 * branches that matter:
 *   - empty file list renders the no-executions placeholder
 *   - failing tests render their error message + screenshot
 *   - passing/skipped tests render as compact one-liners (no
 *     error block, no screenshot)
 *   - file header shows counts + filename
 *   - run-level header echoes the regression-report framing
 */
import { describe, it, expect } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import { afterEach } from 'vitest'

import { DetailedTestResultsView } from '../ViewRoot'
import { RenderModeProvider } from '@/print/RenderModeContext'
import type {
  DetailedTestResultsViewModel,
  DtrFileSection,
  DtrTest,
} from '@/print/types'

afterEach(() => cleanup())

function vm(
  overrides: Partial<DetailedTestResultsViewModel> = {},
): DetailedTestResultsViewModel {
  return {
    definition: { id: 'detailed-test-results', version: 1 },
    generatedAt: '2026-05-23T14:00:00.000Z',
    context: {
      appName: 'Acme',
      variantName: 'Acme variant',
      suiteName: 'Checkout',
      runId: 'run-1',
      runType: 'replay',
      status: 'completed',
      startedAt: '2026-05-23T13:00:00.000Z',
      completedAt: '2026-05-23T13:01:00.000Z',
      durationMs: 60000,
      tags: {},
    },
    summary: { total: 0, passed: 0, failed: 0, skipped: 0 },
    files: [],
    liveViewUrl: 'https://app.test/workspaces/ws-1/runs/run-1/report',
    ...overrides,
  }
}

function fileSection(overrides: Partial<DtrFileSection> = {}): DtrFileSection {
  return {
    filePath: 'checkout.spec.ts',
    counts: { total: 1, passed: 0, failed: 1, skipped: 0 },
    tests: [],
    ...overrides,
  }
}

function test(overrides: Partial<DtrTest> = {}): DtrTest {
  return {
    testId: 't1',
    testName: 'a test',
    status: 'passed',
    durationMs: 100,
    retryCount: 0,
    liveReportUrl: '#?testId=t1',
    ...overrides,
  }
}

function renderInPrintMode(model: DetailedTestResultsViewModel) {
  return render(
    <RenderModeProvider value="print">
      <DetailedTestResultsView viewModel={model} />
    </RenderModeProvider>,
  )
}

describe('DetailedTestResultsView — the zone times print in', () => {
  it("prints the start and generated times in the snapshot's zone, named", () => {
    renderInPrintMode(vm({ timeZone: 'America/Los_Angeles' }))
    // 13:00 and 14:00 UTC on May 23 are 06:00 and 07:00 PDT.
    expect(screen.getByText('Started May 23, 2026, 06:00 AM PDT')).toBeInTheDocument()
    expect(screen.getByText(/May 23, 2026, 07:00 AM PDT/)).toBeInTheDocument()
  })

  it('prints UTC for a snapshot saved before reports carried a zone', () => {
    renderInPrintMode(vm())
    expect(screen.getByText('Started May 23, 2026, 01:00 PM UTC')).toBeInTheDocument()
    expect(screen.getByText(/May 23, 2026, 02:00 PM UTC/)).toBeInTheDocument()
  })
})

describe('DetailedTestResultsView', () => {
  it('renders the regression-report eyebrow in the header (no OttoTester prefix)', () => {
    renderInPrintMode(vm())
    // The "OttoTester ·" prefix on the body eyebrow was dropped —
    // brand identity is established by the per-page PDF header
    // (logo + wordmark) and footer; a third instance was redundant.
    expect(screen.getByText(/^Regression Report$/i)).toBeInTheDocument()
    expect(screen.queryByText(/OttoTester · Regression Report/i)).toBeNull()
    // Suite name takes precedence over variant name in the H1.
    expect(screen.getByRole('heading', { level: 1, name: 'Checkout' })).toBeInTheDocument()
  })

  it('falls back to variant name when there is no suite', () => {
    renderInPrintMode(vm({
      context: { ...vm().context, suiteName: null },
    }))
    expect(screen.getByRole('heading', { level: 1, name: 'Acme variant' })).toBeInTheDocument()
  })

  it('renders the no-executions placeholder when files is empty', () => {
    renderInPrintMode(vm())
    expect(screen.getByText(/No test executions recorded/i)).toBeInTheDocument()
  })

  it('renders a failing test card with error message + screenshot + deep-link', () => {
    renderInPrintMode(vm({
      files: [
        fileSection({
          tests: [
            test({
              testId: 'fail-1',
              testName: 'checkout submits',
              status: 'failed',
              errorType: 'assertion-failure',
              errorMessage: 'AssertionError: expected #submit to be visible',
              screenshot: 'data:image/png;base64,FAKE',
              liveReportUrl: 'https://app.test/runs/run-1/report#?testId=fail-1',
            }),
          ],
        }),
      ],
    }))

    expect(screen.getByText('checkout submits')).toBeInTheDocument()
    expect(screen.getByText('assertion-failure')).toBeInTheDocument()
    expect(screen.getByText(/AssertionError: expected #submit/)).toBeInTheDocument()
    const img = screen.getByRole('img', { name: /Failure screenshot for checkout submits/ })
    expect(img).toHaveAttribute('src', 'data:image/png;base64,FAKE')
    const link = screen.getByRole('link', { name: /View in detailed report/ })
    expect(link).toHaveAttribute('href', 'https://app.test/runs/run-1/report#?testId=fail-1')
  })

  it('renders passing tests with their step list (no error block, no screenshot)', () => {
    // The test-card layout is unified across all statuses — passing
    // tests now render with the same shell as failing ones, just
    // without the error block / screenshot (which are conditional on
    // their respective fields being present). Step list renders too
    // when steps are present (user requested "always print step
    // level details, no matter what").
    renderInPrintMode(vm({
      files: [
        fileSection({
          counts: { total: 1, passed: 1, failed: 0, skipped: 0 },
          tests: [
            test({
              testId: 'pass-1',
              testName: 'cart loads',
              status: 'passed',
              durationMs: 250,
              steps: [
                { name: 'navigate to /cart', category: 'pw:api', status: 'passed', durationMs: 412, startedAt: '2026-05-23T12:00:00.000Z' },
                { name: 'wait for #cart', category: 'expect', status: 'passed', durationMs: 798, startedAt: '2026-05-23T12:00:01.000Z' },
              ],
            }),
          ],
        }),
      ],
    }))

    expect(screen.getByText('cart loads')).toBeInTheDocument()
    // Step list renders for passing tests too.
    expect(screen.getByText(/Steps \(2\)/)).toBeInTheDocument()
    expect(screen.getByText('navigate to /cart')).toBeInTheDocument()
    // No error block — passing test has no errorMessage.
    expect(screen.queryByText(/AssertionError/i)).toBeNull()
    // No screenshot — passing test has no screenshot.
    expect(screen.queryByRole('img', { name: /Failure screenshot/ })).toBeNull()
    // Deep-link to detailed report renders for all tests (the link
    // is unconditional in the unified card layout).
    expect(screen.getByRole('link', { name: /View in detailed report/ })).toBeInTheDocument()
  })

  it('renders skipped tests with their duration (no longer omits the value)', () => {
    // The card layout is unified — skipped tests now show their
    // duration like every other test. The old compact branch hid
    // the duration to avoid showing "—" for the typical 0 value,
    // but `fmtDuration(0)` returns "—" which is a legit display
    // for "no time elapsed", and consistency across statuses
    // reads better than the special case did.
    renderInPrintMode(vm({
      files: [
        fileSection({
          counts: { total: 1, passed: 0, failed: 0, skipped: 1 },
          tests: [
            test({
              testId: 'skip-1',
              testName: 'cart loads',
              status: 'skipped',
              durationMs: 0,
            }),
          ],
        }),
      ],
    }))

    expect(screen.getByText('cart loads')).toBeInTheDocument()
    // Duration cell renders (with "—" for 0ms — fmtDuration's
    // "no data" fallback applies to 0).
    expect(screen.getByText('—')).toBeInTheDocument()
  })

  it('counts timedOut and interrupted as failing in the per-file header line', () => {
    renderInPrintMode(vm({
      files: [
        fileSection({
          filePath: 'a.spec.ts',
          counts: { total: 2, passed: 0, failed: 2, skipped: 0 },
          tests: [
            test({ testId: 't1', status: 'timedOut' }),
            test({ testId: 't2', status: 'interrupted' }),
          ],
        }),
      ],
    }))

    expect(screen.getByText(/2 failing/i)).toBeInTheDocument()
  })

  it('renders the file header with just the basename + count strip (full path lives in the title attr for hover)', () => {
    renderInPrintMode(vm({
      files: [
        fileSection({
          filePath: 'tests/specs/checkout.spec.ts',
          counts: { total: 3, passed: 1, failed: 1, skipped: 1 },
          tests: [
            test({ testId: 't1', status: 'failed' }),
            test({ testId: 't2', status: 'skipped' }),
            test({ testId: 't3', status: 'passed' }),
          ],
        }),
      ],
    }))

    // Just the basename renders as visible text — the directory
    // prefix is noise in a PDF (every test in the section is
    // visibly under this file already).
    expect(screen.getByText('checkout.spec.ts')).toBeInTheDocument()
    expect(screen.queryByText('tests/specs/checkout.spec.ts')).toBeNull()
    // Full path is preserved as the `title` attribute so hovering
    // (in screen mode, future) reveals the source location.
    const header = screen.getByText('checkout.spec.ts')
    expect(header).toHaveAttribute('title', 'tests/specs/checkout.spec.ts')
    expect(screen.getByText(/3 tests/i)).toBeInTheDocument()
    expect(screen.getByText(/1 failing/i)).toBeInTheDocument()
    expect(screen.getByText(/1 skipped/i)).toBeInTheDocument()
  })

  it('renders "Unattributed" for sections with null filePath (legacy rows)', () => {
    renderInPrintMode(vm({
      files: [fileSection({ filePath: null })],
    }))
    expect(screen.getByText('Unattributed')).toBeInTheDocument()
  })

  it('renders tags as chips when present', () => {
    renderInPrintMode(vm({
      context: { ...vm().context, tags: { release: 'v2.3', env: 'prod' } },
    }))
    expect(screen.getByText('release=v2.3')).toBeInTheDocument()
    expect(screen.getByText('env=prod')).toBeInTheDocument()
  })

  it('renders the step list (Rich tier) for failing tests when steps are present', () => {
    renderInPrintMode(vm({
      files: [
        fileSection({
          counts: { total: 1, passed: 0, failed: 1, skipped: 0 },
          tests: [
            test({
              testId: 'fail-1',
              testName: 'checkout submits',
              status: 'failed',
              errorMessage: 'AssertionError',
              steps: [
                { name: 'navigate to /cart', category: 'pw:api', status: 'passed', durationMs: 412, startedAt: '2026-05-23T12:00:00.000Z' },
                { name: 'wait for #cart', category: 'expect', status: 'passed', durationMs: 798, startedAt: '2026-05-23T12:00:01.000Z' },
                {
                  name: 'expect #submit visible',
                  category: 'expect',
                  status: 'failed',
                  durationMs: 923,
                  startedAt: '2026-05-23T12:00:02.000Z',
                  errorMessage: 'expected #submit to be visible',
                },
              ],
            }),
          ],
        }),
      ],
    }))

    // Section header + per-step rows.
    expect(screen.getByText(/Steps \(3\)/)).toBeInTheDocument()
    expect(screen.getByText('navigate to /cart')).toBeInTheDocument()
    expect(screen.getByText('wait for #cart')).toBeInTheDocument()
    expect(screen.getByText('expect #submit visible')).toBeInTheDocument()
    // Per-step durations render as ms.
    expect(screen.getByText('412ms')).toBeInTheDocument()
    expect(screen.getByText('923ms')).toBeInTheDocument()
    // Failed step's error message renders inline below the row.
    expect(screen.getByText(/expected #submit to be visible/)).toBeInTheDocument()
  })

  it('does not render the step section when a failing test has no steps (Standard-tier fallback)', () => {
    renderInPrintMode(vm({
      files: [
        fileSection({
          counts: { total: 1, passed: 0, failed: 1, skipped: 0 },
          tests: [
            test({
              testId: 'fail-1',
              testName: 'checkout submits',
              status: 'failed',
              errorMessage: 'AssertionError',
              // No `steps` field — fallback to Standard tier.
            }),
          ],
        }),
      ],
    }))
    // Error message + name still render; just no Steps section.
    expect(screen.getByText('checkout submits')).toBeInTheDocument()
    expect(screen.getByText('AssertionError')).toBeInTheDocument()
    expect(screen.queryByText(/^Steps \(/)).toBeNull()
  })

  it('does not crash when context.tags is missing (Mongoose snapshot round-trip drops empty objects)', () => {
    // The orchestrator builds `tags: {}` defensively, but Mongoose's
    // Mixed-type snapshot round-trip drops empty objects in
    // production — `context.tags` arrives as `undefined`. Without
    // the consumer guard added in this PR, `Object.entries(undefined)`
    // throws and the entire layout unmounts → blank PDF. This test
    // pins the guard against future regression.
    const broken = vm()
    // Force the field off; the typed shape says it's required, so
    // we have to cast to mirror what production actually sends.
    delete (broken.context as { tags?: unknown }).tags
    // Just rendering without throwing is the assertion — a crash
    // would propagate out of `render()`.
    renderInPrintMode(broken)
    expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument()
  })
})
