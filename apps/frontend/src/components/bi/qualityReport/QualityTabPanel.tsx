/**
 * Two-view segmented toggle that renders only the active view (so the
 * hidden view's queries don't fire). Built for the Plan / Test quality
 * tabs' Charts | Table split; the Cost tab reuses it with
 * relabeled slots (By run | By test) — the two slots are the same
 * left/right pair, only the labels differ. One component, four tabs.
 */
import { useState, type ReactNode } from 'react'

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
      <div className="mb-3 inline-flex overflow-hidden rounded-lg border border-input">
        <ToggleButton label={chartsLabel} active={view === 'charts'} onClick={() => setView('charts')} />
        <ToggleButton
          label={tableLabel}
          active={view === 'table'}
          onClick={() => setView('table')}
          leftBorder
        />
      </div>
      {view === 'charts' ? renderCharts() : renderTable()}
    </div>
  )
}

function ToggleButton({
  label,
  active,
  onClick,
  leftBorder,
}: {
  label: string
  active: boolean
  onClick: () => void
  leftBorder?: boolean
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`px-3.5 py-1.5 text-xs ${leftBorder ? 'border-l border-input' : ''} ${
        active
          ? 'bg-primary font-semibold text-primary-foreground'
          : 'bg-card text-muted-foreground hover:text-foreground'
      }`}
    >
      {label}
    </button>
  )
}
