/**
 * ResizablePanels — two panels side by side, with a bar between them that
 * resizes the left one. React Aria has no splitter, so this is ours, built
 * on React Aria's `useMove`.
 *
 * The bar is a focusable `role="separator"` that says the left panel's
 * width in pixels (`aria-valuenow`, `-min`, `-max`). It moves by mouse, pen
 * or touch; Left and Right move it 16 pixels (the arrow keys come from
 * `useMove`); Home and End jump to the narrowest and widest.
 */
import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { mergeProps, useMove } from 'react-aria'

/** How far one arrow key press moves the bar, in pixels. */
const KEY_STEP = 16

export function ResizablePanels({
  left,
  right,
  defaultWidth = 280,
  minWidth = 200,
  maxWidth = 500,
  separatorLabel = 'Resize the left panel',
}: {
  left: ReactNode
  right: ReactNode
  defaultWidth?: number
  minWidth?: number
  maxWidth?: number
  /** The bar's spoken name. */
  separatorLabel?: string
}) {
  const [leftWidth, setLeftWidth] = useState(defaultWidth)
  const clamp = (w: number) => Math.max(minWidth, Math.min(maxWidth, w))
  // A drag follows the pointer from where it started: the width then, plus
  // how far the pointer has moved. Adding each move to the clamped width
  // would lose the bar's place once the pointer passed a limit.
  const drag = useRef({ start: defaultWidth, moved: 0 })

  const { moveProps } = useMove({
    onMoveStart(e) {
      if (e.pointerType !== 'keyboard') drag.current = { start: leftWidth, moved: 0 }
    },
    onMove(e) {
      if (e.pointerType === 'keyboard') {
        setLeftWidth((w) => clamp(w + e.deltaX * KEY_STEP))
        return
      }
      drag.current.moved += e.deltaX
      setLeftWidth(clamp(drag.current.start + drag.current.moved))
    },
  })
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Home') setLeftWidth(minWidth)
    else if (e.key === 'End') setLeftWidth(maxWidth)
    else return
    e.preventDefault()
  }

  return (
    <div className="flex h-full min-h-0">
      <div className="shrink-0 flex flex-col overflow-y-auto h-full" style={{ width: leftWidth }}>
        {left}
      </div>
      <div
        {...mergeProps(moveProps, { onKeyDown })}
        role="separator"
        aria-orientation="vertical"
        aria-label={separatorLabel}
        aria-valuenow={leftWidth}
        aria-valuemin={minWidth}
        aria-valuemax={maxWidth}
        tabIndex={0}
        className="w-1.5 bg-border/50 hover:bg-primary/30 transition-colors cursor-col-resize shrink-0 touch-none outline-hidden focus-visible:bg-primary/50 focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring"
      />
      <div className="flex-1 overflow-auto">
        {right}
      </div>
    </div>
  )
}
