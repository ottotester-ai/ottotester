/**
 * Horizontal stacked bar visualization of failures by error type.
 * Allure-style — not a pie chart. Click a category to
 * filter the per-test list below.
 *
 * Hand-rolled flex-based bar (no chart library); the dataset is at
 * most ~6 categories.
 */
import { ToggleButton } from '@/components/ui'
import { cn } from '@/lib/utils'
import type { FailureSummaryResponse, FailureSummaryCategory } from '@/types'

interface FailureCategoryBarsProps {
  summary: FailureSummaryResponse
  selected: string | null
  onSelect: (errorType: string | null) => void
}

const CATEGORY_COLORS: Record<string, string> = {
  timeout: 'bg-amber-500',
  'selector-not-found': 'bg-purple-500',
  'assertion-failure': 'bg-destructive',
  'navigation-error': 'bg-blue-500',
  'network-error': 'bg-cyan-500',
  unknown: 'bg-muted-foreground/60',
  uncategorized: 'bg-muted-foreground/40',
}

function colorFor(errorType: string): string {
  return CATEGORY_COLORS[errorType] ?? 'bg-muted-foreground/60'
}

export function FailureCategoryBars({
  summary,
  selected,
  onSelect,
}: FailureCategoryBarsProps) {
  const total = summary.totalFailures
  if (total === 0) {
    return (
      <div className="rounded-lg border border-dashed bg-muted/20 p-6 text-center text-sm text-muted-foreground">
        No failures in this run.
      </div>
    )
  }
  return (
    <div className="space-y-2">
      {/* Stacked bar — full width, each segment proportional to count. */}
      <div className="flex h-3 rounded-full overflow-hidden bg-muted">
        {summary.byCategory.map((cat) => {
          const width = (cat.count / total) * 100
          const isSelected = selected === cat.errorType
          return (
            // The bar clips what's outside it, so focus draws inside.
            <ToggleButton
              key={cat.errorType}
              pressed={isSelected}
              onPressedChange={() => onSelect(isSelected ? null : cat.errorType)}
              insetFocus
              aria-label={`Filter by ${cat.errorType}: ${cat.count} failures`}
              title={`${cat.errorType}: ${cat.count}`}
              style={{ width: `${width}%` }}
              className={cn(
                'transition-opacity',
                colorFor(cat.errorType),
                selected && !isSelected && 'opacity-30',
              )}
            >
              {null}
            </ToggleButton>
          )
        })}
      </div>
      {/* Legend with click-to-filter. */}
      <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
        {summary.byCategory.map((cat) => (
          <CategoryLegendItem
            key={cat.errorType}
            cat={cat}
            isSelected={selected === cat.errorType}
            onPress={() => onSelect(selected === cat.errorType ? null : cat.errorType)}
          />
        ))}
      </ul>
    </div>
  )
}

interface CategoryLegendItemProps {
  cat: FailureSummaryCategory
  isSelected: boolean
  onPress: () => void
}

function CategoryLegendItem({ cat, isSelected, onPress }: CategoryLegendItemProps) {
  return (
    <li>
      <ToggleButton
        pressed={isSelected}
        onPressedChange={onPress}
        className={cn(
          'flex items-center gap-1.5 px-1.5 py-0.5 rounded transition-colors',
          'hover:bg-muted',
          isSelected && 'bg-muted font-medium',
        )}
      >
        <span
          aria-hidden
          className={cn('h-2 w-2 rounded-sm shrink-0', colorFor(cat.errorType))}
        />
        <span className="font-mono">{cat.errorType}</span>
        <span className="text-muted-foreground tabular-nums">{cat.count}</span>
      </ToggleButton>
    </li>
  )
}
