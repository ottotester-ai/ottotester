/**
 * Two-view segmented toggle that renders only the active view (so the
 * hidden view's queries don't fire). Built for the Plan / Test quality
 * tabs' Charts | Table split; the Cost tab reuses it with
 * relabeled slots (By run | By test) — the two slots are the same
 * left/right pair, only the labels differ. One component, four tabs.
 */
import { useState, type ReactNode } from 'react'
import { ToggleButton, ToggleButtonGroup } from '@/components/ui'

type View = 'charts' | 'table'

export function QualityTabPanel({
  renderCharts,
  renderTable,
  chartsLabel = 'Charts',
  tableLabel = 'Table',
}: {
  renderCharts: () => ReactNode
  renderTable: () => ReactNode
  /** Label for the left (default) slot. Defaults to "Charts". */
  chartsLabel?: string
  /** Label for the right slot. Defaults to "Table". */
  tableLabel?: string
}) {
  const [view, setView] = useState<View>('charts')
  return (
    <div>
      <ToggleButtonGroup
        selectionMode="single"
        aria-label="View"
        value={view}
        onChange={(v) => setView(v as View)}
        insetFocus
        className="mb-3 inline-flex overflow-hidden rounded-lg border border-input"
      >
        <ToggleButton value="charts" className={VIEW_CHOICE}>{chartsLabel}</ToggleButton>
        <ToggleButton value="table" className={`border-l border-input ${VIEW_CHOICE}`}>{tableLabel}</ToggleButton>
      </ToggleButtonGroup>
      {view === 'charts' ? renderCharts() : renderTable()}
    </div>
  )
}

/** One of the two views; the picked one is filled. */
const VIEW_CHOICE =
  'px-3.5 py-1.5 text-xs bg-card text-muted-foreground hover:text-foreground data-[selected]:bg-primary data-[selected]:font-semibold data-[selected]:text-primary-foreground data-[selected]:hover:text-primary-foreground'
