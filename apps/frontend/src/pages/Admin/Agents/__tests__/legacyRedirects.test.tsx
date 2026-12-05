/**
 * Legacy admin redirects — pre-rename → renamed parent. The
 * model-management tier was renamed `/admin/agents/*` → `/admin/models/*`;
 * every old URL still resolves via a client-side `<Navigate replace>`.
 *
 * Two generations of legacy live here:
 *   - The pre-Agents-reshape URLs (`/admin/prompts`, `/admin/pricing`)
 *     from the earlier Admin navigation reshapes. They now
 *     1:1 redirect to the new `/admin/models/*` paths.
 *   - The Agents-era URLs (`/admin/agents`, `/admin/agents/prompts`,
 *     etc.) introduced in the Agents sub-nav reshape. They redirect to
 *     the corresponding `/admin/models/*` path.
 *
 * The id-preserving redirects (`/admin/prompts/:id` and
 * `/admin/agents/prompts/:id`) are the load-bearing ones because they
 * thread `useParams()` into the destination URL. A regression in either
 * thread would silently drop the prompt id and land the user at a list
 * page instead of a detail page.
 *
 * The route table here is a small mirror of the corresponding `App.tsx`
 * entries — mounting the full App is too heavy (IdentityProvider hits
 * /api/me on mount). When App.tsx's destination format changes, this
 * test must change too — that's the point.
 */
import { render, screen } from '@testing-library/react'
import {
  MemoryRouter,
  Navigate,
  Route,
  Routes,
  useLocation,
  useParams,
} from 'react-router-dom'
import { describe, it, expect } from 'vitest'

function LegacyPromptDetailRedirect() {
  const { id } = useParams<{ id: string }>()
  return <Navigate to={`/admin/models/prompts/${id ?? ''}`} replace />
}

function LegacyModelPromptDetailRedirect() {
  const { id } = useParams<{ id: string }>()
  return <Navigate to={`/admin/models/prompts/${id ?? ''}`} replace />
}

function LocationProbe() {
  const location = useLocation()
  return <div data-testid="pathname">{location.pathname}</div>
}

function renderAt(initialPath: string) {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <Routes>
        <Route
          path="/admin/prompts"
          element={<Navigate to="/admin/models/prompts" replace />}
        />
        <Route path="/admin/prompts/:id" element={<LegacyPromptDetailRedirect />} />
        <Route
          path="/admin/pricing"
          element={<Navigate to="/admin/models/catalog" replace />}
        />
        <Route
          path="/admin/models/pricing"
          element={<Navigate to="/admin/models/catalog" replace />}
        />
        <Route
          path="/admin/agents"
          element={<Navigate to="/admin/models" replace />}
        />
        <Route
          path="/admin/agents/prompts"
          element={<Navigate to="/admin/models/prompts" replace />}
        />
        <Route
          path="/admin/agents/prompts/:id"
          element={<LegacyModelPromptDetailRedirect />}
        />
        <Route
          path="/admin/agents/models"
          element={<Navigate to="/admin/models/assignment" replace />}
        />
        <Route
          path="/admin/agents/pricing"
          element={<Navigate to="/admin/models/catalog" replace />}
        />
        <Route
          path="/admin/agents/budgets"
          element={<Navigate to="/admin/models/budgets" replace />}
        />
        <Route
          path="/admin/agents/rag"
          element={<Navigate to="/admin/models/rag" replace />}
        />
        <Route path="*" element={<LocationProbe />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('Legacy admin → /admin/models redirects', () => {
  it('/admin/prompts redirects to /admin/models/prompts', () => {
    renderAt('/admin/prompts')
    expect(screen.getByTestId('pathname').textContent).toBe('/admin/models/prompts')
  })

  it('/admin/prompts/:id redirects to /admin/models/prompts/:id, preserving the id', () => {
    renderAt('/admin/prompts/p-abc-123')
    expect(screen.getByTestId('pathname').textContent).toBe(
      '/admin/models/prompts/p-abc-123',
    )
  })

  it('/admin/pricing redirects to /admin/models/catalog', () => {
    renderAt('/admin/pricing')
    expect(screen.getByTestId('pathname').textContent).toBe('/admin/models/catalog')
  })

  it('/admin/models/pricing redirects to /admin/models/catalog', () => {
    // The tab was renamed from Pricing to Model catalog. This is the newest of
    // the redirects here and the only one whose destination is a rename rather
    // than a relocation — the others moved a page, this one just renamed it.
    renderAt('/admin/models/pricing')
    expect(screen.getByTestId('pathname').textContent).toBe('/admin/models/catalog')
  })

  it('/admin/agents redirects to /admin/models', () => {
    renderAt('/admin/agents')
    expect(screen.getByTestId('pathname').textContent).toBe('/admin/models')
  })

  it('/admin/agents/prompts redirects to /admin/models/prompts', () => {
    renderAt('/admin/agents/prompts')
    expect(screen.getByTestId('pathname').textContent).toBe('/admin/models/prompts')
  })

  it('/admin/agents/prompts/:id preserves the id under the new path', () => {
    renderAt('/admin/agents/prompts/p-xyz')
    expect(screen.getByTestId('pathname').textContent).toBe('/admin/models/prompts/p-xyz')
  })

  it('/admin/agents/models redirects to the renamed Assignment page', () => {
    renderAt('/admin/agents/models')
    expect(screen.getByTestId('pathname').textContent).toBe('/admin/models/assignment')
  })

  it('/admin/agents/pricing redirects to /admin/models/catalog', () => {
    renderAt('/admin/agents/pricing')
    expect(screen.getByTestId('pathname').textContent).toBe('/admin/models/catalog')
  })

  it('/admin/agents/budgets redirects to /admin/models/budgets', () => {
    renderAt('/admin/agents/budgets')
    expect(screen.getByTestId('pathname').textContent).toBe('/admin/models/budgets')
  })

  it('/admin/agents/rag redirects to /admin/models/rag', () => {
    renderAt('/admin/agents/rag')
    expect(screen.getByTestId('pathname').textContent).toBe('/admin/models/rag')
  })
})
