/**
 * Workspace info widget.
 *
 * Compact orientation card pinned at the top of the Start page
 * (TestRunner). Shows the four facts the rest of the chrome doesn't
 * surface inline:
 *
 *   1. Workspace + org name — orientation when the user lands here
 *      from a deep link or fresh sign-in
 *   2. Member count (link → Workspace → Members)
 *   3. Apps / variants count (a "what's in this workspace" pulse)
 *   4. Last run — relative timestamp + outcome, workspace-wide
 *      (latest run regardless of currently-selected app/variant —
 *      a Start-page widget is for orientation, not in-context detail)
 *
 * Each fact is a small click-through:
 *   - Settings icon → /settings?tab=workspace.general (Workspace Settings)
 *   - Member count   → /settings?tab=workspace.members
 *   - Last run       → /reports
 *
 * The widget fails soft: any single sub-fetch failure renders that
 * sub-fact as a dash (`—`) instead of yanking the whole card. A user
 * landing on Start without an active session would be redirected by
 * the IdentityGate; we don't need to handle the no-identity case
 * here because TestRunner is workspace-scoped (AppContext is
 * guaranteed by the route).
 */
import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { Settings as SettingsIcon, Users, LayoutGrid, History } from 'lucide-react'
import { Card, CardContent } from '@/components/ui'
import { useAppContext } from '@/hooks/useAppContext'
import { useIdentity } from '@/hooks/useIdentity'
import { useUserTimezone } from '@/hooks/useUserTimezone'
import { formatDate } from '@/lib/utils'
import { runStatusWord } from '@/lib/runPhases'
import { workspaceMembersAPI, testRunsAPI } from '@/lib/api'
import type { TestRun } from '@/types'
import { runSummaryHasFailure } from '@ottotester/shared-types'

export function WorkspaceInfoWidget() {
  const { workspace, apps, allVariants } = useAppContext()
  const { state } = useIdentity()
  const tz = useUserTimezone()

  const [memberCount, setMemberCount] = useState<number | null>(null)
  const [latestRun, setLatestRun] = useState<TestRun | null | undefined>(undefined)

  // Load member count (fail-soft to null on error).
  useEffect(() => {
    if (!workspace?._id) return
    let cancelled = false
    void (async () => {
      try {
        const { memberships } = await workspaceMembersAPI.list(workspace._id)
        if (!cancelled) setMemberCount(memberships.length)
      } catch {
        if (!cancelled) setMemberCount(null)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [workspace?._id])

  // Load latest test run (page 1, limit 1). Fail-soft: undefined =
  // never finished loading, null = explicitly "nothing yet".
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const { runs } = await testRunsAPI.getAll(1, 1)
        if (!cancelled) setLatestRun(runs[0] ?? null)
      } catch {
        if (!cancelled) setLatestRun(null)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [workspace?._id])

  const orgName = useMemo(() => {
    if (state.status !== 'ready') return null
    return state.identity.orgs.find((o) => o._id === workspace?.orgId)?.name ?? null
  }, [state, workspace?.orgId])

  if (!workspace) return null

  const lastRunDescriptor = formatLastRun(latestRun, apps, allVariants, tz)

  return (
    <Card className="mb-4">
      <CardContent className="p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-baseline gap-2">
              <h2 className="text-base font-semibold truncate">{workspace.name}</h2>
              {orgName && (
                <span className="text-xs text-muted-foreground truncate">
                  in {orgName}
                </span>
              )}
            </div>
          </div>
          {/* Settings link — gear icon for workspace settings (not
              the user-profile UserCircle in the global header).
              Lands on Workspace · General. */}
          <Link
            to={`/workspaces/${workspace._id}/settings?tab=workspace.general`}
            className="shrink-0 p-1 text-muted-foreground hover:text-foreground"
            title="Workspace settings"
            aria-label="Workspace settings"
          >
            <SettingsIcon className="h-4 w-4" />
          </Link>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground">
          <Link
            to={`/workspaces/${workspace._id}/settings?tab=workspace.members`}
            className="flex items-center gap-1.5 hover:text-foreground"
          >
            <Users className="h-3.5 w-3.5" aria-hidden="true" />
            <span>
              {memberCount ?? '—'} member{memberCount === 1 ? '' : 's'}
            </span>
          </Link>
          <span className="flex items-center gap-1.5">
            <LayoutGrid className="h-3.5 w-3.5" aria-hidden="true" />
            <span>
              {apps.length} app{apps.length === 1 ? '' : 's'} ·{' '}
              {allVariants.length} variant{allVariants.length === 1 ? '' : 's'}
            </span>
          </span>
          <Link
            to={`/workspaces/${workspace._id}/reports`}
            className="flex items-center gap-1.5 hover:text-foreground"
          >
            <History className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Last run: {lastRunDescriptor}</span>
          </Link>
        </div>
      </CardContent>
    </Card>
  )
}

/** Render the latest-run summary as a short string. Returns "never"
 * for a brand-new workspace, "—" while loading or on fetch failure,
 * and a "<relative> · <outcome> (<app · variant>)" string otherwise.
 *
 * The outcome label tracks `status` directly:
 *   - completed (with summary): "✓ N passed / N failed" if mixed,
 *     "✓ passed" / "✗ failed" for the clean cases
 *   - running:    "running…"
 *   - canceled:  "canceled"
 *   - failed:     "failed"
 *   - pending:    "pending"
 */
function formatLastRun(
  run: TestRun | null | undefined,
  apps: ReadonlyArray<{ id: string; name: string }>,
  variants: ReadonlyArray<{ id: string; name: string; applicationId: string }>,
  tz: string,
): string {
  if (run === undefined) return '—'
  if (run === null) return 'never'

  const when = relativeTime(run.startedAt, tz)
  const outcome = formatOutcome(run)
  const app = apps.find((a) => a.id === run.applicationId)?.name ?? null
  const variant = variants.find((v) => v.id === run.variantId)?.name ?? null
  const where =
    app && variant ? ` (${app} · ${variant})` : app ? ` (${app})` : ''
  return `${when} · ${outcome}${where}`
}

function formatOutcome(run: TestRun): string {
  if (run.status === 'completed' && run.summary) {
    const { passed, failed } = run.summary
    // Never "passed" for a run whose sign-in or setup step failed: the
    // Results page calls that run failed, by the same rule.
    const anyFailed = runSummaryHasFailure(run.summary)
    if (!anyFailed && passed > 0) return '✓ passed'
    if (anyFailed && passed === 0) return '✗ failed'
    if (failed === 0 && anyFailed) return `${passed} passed, a sign-in or setup step failed`
    return `${passed} passed, ${failed} failed`
  }
  if (run.status === 'failed') return '✗ failed'
  if (run.status === 'running') return 'running…'
  return runStatusWord(run.status)
}

/** Compact relative timestamp ("just now", "5 min ago", "2 hr ago",
 * "3 d ago", or the date in `tz` for >30d). Single granularity, no
 * "X minutes ago" verbosity. */
function relativeTime(at: Date | string, tz: string): string {
  const t = typeof at === 'string' ? Date.parse(at) : at.getTime()
  if (!Number.isFinite(t)) return ''
  const diffMs = Date.now() - t
  if (diffMs < 60 * 1000) return 'just now'
  const minutes = Math.floor(diffMs / (60 * 1000))
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} hr ago`
  const days = Math.floor(hours / 24)
  if (days <= 30) return `${days} d ago`
  return formatDate(t, tz)
}
