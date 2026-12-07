/**
 * Tooltip — a short tip that shows while the pointer is over its trigger
 * or the trigger has keyboard focus. Built on React Aria Components: the
 * tip is React Aria's `Tooltip`, drawn at the page level next to its
 * trigger. React Aria places it, moves it to the other side when there is
 * no room, and keeps it inside the window, so a tip in a table cell or a
 * dialog is never cut off.
 *
 * Accessibility:
 *   - By default the trigger is a real button holding `children`
 *     (typically the lucide `Info` icon), so it can be reached with Tab.
 *     `triggerLabel` names it.
 *   - While the tip shows, the trigger is described by it
 *     (`aria-describedby`), so a screen reader reads it on focus.
 *   - Esc closes any open tip, so it can be dismissed without moving the
 *     pointer.
 *
 * Opt-in options:
 *   - `wrap`: `children` is the trigger itself, a real control such as a
 *     Button, instead of what goes inside a button this component renders.
 *   - `holdOnPress` (with `wrap`): for a tip with a link in it. A tip
 *     can't take clicks, so its hover tip shows the text only, and
 *     pressing the control opens the same text in a small popover, where
 *     its link can be clicked or reached with Tab. Esc or a click outside
 *     closes it. The Sources panel's grayed
 *     Import issues button uses it to say what to set up, with a link.
 */
import {
  cloneElement,
  createContext,
  isValidElement,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  Button as AriaButton,
  Dialog as AriaDialog,
  Popover,
  Tooltip as AriaTooltip,
  TooltipTriggerStateContext,
} from 'react-aria-components'
import { cn } from '@/lib/utils'

interface TooltipProps {
  /** Tooltip content. Plain text or a rich ReactNode. `null` shows no
   * tip at all, so a caller can keep one trigger in place while there is
   * nothing to say yet. */
  content: ReactNode
  /** The trigger contents — typically the `(i)` icon. Rendered inside
   * a button for keyboard focus, so the icon itself does NOT
   * need to be tabbable. */
  children: ReactNode
  /** Which side of the trigger to open on. Default `bottom`. It opens on
   * the other side when there is no room. */
  side?: 'top' | 'bottom'
  /** Extra classes on the tip. */
  className?: string
  /** Accessible label for the button when the icon alone doesn't
   * convey purpose. Defaults to `'More info'`. */
  triggerLabel?: string
  /** How the tip lines up with the trigger: centered (default), or its
   * start or end edge with the trigger's. */
  align?: 'center' | 'start' | 'end'
  /** `children` is the trigger itself, an interactive control such as a
   * Button. `triggerLabel` is not used, since the control names itself. */
  wrap?: boolean
  /** With `wrap`, for a tip with a link in it: pressing the control opens
   * the tip's text in a popover that takes clicks and focus. */
  holdOnPress?: boolean
}

/** The look of every tip: a small card, wide rather than tall, so long
 * lines wrap less. */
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

/** Where a tip opens: below or above, lined up with the trigger's start,
 * center or end. */
function placementOf(side: 'top' | 'bottom', align: 'center' | 'start' | 'end') {
  return align === 'center' ? side : (`${side} ${align}` as const)
}

/** Open while the pointer or focus is on the trigger; Esc closes it first,
 * before anything around it. The pointer or focus arriving opens it, and
 * either leaving closes it. */
export function useTipOpen(shown: (open: boolean) => boolean) {
  const [open, setOpen] = useState(false)
  const visible = shown(open)
  useEffect(() => {
    if (!visible) return
    // Caught on the way down, before a dialog or menu around the trigger
    // sees it: one Esc closes the innermost thing, the tip, and the next
    // closes what holds it.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      setOpen(false)
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [visible])
  return [visible, setOpen] as const
}

/** The tip itself: React Aria's `Tooltip`, placed next to `triggerRef`.
 * The text sits in a span with `id`, which the trigger points at with
 * `aria-describedby` while it shows. */
export function TipPopup({
  triggerRef,
  open,
  onClose,
  id,
  content,
  side,
  align,
  className,
  inert = false,
}: {
  triggerRef: RefObject<Element | null>
  open: boolean
  onClose: () => void
  id: string
  content: ReactNode
  side: 'top' | 'bottom'
  align: 'center' | 'start' | 'end'
  className?: string
  /** Shown as text only: any link in it can't be reached or clicked here.
   * For a tip whose link lives in the popover a press opens. */
  inert?: boolean
}) {
  // An inert tip is left out of what a screen reader reads, description and
  // all, so the trigger is described by a plain-text copy of it instead.
  const shownRef = useRef<HTMLSpanElement>(null)
  const [text, setText] = useState('')
  useLayoutEffect(() => {
    const el = shownRef.current
    if (!inert || !open || !el) return
    // The tip can fill in after it opens (names that load), so follow it.
    const copy = () => setText(el.textContent ?? '')
    copy()
    const watch = new MutationObserver(copy)
    watch.observe(el, { childList: true, subtree: true, characterData: true })
    return () => watch.disconnect()
  }, [inert, open, content])
  return (
    // React Aria's tooltip reads its open state from this context even when
    // told `isOpen` directly, so it is given here too.
    <TooltipTriggerStateContext.Provider
      value={{ isOpen: open, open: () => {}, close: onClose, shouldSkipAnimation: false }}
    >
      <AriaTooltip
        triggerRef={triggerRef}
        isOpen={open}
        placement={placementOf(side, align)}
        offset={6}
        containerPadding={8}
        className={cn(tipLook, className)}
      >
        {inert ? <span ref={shownRef} inert>{content}</span> : <span id={id}>{content}</span>}
      </AriaTooltip>
      {/* Beside the trigger, not in the tip, so the tip shows its text once. */}
      {inert && <span id={id} className="sr-only">{text}</span>}
    </TooltipTriggerStateContext.Provider>
  )
}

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
  return props.wrap ? <WrapTooltip {...props} /> : <ButtonTooltip {...props} />
}

/** The default: a button holding `children`, with the tip beside it. */
function ButtonTooltip({
  content,
  children,
  side = 'bottom',
  align = 'center',
  className,
  triggerLabel = 'More info',
}: TooltipProps) {
  const id = useId()
  const ref = useRef<HTMLButtonElement>(null)
  const [shown, setOpen] = useTipOpen((open) => open && content != null)
  return (
    <span
      className="relative inline-flex items-center"
      // On the box around the button, as the wrap form does: React's focus
      // and mouse events reach it from the button inside.
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={(e) => {
        if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return
        setOpen(false)
      }}
    >
      <AriaButton
        ref={ref}
        type="button"
        aria-label={triggerLabel}
        aria-describedby={shown ? id : undefined}
        // No background / border on the button — the visible affordance
        // is the icon inside. The ring shows for the keyboard only.
        className="inline-flex items-center rounded-sm outline-none data-[focus-visible]:ring-2 data-[focus-visible]:ring-ring data-[focus-visible]:ring-offset-1"
        // Its own button, even inside a React Aria part that hands its
        // buttons a job.
        slot={null}
      >
        {children}
      </AriaButton>
      {content != null && (
        <TipPopup
          triggerRef={ref}
          open={shown}
          onClose={() => setOpen(false)}
          id={id}
          content={content}
          side={side}
          align={align}
          className={className}
        />
      )}
    </span>
  )
}

/** `wrap`: the control itself is the trigger. A wrapper span takes the
 * pointer and focus, so a tip on a disabled control still shows. */
function WrapTooltip({
  content,
  children,
  side = 'bottom',
  align = 'center',
  className,
  holdOnPress = false,
}: TooltipProps) {
  const id = useId()
  const ref = useRef<HTMLSpanElement>(null)
  // The popover a press opens, for a tip with a link in it.
  const [pressed, setPressed] = useState(false)
  const pressable = holdOnPress && content != null
  const [shown, setOpen] = useTipOpen((open) => open && content != null && !pressed)
  const openOnPress = () => {
    if (!pressable) return
    setOpen(false)
    setPressed(true)
  }
  // A React Aria control (the shared Button) keeps its press to itself, so
  // the wrapper's click below never hears it: the press is handed to the
  // control's own `onPress` too. A plain element can't take `onPress`; its
  // click still reaches the wrapper.
  const trigger = isValidElement<{ 'aria-describedby'?: string; onPress?: (e: unknown) => void }>(children)
    ? cloneElement(children, {
        'aria-describedby': shown ? id : undefined,
        ...(typeof children.type === 'string'
          ? {}
          : {
              onPress: (e: unknown) => {
                children.props.onPress?.(e)
                openOnPress()
              },
            }),
      })
    : children
  return (
    <span
      ref={ref}
      className="relative inline-flex items-center"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      // React's focus events bubble, so these see focus on the control.
      onFocus={() => setOpen(true)}
      onBlur={(e) => {
        if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return
        setOpen(false)
      }}
      onClick={openOnPress}
    >
      {trigger}
      {content != null && (
        <TipPopup
          triggerRef={ref}
          open={shown}
          onClose={() => setOpen(false)}
          id={id}
          content={content}
          side={side}
          align={align}
          className={className}
          // Its link lives in the popover a press opens, not in this tip.
          inert={pressable}
        />
      )}
      {pressable && (
        <Popover
          triggerRef={ref}
          isOpen={pressed}
          onOpenChange={setPressed}
          placement={placementOf(side, align)}
          offset={6}
          containerPadding={8}
          className={cn(tipLook, 'pointer-events-auto outline-hidden', className)}
        >
          <AriaDialog aria-label="More about this" className="outline-hidden">
            {content}
          </AriaDialog>
        </Popover>
      )}
    </span>
  )
}
