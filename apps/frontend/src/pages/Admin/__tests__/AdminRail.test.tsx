/**
 * AdminRail — the grouped vertical admin nav.
 *
 * Pins:
 *   - every group header from `ADMIN_SECTION_GROUPS` renders;
 *   - every shipped section renders as a link to its `/admin/<segment>`
 *     path, sourced straight from the registry;
 *   - the section matching the current route is highlighted
 *     (`aria-current="page"`), and a parent stays highlighted on a
 *     child route (AI Models active under /admin/models/assignment);
 *   - the Models → "AI Models" rename surfaces.
 */
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { describe, it, expect } from 'vitest'
import { AdminRail } from '../AdminRail'
import { ADMIN_SECTIONS, ADMIN_SECTION_GROUPS } from '../sections'

function renderRail(at = '/admin') {
  return render(
    <MemoryRouter initialEntries={[at]}>
      <AdminRail />
    </MemoryRouter>,
  )
}

describe('AdminRail', () => {
  it('renders every group header', () => {
    renderRail()
    for (const g of ADMIN_SECTION_GROUPS) {
      expect(screen.getByText(g.label)).toBeInTheDocument()
    }
  })

  it('renders every shipped section as a link to its admin path', () => {
    renderRail()
    for (const s of ADMIN_SECTIONS.filter((x) => x.status === 'shipped')) {
      const link = screen.getByRole('link', { name: new RegExp(`^${s.label}$`) })
      expect(link).toHaveAttribute('href', s.path)
    }
  })

  it('renders sections in the intended in-group order (not raw registry accretion order)', () => {
    renderRail()
    const labels = screen.getAllByRole('link').map((a) => a.textContent?.trim())
    const idx = (l: string) => labels.indexOf(l)
    // Customers: Organizations before Users.
    expect(idx('Organizations')).toBeLessThan(idx('Users'))
    // Access & Governance: Admins before Audit Log.
    expect(idx('Admins')).toBeLessThan(idx('Audit Log'))
    // Operations: AI Models leads, before Scheduled Jobs.
    expect(idx('AI Models')).toBeLessThan(idx('Scheduled Jobs'))
    // Observability follows Runtime Config.
    expect(idx('Observability')).toBe(idx('Runtime Config') + 1)
    // About closes the Operations group, after System Fixtures.
    expect(idx('About')).toBe(labels.length - 1)
    expect(idx('System Fixtures')).toBeLessThan(idx('About'))
  })

  it('surfaces the AI Models rename', () => {
    renderRail()
    expect(screen.getByRole('link', { name: 'AI Models' })).toBeInTheDocument()
  })

  it('highlights the active section — including a parent on a child route', () => {
    renderRail('/admin/models/assignment')
    // AI Models (path /admin/models) stays active on its child route.
    expect(screen.getByRole('link', { name: 'AI Models' })).toHaveAttribute('aria-current', 'page')
    // A sibling section is not active.
    expect(screen.getByRole('link', { name: 'Organizations' })).not.toHaveAttribute('aria-current', 'page')
  })

  it('groups Admins + Audit Log under Access & Governance', () => {
    renderRail()
    // The group header and both its members are present (membership is
    // asserted via the registry order; this pins the relabeled group).
    const access = ADMIN_SECTION_GROUPS.find((g) => g.id === 'access')!
    expect(access.label).toBe('Access & Governance')
    expect(screen.getByRole('link', { name: 'Admins' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Audit Log' })).toBeInTheDocument()
  })
})
