/**
 * AdminPage — discovery grid for every admin feature.
 *
 * Contract:
 *   - Heading + tagline.
 *   - ALL sections from `ADMIN_SECTIONS` are visible (shipped + unbuilt).
 *   - Shipped sections render as clickable `<Link>`s pointing at the
 *     real route under `/admin/<segment>`.
 *   - Unbuilt sections render as non-interactive cards with a
 *     "Coming soon" badge. They DO NOT emit a link role — clicking
 *     them does nothing.
 *
 * The page is identity-tier — no workspace prefix on any href — so
 * the test only needs `MemoryRouter` for the `Link` rendering and
 * no provider plumbing.
 */
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { describe, it, expect, vi } from 'vitest'

// The discovery page fetches the model-verification list on mount
// to drive the per-section "Needs attention" badge. Stub a
// clean response so the discovery tests see no badge unless one is
// asserted explicitly.
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    adminModelVerificationAPI: {
      list: vi.fn().mockResolvedValue({ targets: [], anyNotWorking: false }),
      verify: vi.fn(),
      runAllNow: vi.fn(),
    },
  }
})

import { AdminPage } from '../index'
import { ADMIN_SECTIONS } from '../sections'

function renderAdmin() {
  return render(
    <MemoryRouter>
      <AdminPage />
    </MemoryRouter>,
  )
}

describe('AdminPage — discovery grid', () => {
  it('renders the heading + tagline', () => {
    renderAdmin()
    expect(screen.getByRole('heading', { level: 1, name: 'Global Admin' })).toBeInTheDocument()
    expect(screen.getByText(/operational tools/i)).toBeInTheDocument()
  })

  it('renders every catalog section as a visible card (shipped + unbuilt both surface)', () => {
    renderAdmin()
    for (const s of ADMIN_SECTIONS) {
      // Card heading is the section label, regardless of status.
      expect(screen.getByRole('heading', { level: 2, name: s.label })).toBeInTheDocument()
      // Match a representative substring of the description rather
      // than the literal full string — robust against future copy
      // tweaks or markup splits (a `<strong>` or line-break inside
      // the description would silently break getByText(literal)).
      const descSnippet = s.description.split(/[,.]/)[0].trim()
      expect(screen.getByText(new RegExp(descSnippet.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'))).toBeInTheDocument()
    }
  })

  it('has no Build block: the version panel moved to About', () => {
    renderAdmin()
    expect(screen.queryByRole('heading', { name: 'Build' })).toBeNull()
    expect(screen.queryByRole('region', { name: 'Build version' })).toBeNull()
    expect(screen.getByRole('link', { name: /^About/i })).toHaveAttribute('href', '/admin/about')
  })

  it('shipped sections render as clickable links pointing at /admin/<segment>', () => {
    renderAdmin()
    for (const s of ADMIN_SECTIONS.filter((x) => x.status === 'shipped')) {
      const link = screen.getByRole('link', { name: new RegExp(`^${s.label}`, 'i') })
      expect(link).toHaveAttribute('href', s.path)
    }
    // Sanity: the Wave 3 shipped top-level surfaces (Runtime Config,
    // Analytics, Audit Log) are present as links. Anchored regexes
    // (^Label) prevent matching a sibling card whose description
    // happens to contain the same word.
    // (Model Pricing moved under Agents in the IA reshape — it is no
    // longer a top-level card; the Agents sub-nav covers it.)
    expect(screen.getByRole('link', { name: /^Runtime Config/i })).toHaveAttribute('href', '/admin/config')
    expect(screen.getByRole('link', { name: /^Analytics/i })).toHaveAttribute('href', '/admin/analytics')
    // Audit Log flipped from unbuilt → shipped in Wave 3 Track G.
    expect(screen.getByRole('link', { name: /^Audit Log/i })).toHaveAttribute('href', '/admin/audit')
  })

  it('unbuilt sections (if any remain) render with a "Not available yet" badge and DO NOT emit a link role', () => {
    renderAdmin()
    const unbuilt = ADMIN_SECTIONS.filter((x) => x.status === 'unbuilt')
    // Wave 3 Track G shipped — the catalog may now have zero unbuilt
    // entries. Either case is valid; only assert when there ARE
    // unbuilt entries that the contract holds.
    if (unbuilt.length === 0) {
      expect(screen.queryByText(/not available yet/i)).toBeNull()
      return
    }
    const badges = screen.getAllByText(/not available yet/i)
    expect(badges.length).toBe(unbuilt.length)
    for (const s of unbuilt) {
      expect(screen.queryByRole('link', { name: new RegExp(`^${s.label}$`, 'i') })).toBeNull()
    }
  })
})
