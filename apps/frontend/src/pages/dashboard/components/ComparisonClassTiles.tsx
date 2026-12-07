/**
 * The six diff-class count tiles at the top of the Compare screen.
 * Every tile is always visible so the user gets the
 * whole go/no-go picture at a glance; clicking a tile selects which
 * class the table below shows. Regressions is emphasized (it's the
 * headline a release sign-off cares about); Fixes reads as positive.
 */
import { cn } from '@/lib/utils'
import type { ComparisonClass } from '@/types'
import { ToggleButton, ToggleButtonGroup } from '@/components/ui'

interface ComparisonClassTilesProps {
  counts: Record<ComparisonClass, number>
  active: ComparisonClass
  onSelect: (cls: ComparisonClass) => void
}

type Tone = 'danger' | 'good' | 'neutral'

const TILES: { key: ComparisonClass; label: string; tone: Tone }[] = [
  { key: 'regressions', label: 'Regressions', tone: 'danger' },
  { key: 'fixes', label: 'Fixes', tone: 'good' },
  { key: 'stablePass', label: 'Stable pass', tone: 'neutral' },
  { key: 'stableFail', label: 'Stable fail', tone: 'neutral' },
  { key: 'added', label: 'Added', tone: 'neutral' },
  { key: 'removed', label: 'Removed', tone: 'neutral' },
]

export function ComparisonClassTiles({
  counts,
  active,
  onSelect,
}: ComparisonClassTilesProps) {
  return (
    <ToggleButtonGroup
      selectionMode="single"
      aria-label="Change classes"
      value={active}
      onChange={(v) => onSelect(v as typeof active)}
      className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2"
    >
      {TILES.map((tile) => {
        const count = counts[tile.key] ?? 0
        return (
          <ToggleButton
            key={tile.key}
            value={tile.key}
            data-testid={`comparison-tile-${tile.key}`}
            className={cn(
              'block rounded-lg border p-3 text-left transition-colors',
              'border-border hover:bg-muted/50',
              'data-[selected]:border-primary data-[selected]:ring-1 data-[selected]:ring-primary data-[selected]:bg-primary/5 data-[selected]:hover:bg-primary/5',
              // Focus is an outline, so a picked tile shows both its ring
              // and the focus around it.
              'data-[focus-visible]:outline-solid data-[focus-visible]:outline-2 data-[focus-visible]:outline-offset-2 data-[focus-visible]:outline-ring',
            )}
          >
            <div
              className={cn(
                'text-2xl font-bold leading-tight',
                count > 0 && tile.tone === 'danger' && 'text-destructive',
                count > 0 && tile.tone === 'good' && 'text-success',
              )}
            >
              {count}
            </div>
            <div className="mt-0.5 text-xs font-medium text-muted-foreground">
              {tile.label}
            </div>
          </ToggleButton>
        )
      })}
    </ToggleButtonGroup>
  )
}
