/**
 * Sentry-style triage filter buttons. Each bucket is one button with a
 * count badge; the active button is underlined.
 *
 * A one-at-a-time `ToggleButtonGroup`, not tabs, on purpose: this is a
 * filter that asks the server again, not a set of panels already loaded.
 * React Aria reads the row out as radio buttons, so it is one Tab stop and
 * the arrow keys move along it and pick.
 *
 * The component is presentational — the parent owns the active key
 * and the per-bucket meta passed in. The Skipped tab is hidden when
 * its count is 0 (per spec), unless it is the one picked.
 */
import { cn } from '@/lib/utils'
import { Chip, ToggleButton, ToggleButtonGroup } from '@/components/ui'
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
    <ToggleButtonGroup
      selectionMode="single"
      aria-label="Triage buckets"
      value={active}
      onChange={(v) => onChange(v as TriageBucketKey)}
      className="flex items-center gap-1 border-b"
    >
      {TABS.map((tab) => {
        const count = bucketMeta[tab.key]?.total ?? 0
        // A bucket shown only when it has rows stays while it's picked:
        // with the picked choice gone, the group would have no Tab stop.
        if (!tab.alwaysShow && count === 0 && tab.key !== active) return null
        const isActive = active === tab.key
        return (
          <ToggleButton
            key={tab.key}
            value={tab.key}
            data-testid={`triage-tab-${tab.key}`}
            className={cn(
              'relative px-3 py-2 text-sm font-medium transition-colors flex items-center gap-1.5',
              'text-muted-foreground hover:text-foreground data-[selected]:text-foreground',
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
          </ToggleButton>
        )
      })}
    </ToggleButtonGroup>
  )
}
