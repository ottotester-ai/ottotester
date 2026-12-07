/**
 * Minimal hover/focus tooltip primitive. No external dependency —
 * the app's other primitives (Tabs, Dialog, etc.) are hand-rolled in
 * the same style, so adding `@radix-ui/react-tooltip` for one
 * use-site (chart-title (i) icons on the Analytics page) isn't
 * worth the dep weight.
 *
 * Accessibility:
 *   - The trigger renders as a real `<button>`, so the (i) icon
 *     is keyboard-focusable and the hover-vs-focus distinction is
 *     real for keyboard users. `children` becomes the visible label
 *     inside the button (typically the lucide `Info` icon).
 *   - The popover gets a stable `id` (via `useId()`); when open, the
 *     button gets `aria-describedby` pointing at that id, so screen
 *     readers announce the tooltip content on focus.
 *   - `role="tooltip"` on the popover.
 *   - Default `side='bottom'` so the popover drops below the
 *     trigger and the chart title stays unobscured.
 *
 * Scope deliberately tight: no `delayDuration` knob and no smart
 * positioning in place. Good enough for "info icon next to a chart
 * title"; promote to a richer primitive when a second use site demands
 * it. The exceptions are opt-in:
 *   - `portal`, for a trigger inside a scrolling container such as a
 *     table cell, which would otherwise cut the tooltip off at its edge.
 *   - `wrap`, for a tip on a real control such as a Button, which can't
 *     sit inside the button this component would otherwise render.
 *   - `holdOnPress`, for a tip with a link in it. Such a tip can be
 *     reached with the pointer: it takes clicks while it shows, covers the
 *     small gap to the control, and waits a moment before closing when the
 *     pointer leaves, so the pointer can cross onto the link. Pressing the
 *     control also holds it open, until a click outside or Esc. The
 *     Sources panel's grayed Import issues button uses it to say what to
 *     set up, with a link to where.
 *
 * Esc closes any open tip, so it can always be dismissed without moving
 * the pointer.
 */
import {
  cloneElement,
  createContext,
  isValidElement,
  useContext,
  useEffect,
  useId,
  useState,
  useRef,
  useLayoutEffect,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { cn } from '@/lib/utils'

interface TooltipProps {
  /** Tooltip content. Plain text or a rich ReactNode. `null` shows no
   * tip at all, so a caller can keep one trigger in place while there is
   * nothing to say yet. */
  content: ReactNode
  /** The trigger contents — typically the `(i)` icon. Rendered inside
   * a `<button>` for keyboard focus, so the icon itself does NOT
   * need to be tabbable. */
  children: ReactNode
  /** Which side of the trigger to render on. Default `bottom` — drops
   * below the trigger so the (i) icon stays clearly visible above
   * its explanation and the chart title isn't obscured. */
  side?: 'top' | 'bottom'
  /** Extra classes on the popover. */
  className?: string
  /** Accessible label for the button when the icon alone doesn't
   * convey purpose. Defaults to `'More info'`. */
  triggerLabel?: string
  /** Horizontal placement of the popover relative to the trigger.
   * `center` (default) centers it. `start` aligns the popover's
   * left edge to the trigger — use it for a trigger near a
   * container's left edge so a wide popover opens inward instead
   * of off the edge (where an `overflow` ancestor clips it). `end`
   * mirrors that on the right. No automatic flip-when-clipped — the
   * caller picks the safe side. */
  align?: 'center' | 'start' | 'end'
  /** Render the open tooltip at the page level, pinned to the trigger,
   * instead of inside it. Needed wherever the trigger sits in a scrolling
   * container (a table cell): there the tooltip would otherwise be cut off
   * at the container's edge. It opens on the other side when there is no
   * room on `side`, and stays inside the viewport. Same approach as
   * `KebabMenu`'s `portal`. */
  portal?: boolean
  /** `children` is the trigger itself, an interactive control such as a
   * Button, instead of what goes inside a button this component renders.
   * The tip opens when the pointer enters it or focus moves into it, and
   * stays open while focus moves on into the tip, so a link in it can be
   * reached with Tab. The control is described by the tip while it shows;
   * `triggerLabel` is not used, since the control names itself. With
   * `holdOnPress`, always in place: `portal` is ignored, because a tip with
   * a link has to sit inside the wrapper for focus moving into it to count.
   * Without it, `portal` works as for any tip: a status badge's tip in a
   * scrolling list renders at the page level. */
  wrap?: boolean
  /** With `wrap`, for a tip with a link in it. The tip takes clicks while
   * it shows, and the pointer can move from the control onto it without
   * it closing. Pressing the control holds the tip open until a click
   * outside it, focus leaving it, or Esc; pressing it again lets go. */
  holdOnPress?: boolean
}

/** How long a tip with a link waits after the pointer leaves before it
 * closes: long enough to cross from the control onto the tip, short
 * enough that leaving for somewhere else still feels immediate. */
const REACH_DELAY_MS = 200

/** The look of every tip: a small card, wide rather than tall, so long
 * lines wrap less. Shared with a tab's tip (`TabsTrigger`). */
export const tipLook =
  'z-50 px-3 py-2 rounded-md bg-popover text-popover-foreground text-xs leading-relaxed shadow-md border w-max max-w-md whitespace-normal pointer-events-none'

/** True inside a tab row (`TabsList`). */
export const TabRowContext = createContext(false)

/** What a `Tooltip wrap` around a tab hands that tab to show. */
export interface TabTip {
  content: ReactNode
  side: 'top' | 'bottom'
  align: 'center' | 'start' | 'end'
  className?: string
}
export const TabTipContext = createContext<TabTip | null>(null)

export function Tooltip(props: TooltipProps) {
  // A tab row keeps only its tabs: a wrapper element around a tab would be
  // dropped, and the tab with it. So around a tab, `wrap` adds no element.
  // It hands the tip to the tab, which shows it itself (`TabsTrigger`).
  const inTabRow = useContext(TabRowContext)
  if (props.wrap && inTabRow) {
    const tip: TabTip = {
      content: props.content,
      side: props.side ?? 'bottom',
      align: props.align ?? 'center',
      className: props.className,
    }
    return <TabTipContext.Provider value={tip}>{props.children}</TabTipContext.Provider>
  }
  return <PlacedTooltip {...props} />
}

function PlacedTooltip({
  content,
  children,
  side = 'bottom',
  align = 'center',
  className,
  triggerLabel = 'More info',
  portal: portalProp = false,
  wrap = false,
  holdOnPress = false,
}: TooltipProps) {
  const id = useId()
  // Only a tip someone has to reach (a link in it) must stay in place.
  const portal = portalProp && !(wrap && holdOnPress)
  const [open, setOpen] = useState(false)
  // Held open by a press (`holdOnPress`). Kept apart from `open`, which
  // follows the pointer and focus, so the pointer leaving does not undo it.
  const [held, setHeld] = useState(false)
  const shown = (open || held) && content != null
  // A tip with a link can be reached with the pointer. It sits inside the
  // wrapper, so moving onto it is not leaving; the delay covers the gap.
  const reachable = wrap && holdOnPress
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cancelClose = () => {
    if (closeTimer.current) clearTimeout(closeTimer.current)
    closeTimer.current = null
  }
  useEffect(() => cancelClose, [])
  const triggerRef = useRef<HTMLButtonElement>(null)
  const wrapperRef = useRef<HTMLSpanElement>(null)
  /** Where the page-level tooltip sits, measured from the trigger. */
  const [place, setPlace] = useState<{ top: number; left: number } | null>(null)
  // Horizontal collision clamp. The popover anchors to a fixed side
  // (`align`), and there is no flip-when-clipped — so a popover near a
  // viewport (or clipping container) edge gets cut off. After it opens we
  // measure it and shift it horizontally just enough to stay on screen.
  // The shift is 0 whenever it already fits, so this never moves a
  // tooltip that wasn't clipping. Replaces the per-call "pick the safe
  // side" guesswork that broke when a card changed columns responsively.
  // Runs in a layout effect so the shift lands before
  // paint — no visible jump.
  const popRef = useRef<HTMLSpanElement>(null)
  const [shiftX, setShiftX] = useState(0)
  useLayoutEffect(() => {
    if (!shown) {
      // Reset so the next open re-measures from the natural position.
      if (shiftX !== 0) setShiftX(0)
      return
    }
    // A page-level tooltip is placed whole by the effect below.
    if (portal) return
    const el = popRef.current
    if (!el) return
    const margin = 8
    const rect = el.getBoundingClientRect()
    // width 0 = not laid out (e.g. jsdom in tests) — nothing to measure.
    if (rect.width === 0) return
    // Clamp within the nearest CLIPPING ancestor (a dialog body with
    // overflow:auto, a scroll area, …), not just the viewport. A centered
    // dialog narrower than the viewport would otherwise let the popover
    // spill past the dialog's edge — still inside the viewport, so the
    // viewport-only clamp never moved it — and get cut off by the dialog's
    // overflow. Falls back to the viewport when there is no clipping
    // ancestor (e.g. a chart-title tooltip on an open page).
    let leftBound = margin
    let rightBound = window.innerWidth - margin
    for (let node = el.parentElement; node; node = node.parentElement) {
      const o = getComputedStyle(node)
      if (o.overflowX !== 'visible' || o.overflowY !== 'visible') {
        const cr = node.getBoundingClientRect()
        leftBound = Math.max(leftBound, cr.left + margin)
        rightBound = Math.min(rightBound, cr.right - margin)
        break
      }
    }
    // Wider than the available band → clamping can't win; leave it
    // anchored rather than oscillate between the two clipped edges.
    if (rect.width >= rightBound - leftBound) {
      if (shiftX !== 0) setShiftX(0)
      return
    }
    // `rect` already includes the current shift, so adjust relative to it.
    let next = shiftX
    if (rect.left < leftBound) next = shiftX + (leftBound - rect.left)
    else if (rect.right > rightBound) next = shiftX - (rect.right - rightBound)
    if (next !== shiftX) setShiftX(next)
  }, [shown, shiftX, portal])

  // Page-level placement: measured after the tooltip renders, so its own
  // size decides whether it fits on `side` or has to open on the other one,
  // and where it can sit horizontally without leaving the viewport. A
  // layout effect, so it moves into place before paint.
  useLayoutEffect(() => {
    if (!portal || !shown) { setPlace(null); return }
    // A wrapped control is measured through its wrapper; there is no button.
    const btn = (wrap ? wrapperRef : triggerRef).current?.getBoundingClientRect()
    const el = popRef.current
    if (!btn || !el) return
    const margin = 8
    const gap = 6
    const { width, height } = el.getBoundingClientRect()
    const fitsBelow = btn.bottom + gap + height <= window.innerHeight - margin
    const fitsAbove = btn.top - gap - height >= margin
    const above = side === 'top' ? fitsAbove || !fitsBelow : !fitsBelow && fitsAbove
    const ideal =
      align === 'start' ? btn.left : align === 'end' ? btn.right - width : btn.left + btn.width / 2 - width / 2
    setPlace({
      top: above ? btn.top - gap - height : btn.bottom + gap,
      left: Math.min(Math.max(margin, ideal), Math.max(margin, window.innerWidth - margin - width)),
    })
  }, [portal, shown, side, align, wrap])

  // A page-level tooltip does not move with the page, so close it on scroll
  // or resize rather than leave it pointing at the wrong row.
  useEffect(() => {
    if (!portal || !shown) return
    const close = () => setOpen(false)
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    return () => {
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
    }
  }, [portal, shown])

  // Esc closes any open tip. A held tip also closes on a press anywhere
  // outside it; the control itself is inside, and pressing it again lets
  // go through its own click instead.
  useEffect(() => {
    if (!shown) return
    const close = () => { setOpen(false); setHeld(false) }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close() }
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (wrapperRef.current?.contains(target) || popRef.current?.contains(target)) return
      close()
    }
    document.addEventListener('keydown', onKey)
    if (held) document.addEventListener('mousedown', onDown)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('mousedown', onDown)
    }
  }, [shown, held])

  // Center alignment carries its own -50% base; fold the clamp shift into
  // one transform so the two don't fight (a className `-translate-x-1/2`
  // would be overridden by an inline `transform`).
  const transform =
    align === 'center'
      ? `translateX(calc(-50% + ${shiftX}px))`
      : `translateX(${shiftX}px)`
  // A tip with a link takes clicks, so the link works. A strip above or
  // below it covers the gap to the control, so the pointer crossing that
  // gap is still over the tip.
  const look = cn(
    tipLook,
    (held || reachable) && 'pointer-events-auto',
    reachable && "before:absolute before:inset-x-0 before:h-2 before:content-['']",
    reachable && (side === 'top' ? 'before:-bottom-2' : 'before:-top-2'),
  )
  const popover = !shown
    ? null
    : portal
      ? (
        <span
          ref={popRef}
          id={id}
          role="tooltip"
          // Off screen until measured; the layout effect places it before paint.
          style={{ position: 'fixed', top: place?.top ?? -9999, left: place?.left ?? -9999 }}
          className={cn(look, className)}
        >
          {content}
        </span>
      )
      : (
        <span
          ref={popRef}
          id={id}
          role="tooltip"
          style={{ transform }}
          className={cn(
            'absolute',
            look,
            side === 'top' ? 'bottom-full mb-1.5' : 'top-full mt-1.5',
            // The center base offset moves into the inline transform above;
            // here we only set the anchor edge.
            align === 'start' ? 'left-0' : align === 'end' ? 'right-0' : 'left-1/2',
            className,
          )}
        >
          {content}
        </span>
      )
  if (wrap) {
    const trigger = isValidElement<{ 'aria-describedby'?: string }>(children)
      ? cloneElement(children, { 'aria-describedby': shown ? id : undefined })
      : children
    return (
      <span
        ref={wrapperRef}
        className="relative inline-flex items-center"
        onMouseEnter={() => {
          cancelClose()
          setOpen(true)
        }}
        onMouseLeave={() => {
          cancelClose()
          if (!reachable) return setOpen(false)
          closeTimer.current = setTimeout(() => setOpen(false), REACH_DELAY_MS)
        }}
        // React's focus events bubble, so these see focus on the control
        // and on anything inside the tip.
        onFocus={() => setOpen(true)}
        onBlur={(e) => {
          const next = e.relatedTarget
          // Focus moving on into the tip, such as to its link, keeps it open.
          if (next instanceof Node && e.currentTarget.contains(next)) return
          setOpen(false)
          // Focus going nowhere (a click on plain text) leaves a held tip
          // held; the outside-press check above handles clicks elsewhere.
          if (next) setHeld(false)
        }}
        onClick={(e) => {
          if (!holdOnPress || content == null) return
          // A click inside the tip, such as on its link, is not a press of
          // the control.
          if (popRef.current?.contains(e.target as Node)) return
          setHeld((h) => !h)
        }}
      >
        {trigger}
        {portal && popover && typeof document !== 'undefined' ? createPortal(popover, document.body) : popover}
      </span>
    )
  }
  return (
    <span className="relative inline-flex items-center">
      <button
        ref={triggerRef}
        type="button"
        aria-label={triggerLabel}
        aria-describedby={shown ? id : undefined}
        // No background / border on the button — the visible affordance
        // is the icon inside. `focus-visible` keeps a focus ring only
        // for keyboard navigation, not mouse clicks.
        className="inline-flex items-center rounded-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
        onMouseEnter={() => setOpen(true)}
        onMouseLeave={() => setOpen(false)}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
      >
        {children}
      </button>
      {/* `createPortal` needs a real document; fall back to in place without one. */}
      {portal && popover && typeof document !== 'undefined' ? createPortal(popover, document.body) : popover}
    </span>
  )
}
