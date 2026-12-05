/**
 * /admin/* catch-all placeholder — renders for any admin sub-route
 * advertised in `ADMIN_SECTIONS` that doesn't have a more-specific
 * route registered in `App.tsx`.
 *
 * Without this catch-all, clicking a not-yet-built section's link on
 * `AdminPage` would miss the `/admin` route group and fall through to
 * the workspace fallback redirect — a confusing UX. The placeholder
 * keeps the user inside the admin shell and shows the section's
 * description.
 *
 * Shipped sections have specific route entries ABOVE this catch-all in
 * `App.tsx`, so React Router resolves them first and the placeholder is
 * never reached. If a shipped section ever loses its route entry, the
 * operator still sees its description here.
 *
 * When a section ships its real screen, register its route ABOVE
 * this catch-all in `App.tsx` and flip the section's `status` to
 * `'shipped'` in `sections.ts`. No change to this file needed.
 */
import { Link, useLocation } from 'react-router-dom'
import { findAdminSectionByPath } from './sections.js'

export function AdminPlaceholder() {
  const location = useLocation()
  const section = findAdminSectionByPath(location.pathname)
  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-semibold">
          {section?.label ?? 'Admin section'}
        </h1>
        <p className="text-sm text-muted-foreground mt-1">
          This admin section is not yet built.
        </p>
      </div>

      {section ? (
        <div className="border rounded-md p-4 space-y-2">
          <p className="text-sm">{section.description}</p>
        </div>
      ) : (
        <div className="border rounded-md p-4 space-y-2">
          <p className="text-sm">
            <code className="text-xs">{location.pathname}</code> is not a
            recognized admin route.
          </p>
        </div>
      )}

      <p>
        <Link to="/admin" className="text-sm font-medium hover:underline">
          ← Back to Admin
        </Link>
      </p>
    </div>
  )
}
