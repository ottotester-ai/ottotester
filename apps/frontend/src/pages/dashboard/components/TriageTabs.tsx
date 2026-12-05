/**
 * Sentry-style triage filter buttons. Each bucket is one button with a
 * count badge; the active button is underlined.
 *
 * Implemented as a button group (not WAI-ARIA tabs) on purpose. The
 * full tabs pattern requires roving `tabIndex`, arrow-key navigation,
 * and tabpanel relationships via `aria-controls` — none of which fit
 * what this control actually is (a filter selector that re-queries the
 * server, not a tabbed view of pre-loaded panels). Buttons with
 * `aria-pressed` are the standard pattern for a "currently selected
 * filter" toggle group and convey the same state to assistive tech
 * without the unmet keyboard contract.
 *
 * The component is presentational — the parent owns the active key
 * and the per-bucket meta passed in. The Skipped tab is hidden when
 * its count is 0 (per spec).
 */
import { cn } from '@/lib/utils'
import { Chip } from '@/components/ui'
import type { TriageBucketKey, TriageBucketMeta } from '@/types'

interface TriageTabsProps {
  active: TriageBucketKey
  bucketMeta: Record<TriageBucketKey, TriageBucketMeta>
  onChange: (next: TriageBucketKey) => void
}

interface TabSpec {
  key: TriageBucketKey
  label: string
  /** When `false`, the tab is hidden when count = 0. */
  alwaysShow: boolean
}

const TABS: TabSpec[] = [
  { key: 'newFailures', label: 'New', alwaysShow: true },
  { key: 'persistentFailures', label: 'Persistent', alwaysShow: true },
  { key: 'flaky', label: 'Flaky', alwaysShow: true },
  { key: 'skipped', label: 'Skipped', alwaysShow: false },
  { key: 'resolved', label: 'Resolved', alwaysShow: true },
  { key: 'all', label: 'All', alwaysShow: true },
]

export function TriageTabs({ active, bucketMeta, onChange }: TriageTabsProps) {
  return (
    <div
      role="group"
      aria-label="Triage buckets"
      className="flex items-center gap-1 border-b"
    >
      {TABS.map((tab) => {
        const count = bucketMeta[tab.key]?.total ?? 0
        if (!tab.alwaysShow && count === 0) return null
        const isActive = active === tab.key
        return (
          <button
            key={tab.key}
            type="button"
            aria-pressed={isActive}
            data-testid={`triage-tab-${tab.key}`}
            onClick={() => onChange(tab.key)}
            className={cn(
              'relative px-3 py-2 text-sm font-medium transition-colors flex items-center gap-1.5',
              isActive
                ? 'text-foreground'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            <span>{tab.label}</span>
            {/* A count, so a passive chip: one look whether or not the
                tab is open, since the underline already says which is. */}
            <Chip asChild className="text-[10px] px-1.5 py-0 hover:bg-transparent">
              <span>{count}</span>
            </Chip>
            {isActive && (
              <span
                aria-hidden
                className="absolute bottom-[-1px] left-0 right-0 h-[2px] bg-primary"
              />
            )}
          </button>
        )
      })}
    </div>
  )
}
