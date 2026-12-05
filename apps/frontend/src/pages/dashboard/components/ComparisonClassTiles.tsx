/**
 * The six diff-class count tiles at the top of the Compare screen.
 * Every tile is always visible so the user gets the
 * whole go/no-go picture at a glance; clicking a tile selects which
 * class the table below shows. Regressions is emphasized (it's the
 * headline a release sign-off cares about); Fixes reads as positive.
 */
import { cn } from '@/lib/utils'
import type { ComparisonClass } from '@/types'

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
    <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
      {TILES.map((tile) => {
        const count = counts[tile.key] ?? 0
        const isActive = active === tile.key
        return (
          <button
            key={tile.key}
            type="button"
            aria-pressed={isActive}
            data-testid={`comparison-tile-${tile.key}`}
            onClick={() => onSelect(tile.key)}
            className={cn(
              'rounded-lg border p-3 text-left transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              isActive
                ? 'border-primary ring-1 ring-primary bg-primary/5'
                : 'border-border hover:bg-muted/50',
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
          </button>
        )
      })}
    </div>
  )
}
