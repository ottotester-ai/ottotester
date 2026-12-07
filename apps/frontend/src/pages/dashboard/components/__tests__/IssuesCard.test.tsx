/**
 * IssuesCard — render + interaction coverage.
 * Pins: groups render per test; a passing test with issues is flagged;
 * the single toggle expands/collapses all groups; the copy controls put
 * readable text on the clipboard; empty + loading states.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent, act, cleanup } from '@testing-library/react'

import { IssuesCard } from '../IssuesCard'
import type { RunIssueTest } from '@/lib/api'

const writeText = vi.fn<(s: string) => Promise<void>>()

beforeEach(() => {
  vi.useFakeTimers()
  writeText.mockReset().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText },
    configurable: true,
  })
})
afterEach(() => {
  vi.useRealTimers()
  cleanup()
})

const TESTS: RunIssueTest[] = [
  {
    testId: 'p1',
    testName: 'checkout flow',
    testFile: 'checkout.spec.ts',
    status: 'passed',
    console: [
      { kind: 'console-error', message: 'boom', errorName: 'TypeError', source: 'https://cdn.example.com/img/flag.png', relativeMs: 800 },
    ],
    network: [
      { method: 'GET', url: 'https://api.example.com/api/cart?id=42', status: 500, durationMs: 240, relativeMs: 1200, pending: false },
    ],
  },
  {
    testId: 'f1',
    testName: 'promo code',
    testFile: 'checkout.spec.ts',
    status: 'failed',
    console: [{ kind: 'console-warn', message: 'deprecated', relativeMs: 300 }],
    network: [],
  },
]

describe('IssuesCard', () => {
  it('renders nothing when there are no tests with issues', () => {
    const { container } = render(<IssuesCard tests={[]} />)
    expect(container.innerHTML).toBe('')
  })

  it('shows a loading state while fetching', () => {
    render(<IssuesCard tests={[]} isLoading />)
    expect(screen.getByText('Loading issues…')).toBeInTheDocument()
  })

  it('renders a group per test and flags a passing test that still had issues', () => {
    render(<IssuesCard tests={TESTS} />)
    expect(screen.getByText('checkout flow')).toBeInTheDocument()
    expect(screen.getByText('promo code')).toBeInTheDocument()
    // Only the passing test is flagged.
    expect(screen.getAllByText('passed, but…')).toHaveLength(1)
    // Events are visible (groups default expanded).
    expect(screen.getByText('boom')).toBeInTheDocument()
    // Network rows show the FULL URL (host + path + query), not a path-only form.
    expect(screen.getByText('https://api.example.com/api/cart?id=42')).toBeInTheDocument()
    // Console rows surface the source location (e.g. the failing resource URL).
    expect(screen.getByText('https://cdn.example.com/img/flag.png')).toBeInTheDocument()
  })

  it('collapses and expands every group from the single header toggle', () => {
    render(<IssuesCard tests={TESTS} />)
    // All expanded initially → the toggle offers "Collapse all".
    const toggle = screen.getByRole('button', { name: 'Collapse all' })
    fireEvent.click(toggle)
    // Events hidden; toggle now offers "Expand all".
    expect(screen.queryByText('boom')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Expand all' })).toBeInTheDocument()
  })

  it('copies all issues as readable text', async () => {
    render(<IssuesCard tests={TESTS} />)
    fireEvent.click(screen.getByRole('button', { name: 'Copy all issues in this run' }))
    await act(async () => {})
    const text = writeText.mock.calls[0]![0]
    expect(text).toContain('checkout flow')
    expect(text).toContain('boom')
    // Copy carries the FULL network URL and the console source location.
    expect(text).toContain('https://api.example.com/api/cart?id=42')
    expect(text).toContain('https://cdn.example.com/img/flag.png')
  })

  it("toggles one test's group from its header, and its copy button only copies", async () => {
    render(<IssuesCard tests={TESTS} />)
    const header = screen.getByRole('button', { name: /checkout flow.*passed, but/, expanded: true })
    expect(header).toHaveAttribute('aria-expanded', 'true')

    // The copy button beside the header copies and leaves the group open.
    fireEvent.click(screen.getByRole('button', { name: 'Copy issues for checkout flow' }))
    await act(async () => {})
    expect(writeText).toHaveBeenCalledTimes(1)
    expect(writeText.mock.calls[0]![0]).toContain('checkout flow')
    expect(header).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('boom')).toBeInTheDocument()

    // The header itself collapses the group, and only this one.
    fireEvent.click(header)
    expect(header).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('boom')).not.toBeInTheDocument()
    expect(screen.getByText('deprecated')).toBeInTheDocument()

    fireEvent.click(header)
    expect(header).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('boom')).toBeInTheDocument()
  })
})
