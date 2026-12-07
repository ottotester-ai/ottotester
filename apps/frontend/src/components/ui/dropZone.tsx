/**
 * DropZone — an area that takes dropped files. Built on React Aria's
 * `useDrop`.
 *
 * `onFiles` gets the dropped files. Anything else dropped (text, a link)
 * is ignored. While files are dragged over it, it carries
 * `data-drop-target`, so style that look with `data-[drop-target]:`
 * classes.
 *
 * Dropping needs a mouse, so put a `FileTrigger` inside or beside it: that
 * button is how a keyboard picks the same files. The area adds no stop to
 * the Tab order of its own. React Aria's `DropZone` would add one, for
 * pasting a copied file, but Chromium hands a pasted file over without
 * the entry React Aria reads, so the paste did nothing.
 *
 * `aria-label` names the area for screen readers.
 */
import * as React from 'react'
import { useDrop, type DropItem, type FileDropItem } from 'react-aria'

export interface DropZoneProps {
  /** Called with the dropped files. */
  onFiles: (files: File[]) => void
  /** What a screen reader hears on the drop area. */
  'aria-label': string
  disabled?: boolean
  className?: string
  children: React.ReactNode
  'data-testid'?: string
}

const isFile = (item: DropItem): item is FileDropItem => item.kind === 'file'

export function DropZone({ onFiles, disabled, className, children, ...rest }: DropZoneProps) {
  const ref = React.useRef<HTMLDivElement>(null)
  const { dropProps, isDropTarget } = useDrop({
    ref,
    isDisabled: disabled,
    hasDropButton: false,
    onDrop: async (e) => {
      const files = await Promise.all(e.items.filter(isFile).map((item) => item.getFile()))
      if (files.length > 0) onFiles(files)
    },
  })
  return (
    <div
      {...dropProps}
      ref={ref}
      role="group"
      aria-label={rest['aria-label']}
      data-testid={rest['data-testid']}
      data-drop-target={isDropTarget || undefined}
      data-disabled={disabled || undefined}
      className={className}
    >
      {children}
    </div>
  )
}
