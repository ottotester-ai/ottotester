/**
 * PageLayout — renders the admin shell skeleton.
 *
 * Pins the contract added in Wave 1: PageLayout (Header + Sidebar +
 * outlet) MUST render cleanly when mounted WITHOUT an
 * `AppContextProvider`. The admin route (`/admin`) mounts PageLayout
 * at the top level (sibling of /workspaces/:wid/*), so a crash here
 * would be silent in unit tests of Header/Sidebar alone but blow up
 * the entire admin tier in the browser.
 *
 * Mocks all the layout's sub-component dependencies so the test stays
 * focused on the shell's mounting contract — not on Header/Sidebar
 * internals (those have their own tests).
 */
import { render, screen } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import { describe, it, expect, vi } from 'vitest'

// Stub the heavy child components to keep this test focused on the
// shell-without-workspace-context contract. Each stub renders a probe
// so we can assert the slot fired. AdminModeBanner depends on
// IdentityProvider + the superadminMode store; its own test file
// covers it. Here we just verify the slot fires inside PageLayout.
vi.mock('../Header', () => ({
  Header: () => <div data-testid="header-probe">header</div>,
}))
vi.mock('../Sidebar', () => ({
  Sidebar: () => <div data-testid="sidebar-probe">sidebar</div>,
}))
vi.mock('../AdminModeBanner', () => ({
  AdminModeBanner: () => <div data-testid="banner-probe">banner</div>,
}))

const { PageLayout } = await import('../PageLayout')

describe('PageLayout — admin tier (no AppContextProvider)', () => {
  it('renders without crashing when no AppContext is in the tree', () => {
    // Mounted exactly the way App.tsx mounts the admin route — no
    // AppContextProvider wrapper. Header and Sidebar internally call
    // useAppContextOptional() which returns null in this tree; the
    // shell must render the Outlet (here: AdminProbe) regardless.
    function AdminProbe() {
      return <div data-testid="admin-content">admin page</div>
    }

    render(
      <MemoryRouter initialEntries={['/admin']}>
        <Routes>
          <Route path="/admin" element={<PageLayout />}>
            <Route index element={<AdminProbe />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    )

    // Header + Sidebar + Banner slots render (proves the shell mounted).
    expect(screen.getByTestId('header-probe')).toBeInTheDocument()
    expect(screen.getByTestId('sidebar-probe')).toBeInTheDocument()
    expect(screen.getByTestId('banner-probe')).toBeInTheDocument()
    // The outlet rendered the child route. Without this the admin
    // index page would be invisible to users on /admin even though
    // the shell would appear to render.
    expect(screen.getByTestId('admin-content')).toBeInTheDocument()
  })
})
