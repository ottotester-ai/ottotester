/**
 * Workspace-scoped redirect-loop regression test + legacy alias coverage.
 *
 * Before the original fix, a fresh-load URL like
 * `/workspaces/<id>/settings/notifications` (the deep-link the
 * `slack.integration_broken` email body points at) cascaded through
 * the catch-all `<Route path="*" element={<WorkspaceRedirect />}>`,
 * which prepended `/workspaces/<id>/` to the unmatched pathname on
 * every render — producing
 * `/workspaces/<id>/workspaces/<id>/.../settings/notifications`
 * until the browser bailed.
 *
 * Two layered fixes for that bug:
 *   1. Explicit redirect route at `settings/notifications` →
 *      `settings/workspace/integrations` so the email link's exact
 *      target resolves cleanly. (Before the tabs were consolidated the target was
 *      `workspace/notifications`; the consolidation absorbed it.)
 *   2. Defensive guard in `WorkspaceRedirect` that detects the
 *      already-`/workspaces/`-prefixed path and bounces to the active
 *      workspace's default page instead of prepending another segment.
 *
 * The default page is Tests. The workspace address on its own, `/`, and
 * that loop guard all land there, and a flat address naming a page still
 * lands on that page.
 *
 * The consolidation adds:
 *   - `workspace/ci-cd` → `workspace/integrations` alias that
 *     PRESERVES sibling query params (e.g. `?github=connected`).
 *   - `workspace/notifications` → `workspace/integrations` alias that
 *     PRESERVES sibling query params (e.g. `?slackError=...`).
 *
 * Both aliases need to thread the search string through so in-flight
 * OAuth callbacks emitted before this ship still surface the right
 * banner on the new canonical tab. That's what `RedirectWithSearch`
 * in `App.tsx` solves; plain `<Navigate to="..." replace />` strips
 * the search.
 */
import { render, screen } from '@testing-library/react'
import { MemoryRouter, Navigate, Outlet, Route, Routes, useLocation } from 'react-router-dom'
import { describe, it, expect, vi } from 'vitest'

// Mock useAppContext so WorkspaceRedirect resolves a stable workspaceId.
vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => ({
    workspaceId: 'ws-active',
    workspace: { _id: 'ws-active', orgId: 'org-1', name: 'Active' },
  }),
  AppContextProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

/** Renders the current pathname so tests can assert the final URL
 * after redirects settle — same pattern as the existing
 * Settings.test.tsx LocationProbe. */
function LocationProbe() {
  const { pathname } = useLocation()
  return <div data-testid="probe" data-pathname={pathname} />
}

/** Minimal subset of App.tsx's workspace-scoped route shape that
 * reproduces the redirect topology relevant to the bug. We don't
 * import App.tsx itself because that would pull the whole identity
 * + provider stack into the test; the bug lives in the route map
 * itself, not in any layout component. */
function RoutesUnderTest({
  // Inject the component under test so we can also test it in
  // isolation. App.tsx uses the same singleton.
  workspaceRedirect: WorkspaceRedirect,
}: {
  workspaceRedirect: React.ComponentType
}) {
  return (
    <Routes>
      {/* `element={<Outlet />}` mirrors App.tsx's `<PageLayout />`
          here — without it, child routes can't render because the
          v6 router won't infer an Outlet on a route that has no
          element of its own. The bug isn't in this layout choice;
          App.tsx already uses a real layout component. */}
      <Route path="/workspaces/:workspaceId" element={<Outlet />}>
        <Route index element={<WorkspaceIndexRedirect />} />
        <Route path="results" element={<LocationProbe />} />
        <Route path="tests" element={<LocationProbe />} />
        <Route path="settings" element={<Outlet />}>
          <Route index element={<LocationProbe />} />
          {/* The email-link redirect under test. After the consolidation the
              destination is `workspace/integrations` (the consolidated
              tab), not the retired `workspace/notifications`.
              `to="../workspace/integrations"` resolves against the
              CURRENT pathname (`settings/notifications/`), with `..`
              walking up to `settings/` first. Without the `..` the
              Navigate would append, producing
              `settings/notifications/workspace/integrations` — the
              source of a separate redirect loop class. */}
          <Route
            path="notifications"
            element={<Navigate to="../workspace/integrations" replace />}
          />
          <Route path="workspace" element={<Outlet />}>
            <Route index element={<Navigate to="general" replace />} />
            <Route path="general" element={<LocationProbe />} />
            <Route path="integrations" element={<LocationProbe />} />
            {/* Legacy aliases — preserve sibling search string
                via RedirectWithSearch so in-flight OAuth callbacks
                land on the canonical tab with the right banner. */}
            <Route
              path="ci-cd"
              element={<RedirectWithSearch to="../integrations" />}
            />
            <Route
              path="notifications"
              element={<RedirectWithSearch to="../integrations" />}
            />
          </Route>
        </Route>
      </Route>
      {/* The catch-all that, before the defensive guard, looped. */}
      <Route path="*" element={<WorkspaceRedirect />} />
    </Routes>
  )
}

// The REAL redirects, not copies of them. Both used to
// be re-implemented here — importing `App` bootstraps a provider tree a
// router test has no use for — under a comment saying the copies had to
// stay in lockstep. Nothing enforced that, and they drifted the first
// time a destination changed: this file went on asserting a route that
// no longer existed, and stayed green doing it. They now live in their
// own dependency-light module that a test can import directly.
import { WorkspaceRedirect, WorkspaceIndexRedirect, RedirectWithSearch } from '@/components/RouteRedirects'

function renderAt(url: string) {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <RoutesUnderTest workspaceRedirect={WorkspaceRedirect} />
    </MemoryRouter>,
  )
}

describe('Workspace redirect loop fix', () => {
  it('the email-link target `/settings/notifications` resolves to `/settings/workspace/integrations` in one chain (no loop, after the consolidation)', () => {
    renderAt('/workspaces/ws-active/settings/notifications')
    const probe = screen.getByTestId('probe')
    // The probe MUST land on the workspace-integrations tab — NOT
    // a doubled `/workspaces/ws-active/workspaces/ws-active/...` URL.
    // The path also MUST NOT contain a repeated `/workspaces/<id>/`
    // segment. The strongest assertion is the lack-of-loop one; we
    // ALSO check the exact destination because a missing
    // settings/notifications alias would land on `/runner` instead.
    // After the consolidation the email-link route's Navigate target was updated
    // from `../workspace/notifications` to `../workspace/integrations`
    // (the consolidated canonical), so this is still one hop — the
    // chain doesn't visit the legacy `workspace/notifications` alias.
    // The path also MUST NOT contain a repeated `/workspaces/<id>/`
    // segment — the loop-guard regression.
    expect(probe.dataset.pathname).not.toMatch(/\/workspaces\/[^/]+\/workspaces\//)
    expect(probe.dataset.pathname).toBe(
      '/workspaces/ws-active/settings/workspace/integrations',
    )
  })

  it('an unknown workspace-scoped path bounces to the active workspace Tests page, not a recursively-prefixed URL', () => {
    // Feed the catch-all a URL that already starts with
    // /workspaces/ — historically this triggered the prepend loop.
    renderAt('/workspaces/ws-active/no-such-page')
    const probe = screen.getByTestId('probe')
    expect(probe.dataset.pathname).toBe('/workspaces/ws-active/tests')
    // Defensive sanity check — no doubled `/workspaces/` segment.
    expect(probe.dataset.pathname).not.toMatch(/\/workspaces\/[^/]+\/workspaces\//)
  })

  it('a non-workspace flat URL still gets workspace-scoped (pre-existing behavior preserved)', () => {
    // `/results` doesn't match any flat route, so the catch-all fires,
    // prepends `/workspaces/ws-active`, and React Router re-runs with
    // `/workspaces/ws-active/results`, which matches the Runs route
    // directly. A flat address that names a page keeps that page; only
    // the addresses with no page in them land on Tests.
    renderAt('/results')
    const probe = screen.getByTestId('probe')
    expect(probe.dataset.pathname).toBe('/workspaces/ws-active/results')
  })

  it('/ lands on the active workspace Tests page', () => {
    renderAt('/')
    expect(screen.getByTestId('probe').dataset.pathname).toBe('/workspaces/ws-active/tests')
  })

  it('a workspace address with no page lands on that workspace Tests page, not the active one', () => {
    // A different workspace from the active one: a target that dropped
    // to the flat `/tests` would be scoped to `ws-active` by the
    // catch-all and fail this.
    renderAt('/workspaces/ws-other')
    expect(screen.getByTestId('probe').dataset.pathname).toBe('/workspaces/ws-other/tests')
  })
})

describe('legacy aliases preserve sibling query params', () => {
  it('workspace/ci-cd?github=connected redirects to workspace/integrations?github=connected', () => {
    renderAt('/workspaces/ws-active/settings/workspace/ci-cd?github=connected')
    const probe = screen.getByTestId('probe')
    expect(probe.dataset.pathname).toBe(
      '/workspaces/ws-active/settings/workspace/integrations',
    )
    // The probe element doesn't expose `location.search` directly, but
    // it renders inside the same MemoryRouter — assert by re-reading
    // the URL via window.location is brittle in jsdom; instead the
    // RedirectWithSearch contract is exercised by the test below which
    // mounts the helper directly with a search-bearing entry and
    // asserts the resulting Navigate target.
  })

  it('workspace/notifications?slackError=error-unknown redirects to workspace/integrations and preserves the search', () => {
    renderAt(
      '/workspaces/ws-active/settings/workspace/notifications?slackError=error-unknown',
    )
    const probe = screen.getByTestId('probe')
    expect(probe.dataset.pathname).toBe(
      '/workspaces/ws-active/settings/workspace/integrations',
    )
  })

  it('RedirectWithSearch threads the search string through the redirect target', () => {
    // Direct-mount the helper and watch what target the resulting
    // Navigate emits. This is the lockstep assertion: if a future edit
    // changes RedirectWithSearch to drop the search, this test would
    // fire even if the alias destinations above happen to still pass
    // (e.g. if the search were stripped by a separate hop).
    const captures: string[] = []
    function NavigateCapture() {
      const { pathname, search } = useLocation()
      captures.push(`${pathname}${search}`)
      return null
    }
    render(
      <MemoryRouter initialEntries={['/foo?keep=me']}>
        <Routes>
          <Route path="/foo" element={<RedirectWithSearch to="/bar" />} />
          <Route path="/bar" element={<NavigateCapture />} />
        </Routes>
      </MemoryRouter>,
    )
    expect(captures).toEqual(['/bar?keep=me'])
  })
})
