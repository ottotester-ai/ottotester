/**
 * ToggleButton and ToggleButtonGroup — a button that stays pressed, and a
 * row of them. Built on React Aria Components (`ToggleButton`,
 * `ToggleButtonGroup`).
 *
 * A lone `ToggleButton` takes `pressed` and `onPressedChange`, and a screen
 * reader hears "pressed" or "not pressed".
 *
 * In a `ToggleButtonGroup`, each button takes a `value` instead, and the
 * group keeps which are pressed:
 * - `selectionMode="single"`: one at a time, like tabs or a segmented
 *   control. This row is React Aria's `RadioGroup` with each choice drawn as
 *   a button, so it reads out as radio buttons and works like them: Tab
 *   lands on the picked one, the arrow keys move and pick, and Tab leaves.
 *   Style the picked one with `data-[selected]:`, as on a lone button.
 * - `selectionMode="multiple"`: any number at once, such as filters. Each
 *   button keeps `aria-pressed`. `onChange` keeps the order of `value`,
 *   with a newly pressed one at the end.
 *
 * Focus shows as an outline, which a screen's picked style can't cover.
 * Where a parent clips what's outside the button, pass `insetFocus`.
 *
 * A button sits on a line of text by default. For a full-width row in a
 * list, add `block` beside `w-full`: otherwise a browser can line a row up
 * by text it cut off, such as with `line-clamp`, and leave a blank gap
 * below it.
 */
import * as React from 'react'
import {
  Radio as AriaRadio,
  RadioGroup as AriaRadioGroup,
  ToggleButton as AriaToggleButton,
  ToggleButtonGroup as AriaToggleButtonGroup,
  type Key,
} from 'react-aria-components'
import { cn } from '@/lib/utils'
import { useTitle } from './useTitle'

export interface ToggleButtonProps {
  /** Pressed or not, for a lone button. Leave out inside a group. */
  pressed?: boolean
  onPressedChange?: (pressed: boolean) => void
  /** The button's value inside a `ToggleButtonGroup`. */
  value?: string
  children: React.ReactNode
  disabled?: boolean
  className?: string
  style?: React.CSSProperties
  /** Hover text. React Aria drops a `title` prop, so it is set on the
   * element itself. */
  title?: string
  /** Keep focus where it is when pressed, such as in a search box. */
  preventFocusOnPress?: boolean
  id?: string
  'aria-label'?: string
  'aria-describedby'?: string
  /** Marks the current item in a list, such as the live version. */
  'aria-current'?: 'true' | 'page' | 'step' | 'location' | 'date' | 'time' | boolean
  /** For a lone button that stays focusable, and shows its hover text,
   * but can't be pressed. */
  'aria-disabled'?: boolean
  'data-testid'?: string
  /** Draw focus inside the button, for a parent that clips what's outside. */
  insetFocus?: boolean
}

/** Set inside a one-at-a-time group, whose buttons are radio choices. */
const SingleRowContext = React.createContext(false)

// Focus is an outline, not a ring: a screen's own ring or shadow for the
// picked state can't cover it, so a picked button still shows focus. It sits
// 2px outside the button, or 2px inside with `insetFocus`, where a parent
// clips what's outside (a segmented row with overflow-hidden, a scrolling list).
// Inside, it takes the text color: the ring color is the same purple as a
// picked button's fill, and would vanish on it.
const FOCUS_OUTLINE = 'outline-hidden data-[focus-visible]:outline-solid data-[focus-visible]:outline-2'
const focusClass = (inset: boolean) =>
  cn(
    FOCUS_OUTLINE,
    inset
      ? 'data-[focus-visible]:-outline-offset-2 data-[focus-visible]:outline-foreground'
      : 'data-[focus-visible]:outline-offset-2 data-[focus-visible]:outline-ring'
  )

/** Set by a group whose buttons draw focus inside themselves. */
const InsetFocusContext = React.createContext(false)

// The ref is the button, or in a one-at-a-time group the choice's label.
export const ToggleButton = React.forwardRef<HTMLElement, ToggleButtonProps>(
  ({ pressed, onPressedChange, value, children, disabled, className, style, title, preventFocusOnPress, insetFocus, ...rest }, ref) => {
    const inSingleRow = React.useContext(SingleRowContext)
    const insetFromGroup = React.useContext(InsetFocusContext)
    const focus = focusClass(insetFocus ?? insetFromGroup)
    const titled = useTitle<HTMLElement>(title)
    React.useImperativeHandle(ref, () => titled.current as HTMLElement)
    if (inSingleRow && value !== undefined) {
      return (
        <AriaRadio
          ref={titled as React.RefObject<HTMLLabelElement>}
          value={value}
          isDisabled={disabled}
          aria-label={rest['aria-label']}
          aria-describedby={rest['aria-describedby']}
          data-testid={rest['data-testid']}
          style={style}
          className={cn('cursor-default', focus, className)}
        >
          {children}
        </AriaRadio>
      )
    }
    return (
      <AriaToggleButton
        ref={titled as React.RefObject<HTMLButtonElement>}
        id={value ?? rest.id}
        isSelected={value === undefined ? pressed : undefined}
        onChange={value === undefined ? onPressedChange : undefined}
        isDisabled={disabled}
        preventFocusOnPress={preventFocusOnPress}
        aria-label={rest['aria-label']}
        aria-describedby={rest['aria-describedby']}
        aria-disabled={rest['aria-disabled'] || undefined}
        aria-current={rest['aria-current']}
        data-testid={rest['data-testid']}
        style={style}
        className={cn(focus, className)}
      >
        {children}
      </AriaToggleButton>
    )
  }
)
ToggleButton.displayName = 'ToggleButton'

type GroupBase = {
  children: React.ReactNode
  disabled?: boolean
  className?: string
  'aria-label'?: string
  'aria-labelledby'?: string
  /** Its buttons draw focus inside themselves; see `insetFocus`. */
  insetFocus?: boolean
}

export type ToggleButtonGroupProps = GroupBase &
  (
    | { selectionMode: 'single'; value: string; onChange: (value: string) => void }
    | { selectionMode: 'multiple'; value: string[]; onChange: (value: string[]) => void }
  )

export function ToggleButtonGroup(props: ToggleButtonGroupProps) {
  const { disabled, className } = props
  const children = <InsetFocusContext.Provider value={props.insetFocus ?? false}>{props.children}</InsetFocusContext.Provider>
  if (props.selectionMode === 'single') {
    const onChange = props.onChange
    return (
      <AriaRadioGroup
        value={props.value}
        onChange={onChange}
        isDisabled={disabled}
        orientation="horizontal"
        aria-label={props['aria-label']}
        aria-labelledby={props['aria-labelledby']}
        className={className}
      >
        <SingleRowContext.Provider value>{children}</SingleRowContext.Provider>
      </AriaRadioGroup>
    )
  }
  const { onChange, value } = props
  return (
    <AriaToggleButtonGroup
      selectionMode="multiple"
      selectedKeys={props.value}
      // Keeps the order the screen gave, with a newly pressed one at the end.
      onSelectionChange={(keys: Set<Key>) => {
        const next = [...keys].map(String)
        onChange([...value.filter((v) => next.includes(v)), ...next.filter((v) => !value.includes(v))])
      }}
      isDisabled={disabled}
      aria-label={props['aria-label']}
      aria-labelledby={props['aria-labelledby']}
      className={className}
    >
      {children}
    </AriaToggleButtonGroup>
  )
}
