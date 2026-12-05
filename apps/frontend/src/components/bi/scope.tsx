/**
 * Analytics scope context — threads the `scope.orgId` prop from the
 * top-level Analytics component down to FilterBar / KpiStrip / each
 * themed section without prop-drilling. Also serves as the cache-key
 * discriminator for every BI react-query in this folder, in place of
 * `useAppContext().workspaceId` (which is unavailable outside a
 * workspace mount and would crash the admin-tier Analytics page).
 *
 * Lives in `components/bi/` (NOT under `pages/Admin/Analytics/`)
 * because every BI primitive in this folder consumes it, and a
 * future per-customer Analytics mount outside the admin tree will
 * also wrap with this provider. Keeping the context with the BI
 * components avoids a reverse import from `components/bi/*` into
 * `pages/Admin/*`.
 *
 * Two scopes today:
 *   - `orgId: null`           — admin-tier / cross-org. The current
 *                               mount at `/admin/analytics`. FilterBar
 *                               hides workspace-dependent pickers
 *                               (Application/Variant), and future
 *                               cross-org pivot UI (an Org dropdown,
 *                               "all orgs" tabs) renders here.
 *   - `orgId: '<id>'`         — single-org / customer view. Reserved
 *                               for the eventual per-customer view
 *                               under `/orgs/:orgId/analytics` (not
 *                               built yet). FilterBar shows the
 *                               workspace-dependent pickers; cross-org
 *                               UI is hidden.
 *
 * The context is intentionally narrow — exactly the shape needed to
 * decide rendering. New scope axes (e.g. workspace-id within an org)
 * extend this interface, NOT a parallel context. Each consumer of
 * `useAnalyticsScope()` MUST default-handle the "no provider"
 * branch — outside the Analytics page tree this hook returns
 * `null` so a misuse is surfaceable, not a silent dereference.
 */
import { createContext, useContext, type ReactNode } from 'react'

export interface AnalyticsScope {
  /** Org-id scope. `null` means cross-org (the admin/global case).
   * A non-null string narrows every chart fetch + filter to that
   * org's data. */
  orgId: string | null
}

const AnalyticsScopeContext = createContext<AnalyticsScope | null>(null)

interface ProviderProps {
  scope: AnalyticsScope
  children: ReactNode
}

export function AnalyticsScopeProvider({ scope, children }: ProviderProps) {
  return (
    <AnalyticsScopeContext.Provider value={scope}>
      {children}
    </AnalyticsScopeContext.Provider>
  )
}

/** Read the active scope. Returns `null` when called outside an
 * `<AnalyticsScopeProvider>` — callers should treat that as
 * "cross-org default" or surface it as a bug. */
export function useAnalyticsScope(): AnalyticsScope | null {
  return useContext(AnalyticsScopeContext)
}

/** React-query cache-key discriminator derived from the active
 * scope. Returns `'admin'` for the cross-org case (no provider OR
 * `orgId: null`) and `org:<id>` when scoped to a single org. Used
 * by every BI primitive in this folder so a future cross-org →
 * single-org scope switch invalidates the relevant queries without
 * us hand-curating per-component cache keys. */
export function useAnalyticsScopeKey(): string {
  const scope = useContext(AnalyticsScopeContext)
  if (!scope || scope.orgId === null) return 'admin'
  return `org:${scope.orgId}`
}
