/**
 * A sortable column header for the analytics tables: a button in the
 * `th`, with `aria-sort` on the `th` so a screen reader hears the sort
 * alongside the column's name. The ▲/▼ after the label are for the eye.
 * Each table keeps its own sort keys and order; this only draws one.
 */
import { Button } from '@/components/ui'

export function SortableHeader({
  label,
  active,
  direction,
  onPress,
  className,
}: {
  label: string
  active: boolean
  direction: 'asc' | 'desc'
  onPress: () => void
  className?: string
}) {
  const ariaSort = active ? (direction === 'asc' ? 'ascending' : 'descending') : 'none'
  return (
    <th aria-sort={ariaSort} className={`py-2 px-2 font-medium ${className ?? ''}`}>
      <Button
        variant="bare"
        type="button"
        onPress={onPress}
        className={`hover:text-foreground transition-colors ${active ? 'text-foreground' : ''}`}
      >
        {label}{active ? (direction === 'asc' ? ' ▲' : ' ▼') : ''}
      </Button>
    </th>
  )
}
