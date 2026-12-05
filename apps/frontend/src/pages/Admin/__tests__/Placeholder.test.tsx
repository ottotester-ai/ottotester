/**
 * AdminPlaceholder — catch-all for /admin/* sub-routes that haven't
 * been built yet. The /admin index page advertises every section
 * (including unbuilt ones); the placeholder + an `<Route path="*">`
 * catch-all under `/admin` keep the user inside the admin shell
 * when they direct-navigate to an unbuilt path.
 *
 * Shipped sections (Runtime Config, Analytics, Pricing) have real
 * routes registered ABOVE the catch-all in App.tsx, so this
 * placeholder doesn't render for them.
 */
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { describe, it, expect } from 'vitest'

import { AdminPlaceholder } from '../Placeholder'

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AdminPlaceholder />
    </MemoryRouter>,
  )
}

describe('AdminPlaceholder — catch-all for unrendered admin sub-routes', () => {
  // Wave 3 Track G shipped the audit-log reader, so `/admin/audit` no
  // longer falls through to the placeholder. Every entry in
  // ADMIN_SECTIONS is now `status: 'shipped'`, so the placeholder's
  // section-aware-copy branch has no real path that reaches it from
  // the current catalog — the only remaining job is the unknown-path
  // fallback below. When a future unbuilt section is added (e.g.
  // Track H), re-add a section-aware-copy test against that path.
  it('falls back to generic copy + names the unrecognized path when no section matches', () => {
    renderAt('/admin/something-totally-unknown')
    expect(screen.getByRole('heading', { level: 1, name: 'Admin section' })).toBeInTheDocument()
    expect(screen.getByText(/not a recognized admin route/i)).toBeInTheDocument()
    // The unrecognized pathname is surfaced inline so an operator can
    // see exactly what they typed.
    expect(screen.getByText('/admin/something-totally-unknown')).toBeInTheDocument()
  })

  it('always renders a back-link to /admin', () => {
    renderAt('/admin/something-unknown')
    const back = screen.getByRole('link', { name: /back to admin/i })
    expect(back).toHaveAttribute('href', '/admin')
  })
})
