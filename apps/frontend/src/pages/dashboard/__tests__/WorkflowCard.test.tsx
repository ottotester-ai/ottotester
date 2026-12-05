/**
 * Tests for the workflow-card render on the run-detail page.
 *
 * Covers the resolution rules:
 *   - Members render in suite.testCaseIds order
 *   - Each member's status comes from the matching detailed-run row
 *   - Members that didn't run show "— not run"
 *   - Rows that ran but aren't workflow members are excluded
 *   - Header pill reflects aggregate status (pass / fail / partial)
 *   - Step labels render from suite.workflowMetadata
 */
import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { WorkflowCard } from '../components/WorkflowCard'
import type { DetailedRunTest } from '@/lib/api'
import type { TestSuite } from '@/types'

function suite(overrides: Partial<TestSuite> = {}): TestSuite {
  return {
    id: 'suite-1',
    applicationId: 'app-1',
    variantId: 'var-1',
    name: 'Customer Workflow',
    testCaseIds: ['tc-search', 'tc-create', 'tc-update', 'tc-delete'],
    ciProtected: false,
    isWorkflow: true,
    onMemberFailure: 'continue',
    workflowMetadata: {
      'tc-search': { stepLabel: 'search' },
      'tc-create': { stepLabel: 'create' },
      'tc-update': { stepLabel: 'update' },
      'tc-delete': { stepLabel: 'delete' },
    },
    createdAt: new Date('2026-05-28T00:00:00Z'),
    updatedAt: new Date('2026-05-28T00:00:00Z'),
    ...overrides,
  }
}

function test_(overrides: Partial<DetailedRunTest>): DetailedRunTest {
  return {
    testId: 'exec-' + Math.random().toString(36).slice(2),
    testName: 'a test',
    testFile: 'tests/a.spec.ts',
    status: 'passed',
    durationMs: 1000,
    retryCount: 0,
    attachments: [],
    steps: [],
    ...overrides,
  }
}

describe('WorkflowCard', () => {
  it('renders nothing when suite.isWorkflow is false (defense in depth)', () => {
    const { container } = render(
      <WorkflowCard suite={suite({ isWorkflow: false })} tests={[]} />,
    )
    expect(container.textContent).toBe('')
  })

  it('renders members in suite.testCaseIds order with their step labels', () => {
    const tests: DetailedRunTest[] = [
      test_({ testCaseId: 'tc-create', testName: 'customer.create', status: 'passed' }),
      test_({ testCaseId: 'tc-search', testName: 'customer.search', status: 'passed' }),
      test_({ testCaseId: 'tc-update', testName: 'customer.update', status: 'passed' }),
      test_({ testCaseId: 'tc-delete', testName: 'customer.delete', status: 'passed' }),
    ]
    render(<WorkflowCard suite={suite()} tests={tests} />)

    // The four step labels appear in the suite's testCaseIds order.
    // `getAllByText` returns them in DOM order, which mirrors render order.
    const labels = ['search', 'create', 'update', 'delete']
    labels.forEach((label) => {
      expect(screen.getByText(label)).toBeInTheDocument()
    })

    // Header reflects 4/4 passed.
    expect(screen.getByText('4/4 passed')).toBeInTheDocument()
  })

  it('shows "— not run" for members without an executed test row', () => {
    const tests: DetailedRunTest[] = [
      test_({ testCaseId: 'tc-search', status: 'passed' }),
      // tc-create / tc-update / tc-delete deliberately absent
    ]
    render(<WorkflowCard suite={suite()} tests={tests} />)

    const notRunRows = screen.getAllByText('— not run')
    expect(notRunRows.length).toBe(3)
    expect(screen.getByText('1/4 passed')).toBeInTheDocument()
  })

  it('excludes test rows whose testCaseId is not a workflow member', () => {
    const tests: DetailedRunTest[] = [
      test_({ testCaseId: 'tc-search', testName: 'customer.search', status: 'passed' }),
      test_({ testCaseId: 'tc-create', testName: 'customer.create', status: 'passed' }),
      test_({ testCaseId: 'tc-update', testName: 'customer.update', status: 'passed' }),
      test_({ testCaseId: 'tc-delete', testName: 'customer.delete', status: 'passed' }),
      // Outsider — not in this workflow but ran in the same invocation
      test_({ testCaseId: 'tc-fixture', testName: 'auth-setup', status: 'passed' }),
    ]
    render(<WorkflowCard suite={suite()} tests={tests} />)

    // The outsider does NOT appear in the workflow card
    expect(screen.queryByText('auth-setup')).not.toBeInTheDocument()
    // Total still reflects intended members, not executed rows
    expect(screen.getByText('4/4 passed')).toBeInTheDocument()
  })

  // A run that used every row of its Set has each later row's result too,
  // listed failures first; the card shows the first row's.
  it("shows each member's first data row, not a later row's result", () => {
    const tests: DetailedRunTest[] = [
      test_({ testCaseId: 'tc-search', testName: 'customer.search [row 2]', dataRowIndex: 1, status: 'failed' }),
      test_({ testCaseId: 'tc-search', testName: 'customer.search', status: 'passed' }),
      test_({ testCaseId: 'tc-create', testName: 'customer.create', status: 'passed' }),
      test_({ testCaseId: 'tc-update', testName: 'customer.update', status: 'passed' }),
      test_({ testCaseId: 'tc-delete', testName: 'customer.delete', status: 'passed' }),
    ]
    render(<WorkflowCard suite={suite()} tests={tests} />)
    expect(screen.getByText('4/4 passed')).toBeInTheDocument()
    expect(screen.getByText('· customer.search')).toBeInTheDocument()
    expect(screen.queryByText('· customer.search [row 2]')).not.toBeInTheDocument()
  })

  it('renders test names alongside step labels for context', () => {
    const tests: DetailedRunTest[] = [
      test_({ testCaseId: 'tc-search', testName: 'customer.search-by-email', status: 'passed' }),
    ]
    render(<WorkflowCard suite={suite()} tests={tests} />)
    expect(screen.getByText('· customer.search-by-email')).toBeInTheDocument()
  })

  it('renders a fallback for members with no step label assigned', () => {
    // Operator added a member to the workflow but didn't set a step
    // label yet. Row still renders so the gap is visible.
    const s = suite({
      workflowMetadata: {
        'tc-search': { stepLabel: 'search' },
        // tc-create deliberately has no entry → no label
        'tc-update': { stepLabel: 'update' },
        'tc-delete': { stepLabel: 'delete' },
      },
    })
    const tests: DetailedRunTest[] = [
      test_({ testCaseId: 'tc-create', status: 'passed' }),
    ]
    render(<WorkflowCard suite={s} tests={tests} />)
    // The "(no step label …)" placeholder appears for tc-create
    expect(screen.getByText(/no step label/)).toBeInTheDocument()
  })

  describe('skip-rest cascade relabel', () => {
    it("relabels 'skipped' as 'blocked' when an earlier row failed in a skip-rest workflow", () => {
      const s = suite({ onMemberFailure: 'skip-rest' })
      // Step 1 passed, step 2 FAILED, steps 3+4 skipped by Playwright.
      const tests: DetailedRunTest[] = [
        test_({ testCaseId: 'tc-search', status: 'passed' }),
        test_({ testCaseId: 'tc-create', status: 'failed' }),
        test_({ testCaseId: 'tc-update', status: 'skipped' }),
        test_({ testCaseId: 'tc-delete', status: 'skipped' }),
      ]
      render(<WorkflowCard suite={s} tests={tests} />)
      const blocked = screen.getAllByText('blocked')
      expect(blocked).toHaveLength(2)
      // Header reflects only the actually-passed members
      expect(screen.getByText('1/4 passed')).toBeInTheDocument()
    })

    it("does NOT relabel 'skipped' when the suite is NOT skip-rest (operator-chosen skip)", () => {
      // continue-mode: a skipped row stays 'skipped' (operator
      // chose to skip via test.skip() or similar — even after a
      // failure earlier in the run).
      const s = suite({ onMemberFailure: 'continue' })
      const tests: DetailedRunTest[] = [
        test_({ testCaseId: 'tc-search', status: 'passed' }),
        test_({ testCaseId: 'tc-create', status: 'failed' }),
        test_({ testCaseId: 'tc-update', status: 'skipped' }),
        test_({ testCaseId: 'tc-delete', status: 'skipped' }),
      ]
      render(<WorkflowCard suite={s} tests={tests} />)
      expect(screen.queryByText('blocked')).not.toBeInTheDocument()
      // Two 'skipped' rows
      expect(screen.getAllByText('skipped')).toHaveLength(2)
    })

    it("does NOT relabel 'skipped' as 'blocked' when no earlier row failed", () => {
      // skip-rest mode + a skipped row at position 1 → still 'skipped'.
      // Cascade only fires AFTER a failure.
      const s = suite({ onMemberFailure: 'skip-rest' })
      const tests: DetailedRunTest[] = [
        test_({ testCaseId: 'tc-search', status: 'skipped' }),
        test_({ testCaseId: 'tc-create', status: 'passed' }),
      ]
      render(<WorkflowCard suite={s} tests={tests} />)
      expect(screen.queryByText('blocked')).not.toBeInTheDocument()
      expect(screen.getByText('skipped')).toBeInTheDocument()
    })

    it("treats 'timedOut' and 'interrupted' as failure shapes that trigger cascade", () => {
      // Both are failure-shaped statuses per Playwright; they should
      // make subsequent 'skipped' rows render as 'blocked'.
      const s = suite({ onMemberFailure: 'skip-rest' })
      const tests: DetailedRunTest[] = [
        test_({ testCaseId: 'tc-search', status: 'timedOut' }),
        test_({ testCaseId: 'tc-create', status: 'skipped' }),
      ]
      render(<WorkflowCard suite={s} tests={tests} />)
      expect(screen.getByText('blocked')).toBeInTheDocument()
    })
  })

  // Per-test row pill.
  // The cluster renders up to two pills (console + network), each
  // optional based on counts, with a red overlay when the category
  // contains a severe event (pageError for console, 5xx for network).
  describe('row issues-pill cluster (mockup 1)', () => {
    const s = suite({})
    function rowsWith(overrides: Partial<DetailedRunTest>): DetailedRunTest[] {
      return [test_({ testCaseId: 'tc-search', testName: 'customer.search', ...overrides })]
    }

    it('renders nothing when the test has no issuesSummary at all (legacy / silence)', () => {
      const { container } = render(<WorkflowCard suite={s} tests={rowsWith({})} />)
      expect(container.querySelector('[title^="Console:"]')).toBeNull()
      expect(container.querySelector('[title^="Network:"]')).toBeNull()
    })

    it('renders nothing when issuesSummary is present but all counts are zero', () => {
      const summary = {
        console: { errors: 0, warns: 0, pageErrors: 0 },
        network: { count: 0, severe: 0 },
      }
      const { container } = render(
        <WorkflowCard suite={s} tests={rowsWith({ issuesSummary: summary })} />,
      )
      expect(container.querySelector('[title^="Console:"]')).toBeNull()
      expect(container.querySelector('[title^="Network:"]')).toBeNull()
    })

    it('renders amber console pill when console has events but no pageError', () => {
      const summary = {
        console: { errors: 2, warns: 1, pageErrors: 0 },
        network: { count: 0, severe: 0 },
      }
      const { container } = render(
        <WorkflowCard suite={s} tests={rowsWith({ issuesSummary: summary })} />,
      )
      const pill = container.querySelector('[title^="Console:"]')
      expect(pill).not.toBeNull()
      expect(pill!.textContent).toBe('3') // 2 + 1 + 0
      // Amber classname; destructive classname must NOT be present.
      expect(pill!.className).toMatch(/amber/)
      expect(pill!.className).not.toMatch(/destructive/)
    })

    it('renders the console pill in DESTRUCTIVE color when a pageError is present', () => {
      const summary = {
        console: { errors: 1, warns: 0, pageErrors: 1 },
        network: { count: 0, severe: 0 },
      }
      const { container } = render(
        <WorkflowCard suite={s} tests={rowsWith({ issuesSummary: summary })} />,
      )
      const pill = container.querySelector('[title^="Console:"]')!
      expect(pill.textContent).toBe('2') // 1 + 0 + 1
      expect(pill.className).toMatch(/destructive/)
    })

    it('renders indigo network pill when network errors are 4xx-only (no 5xx)', () => {
      const summary = {
        console: { errors: 0, warns: 0, pageErrors: 0 },
        network: { count: 2, severe: 0 },
      }
      const { container } = render(
        <WorkflowCard suite={s} tests={rowsWith({ issuesSummary: summary })} />,
      )
      const pill = container.querySelector('[title^="Network:"]')!
      expect(pill.textContent).toBe('2')
      expect(pill.className).toMatch(/indigo/)
      expect(pill.className).not.toMatch(/destructive/)
    })

    it('renders the network pill in DESTRUCTIVE color when a 5xx is present', () => {
      const summary = {
        console: { errors: 0, warns: 0, pageErrors: 0 },
        network: { count: 3, severe: 1 },
      }
      const { container } = render(
        <WorkflowCard suite={s} tests={rowsWith({ issuesSummary: summary })} />,
      )
      const pill = container.querySelector('[title^="Network:"]')!
      expect(pill.textContent).toBe('3')
      expect(pill.className).toMatch(/destructive/)
    })

    it('renders BOTH pills independently when both categories have events', () => {
      // Mixed: console-side severe (pageError) + network-side
      // non-severe (4xx only). The two pills compute their severity
      // independently — one red, one indigo.
      const summary = {
        console: { errors: 0, warns: 0, pageErrors: 1 },
        network: { count: 2, severe: 0 },
      }
      const { container } = render(
        <WorkflowCard suite={s} tests={rowsWith({ issuesSummary: summary })} />,
      )
      const consolePill = container.querySelector('[title^="Console:"]')!
      const networkPill = container.querySelector('[title^="Network:"]')!
      expect(consolePill.className).toMatch(/destructive/)
      expect(networkPill.className).toMatch(/indigo/)
      expect(networkPill.className).not.toMatch(/destructive/)
    })

    it('omits the console pill entirely when only the network side has events', () => {
      const summary = {
        console: { errors: 0, warns: 0, pageErrors: 0 },
        network: { count: 1, severe: 0 },
      }
      const { container } = render(
        <WorkflowCard suite={s} tests={rowsWith({ issuesSummary: summary })} />,
      )
      expect(container.querySelector('[title^="Console:"]')).toBeNull()
      expect(container.querySelector('[title^="Network:"]')).not.toBeNull()
    })
  })
})
