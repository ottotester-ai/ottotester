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
 */
import * as React from 'react'
import {
  Button as AriaButton,
  Disclosure as AriaDisclosure,
  DisclosurePanel as AriaDisclosurePanel,
  DisclosureStateContext,
} from 'react-aria-components'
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
