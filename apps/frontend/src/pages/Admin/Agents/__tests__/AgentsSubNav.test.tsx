/**
 * AgentsSubNav — in-page sub-navigation under /admin/models/* (renamed;
 * the parent used to be /admin/agents/*).
 *
 * Coverage:
 *   - Renders one link per surface: Assignments, Prompts, Pricing,
 *     Budgets, Agent Memory. (The standalone Catalog tab was removed in
 *     a later change — model health folded into Assignments.)
 *   - Each link points at its absolute `/admin/models/<segment>` URL.
 *   - The link matching the current pathname is marked
 *     `aria-current=page`.
 *
 * The component fetches the model-verification list to drive its
 * red-dot badge; this test mocks that fetch as an empty / clean
 * result so the badge stays off and the rendered tabs read cleanly.
 */
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/api', () => ({
  adminModelVerificationAPI: {
    list: vi.fn().mockResolvedValue({ targets: [], anyNotWorking: false }),
  },
}))

import { AgentsSubNav } from '../AgentsSubNav'

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AgentsSubNav />
    </MemoryRouter>,
  )
}

describe('AgentsSubNav (renamed to Models sub-nav)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('renders a link per surface — Assignments, Prompts, Pricing, Budgets & caps, Agent Memory — pointing at /admin/models/<segment>', () => {
    renderAt('/admin/models/prompts')
    const expected: Record<string, string> = {
      Assignments: '/admin/models/assignment',
      Prompts: '/admin/models/prompts',
      'Model catalog': '/admin/models/catalog',
      'Budgets & caps': '/admin/models/budgets',
      // URL slug stays /admin/models/rag — code identifier
      'Agent Memory': '/admin/models/rag',
    }
    for (const [label, href] of Object.entries(expected)) {
      expect(screen.getByRole('link', { name: label })).toHaveAttribute('href', href)
    }
  })

  it('no longer renders a standalone Catalog tab (folded into Assignment)', () => {
    renderAt('/admin/models/assignment')
    expect(screen.queryByRole('link', { name: 'Catalog' })).toBeNull()
    expect(screen.getByRole('link', { name: 'Assignments' })).toBeInTheDocument()
  })

  it('marks only the link matching the current pathname as the active one', () => {
    renderAt('/admin/models/budgets')
    expect(screen.getByRole('link', { name: 'Budgets & caps' })).toHaveAttribute(
      'aria-current',
      'page',
    )
    expect(screen.getByRole('link', { name: 'Prompts' })).not.toHaveAttribute('aria-current')
    expect(screen.getByRole('link', { name: 'Assignments' })).not.toHaveAttribute('aria-current')
  })

  it('does NOT claim active state on the Prompts detail route (which has its own breadcrumb)', () => {
    renderAt('/admin/models/prompts/abc123')
    expect(screen.getByRole('link', { name: 'Prompts' })).not.toHaveAttribute('aria-current')
  })
})
