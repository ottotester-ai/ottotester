/**
 * Date range picker for the Analytics FilterBar.
 *
 * Two modes that are mutually exclusive:
 *
 *   - **Preset chips** (7d / 30d / 90d) — sets `filter.sinceDays`
 *     and clears `from / to`. The chip the operator clicks becomes
 *     visually pinned ("Last N days" hot pill).
 *   - **Custom range** — `from` / `to` ISO date inputs. Picking
 *     either side clears `sinceDays` so the URL is unambiguous
 *     about which mode is active. `to` defaults to "today" when
 *     left blank so an operator who only sets `from` gets the
 *     intuitive "from then until now" behavior.
 *
 * The picker doesn't show what runs match — that's the chart's job.
 * It's a pure filter-state-shape component. Filter state lives in
 * `useSearchParams` upstream; this component is controlled.
 */
import { Button, Input } from '@/components/ui'
import type { BiFilter } from '@/lib/api'

interface Props {
  filter: BiFilter
  onChange: (next: BiFilter) => void
}

const PRESETS: ReadonlyArray<{ days: number; label: string }> = [
  { days: 7, label: '7d' },
  { days: 30, label: '30d' },
  { days: 90, label: '90d' },
]

export function DateRangePicker({ filter, onChange }: Props) {
  const isCustom = !!(filter.from || filter.to)
  // When custom is inactive, the active preset is whichever `sinceDays`
  // matches a preset (or 30d default when sinceDays is unset).
  const activePreset = isCustom
    ? null
    : (filter.sinceDays ?? 30)

  function pickPreset(days: number) {
    onChange({
      ...filter,
      sinceDays: days,
      from: undefined,
      to: undefined,
    })
  }
  function setFrom(value: string) {
    // ISO date input emits YYYY-MM-DD. Empty = clear.
    onChange({
      ...filter,
      from: value || undefined,
      // Picking a custom side clears the preset so server-side
      // honors the custom range exclusively.
      sinceDays: undefined,
    })
  }
  function setTo(value: string) {
    onChange({
      ...filter,
      to: value || undefined,
      sinceDays: undefined,
    })
  }

  return (
    <div className="flex flex-col gap-1">
      <label className="text-xs text-muted-foreground">Date range</label>
      <div className="flex items-center gap-1">
        {/* Preset chips */}
        {PRESETS.map(p => (
          <Button
            key={p.days}
            type="button"
            variant={activePreset === p.days ? 'default' : 'outline'}
            size="sm"
            className="h-8 px-2 text-xs"
            onClick={() => pickPreset(p.days)}
          >
            {p.label}
          </Button>
        ))}

        <span className="mx-2 text-xs text-muted-foreground">or</span>

        {/* Custom from/to */}
        <Input
          type="date"
          value={filter.from ?? ''}
          onChange={e => setFrom(e.target.value)}
          className="h-8 w-36 text-xs"
          aria-label="From date"
        />
        <span className="text-xs text-muted-foreground">→</span>
        <Input
          type="date"
          value={filter.to ?? ''}
          onChange={e => setTo(e.target.value)}
          className="h-8 w-36 text-xs"
          aria-label="To date"
        />
      </div>
    </div>
  )
}
