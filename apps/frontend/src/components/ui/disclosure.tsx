/**
 * Disclosure — a section that a button shows and hides. Built on React
 * Aria Components (`Disclosure`, `Button`, `DisclosurePanel`).
 *
 * - `Disclosure` holds the state, and wraps whatever holds both the button
 *   and the panel: a row, a card, or just the two. Its own element is a
 *   `div`; pass `className="contents"` when the layout around it shouldn't
 *   change.
 * - `DisclosureTrigger` is the button. React Aria gives it `aria-expanded`
 *   and `aria-controls`, and Enter and Space work. Style it as the screen
 *   did; it may sit anywhere inside `Disclosure`, such as in a row's header.
 * - `DisclosurePanel` is what it shows. Its content renders only while
 *   open, as the screens' sections did, so a closed section runs nothing
 *   and takes no space. Its `className` styles the open box.
 *
 * Pass `expanded` and `onExpandedChange` to hold the state outside, or
 * `defaultExpanded` to let it hold its own.
 *
 * When nothing can wrap both the button and its panel (a details row in a
 * table, two sections whose buttons share a toolbar), use
 * `useSplitDisclosure` instead: it gives the screen's own button and panel
 * the same behavior, through React Aria's `useDisclosure`.
 */
import * as React from 'react'
import {
  Button as AriaButton,
  Disclosure as AriaDisclosure,
  DisclosurePanel as AriaDisclosurePanel,
  DisclosureStateContext,
} from 'react-aria-components'
import { useDisclosure } from 'react-aria'
import { useTitle } from './useTitle'

export interface DisclosureProps {
  expanded?: boolean
  onExpandedChange?: (expanded: boolean) => void
  defaultExpanded?: boolean
  className?: string
  style?: React.CSSProperties
  children: React.ReactNode
  'data-testid'?: string
}

export function Disclosure({ expanded, onExpandedChange, defaultExpanded, className, style, children, ...rest }: DisclosureProps) {
  return (
    <AriaDisclosure
      isExpanded={expanded}
      onExpandedChange={onExpandedChange}
      defaultExpanded={defaultExpanded}
      className={className}
      style={style}
      data-testid={rest['data-testid']}
    >
      {children}
    </AriaDisclosure>
  )
}

export interface DisclosureTriggerProps {
  children: React.ReactNode
  className?: string
  style?: React.CSSProperties
  /** Hover text. React Aria drops a `title` prop, so it is set on the button. */
  title?: string
  disabled?: boolean
  'aria-label'?: string
  'data-testid'?: string
}

export const DisclosureTrigger = React.forwardRef<HTMLButtonElement, DisclosureTriggerProps>(
  ({ children, className, style, title, disabled, ...rest }, ref) => {
    const titled = useTitle<HTMLButtonElement>(title)
    React.useImperativeHandle(ref, () => titled.current as HTMLButtonElement)
    return (
      <AriaButton
        ref={titled}
        slot="trigger"
        isDisabled={disabled}
        aria-label={rest['aria-label']}
        data-testid={rest['data-testid']}
        className={className}
        style={style}
      >
        {children}
      </AriaButton>
    )
  }
)
DisclosureTrigger.displayName = 'DisclosureTrigger'

export interface DisclosurePanelProps {
  children: React.ReactNode
  /** The panel's id; React Aria makes one when it's left out. */
  id?: string
  /** Keep the content in the page, hidden, while closed, as a `<details>`
   * does: for a closed section whose fields still belong to a form. */
  keepMounted?: boolean
  className?: string
  style?: React.CSSProperties
  'data-testid'?: string
}

export function DisclosurePanel({ children, id, keepMounted = false, className, style, ...rest }: DisclosurePanelProps) {
  const state = React.useContext(DisclosureStateContext)
  // React Aria hides a closed panel with `hidden="until-found"`, which keeps
  // its box: its padding and border would still show, and a gap or margin
  // beside it would stay. So its own element takes no space, and the
  // screen's classes go on a box inside that exists only while open.
  return (
    <AriaDisclosurePanel id={id} className="contents">
      {state?.isExpanded || keepMounted ? (
        <div className={className} style={style} data-testid={rest['data-testid']} hidden={!state?.isExpanded}>
          {children}
        </div>
      ) : null}
    </AriaDisclosurePanel>
  )
}

/** Whether the `Disclosure` around it is open, for a trigger's arrow or words. */
export function useDisclosureExpanded(): boolean {
  return React.useContext(DisclosureStateContext)?.isExpanded ?? false
}

/** Classes for a `useSplitDisclosure` panel: React Aria hides a closed panel
 * with `hidden="until-found"`, which keeps its box; this hides it fully. */
export const SPLIT_PANEL_CLASS = '[&[hidden]]:hidden'

/**
 * A disclosure whose button and panel sit apart, with no element that can
 * wrap both. Spread `triggerProps` (with `triggerRef`) on the button and
 * `panelProps` (with `panelRef`) on the panel, which must always be in the
 * page; render its content only while `expanded`, and give it
 * `SPLIT_PANEL_CLASS`. The button gets `aria-expanded` and `aria-controls`,
 * and the panel is named by the button.
 */
/** React Aria's button props, less its deprecated click handler:
 * `onPress` covers it, and the shared `Button` takes no other. */
function pressProps<T extends object>(props: T): Omit<T, 'onClick'> {
  const rest = { ...props } as Record<string, unknown>
  delete rest.onClick
  return rest as Omit<T, 'onClick'>
}

export function useSplitDisclosure<P extends HTMLElement = HTMLDivElement>({
  expanded,
  onExpandedChange,
}: {
  expanded: boolean
  onExpandedChange: (expanded: boolean) => void
}) {
  const triggerRef = React.useRef<HTMLButtonElement>(null)
  const panelRef = React.useRef<P>(null)
  const state = {
    isExpanded: expanded,
    setExpanded: onExpandedChange,
    expand: () => onExpandedChange(true),
    collapse: () => onExpandedChange(false),
    toggle: () => onExpandedChange(!expanded),
  }
  const { buttonProps, panelProps } = useDisclosure({}, state, panelRef as React.RefObject<HTMLElement | null>)
  return {
    triggerRef,
    // React Aria button props (`onPress`, `aria-expanded`, `aria-controls`)
    // for the shared `Button`, which does its own press handling.
    triggerProps: { ...pressProps(buttonProps), type: 'button' as const },
    panelRef,
    panelProps,
  }
}
