/**
 * DragHandle — the grip a sortable row is dragged by (dnd-kit's
 * `useSortable`). Pass the hook's `attributes` and `listeners`.
 *
 * The one place a plain browser button is kept on purpose: dnd-kit puts
 * its own pointer and key handlers on the handle, and React Aria's
 * `Button` doesn't pass those through. dnd-kit's attributes give it its
 * role and its "sortable" description, and its keyboard sensor moves the
 * row with Space and the arrow keys.
 */
import type { HTMLAttributes } from 'react'
import { GripVertical } from 'lucide-react'

export interface DragHandleProps {
  /** `useSortable`'s `attributes`. */
  attributes: HTMLAttributes<HTMLElement>
  /** `useSortable`'s `listeners`. */
  listeners?: Record<string, unknown>
  /** What dragging does, for a screen reader. */
  'aria-label'?: string
}

export function DragHandle({ attributes, listeners, 'aria-label': label = 'Drag to reorder' }: DragHandleProps) {
  return (
    <button
      type="button"
      {...attributes}
      {...listeners}
      className="touch-none text-muted-foreground hover:text-foreground cursor-grab active:cursor-grabbing rounded-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      aria-label={label}
    >
      <GripVertical className="h-4 w-4" />
    </button>
  )
}
