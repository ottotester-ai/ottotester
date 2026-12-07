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
 *   button keeps `aria-pressed`.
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
  /** For a lone button that stays focusable, and shows its hover text,
   * but can't be pressed. */
  'aria-disabled'?: boolean
  'data-testid'?: string
}

/** Set inside a one-at-a-time group, whose buttons are radio choices. */
const SingleRowContext = React.createContext(false)

const FOCUS_RING = 'outline-hidden data-[focus-visible]:ring-2 data-[focus-visible]:ring-ring'

/** Sets `title` on an element React Aria draws, which drops the prop. */
function useTitle(title: string | undefined) {
  const ref = React.useRef<HTMLElement>(null)
  React.useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    if (title) el.setAttribute('title', title)
    else el.removeAttribute('title')
  }, [title])
  return ref
}

// The ref is the button, or in a one-at-a-time group the choice's label.
export const ToggleButton = React.forwardRef<HTMLElement, ToggleButtonProps>(
  ({ pressed, onPressedChange, value, children, disabled, className, style, title, preventFocusOnPress, ...rest }, ref) => {
    const inSingleRow = React.useContext(SingleRowContext)
    const titled = useTitle(title)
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
          className={cn('cursor-default', FOCUS_RING, className)}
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
        data-testid={rest['data-testid']}
        style={style}
        className={cn(FOCUS_RING, className)}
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
}

export type ToggleButtonGroupProps = GroupBase &
  (
    | { selectionMode: 'single'; value: string; onChange: (value: string) => void }
    | { selectionMode: 'multiple'; value: string[]; onChange: (value: string[]) => void }
  )

export function ToggleButtonGroup(props: ToggleButtonGroupProps) {
  const { children, disabled, className } = props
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
  const onChange = props.onChange
  return (
    <AriaToggleButtonGroup
      selectionMode="multiple"
      selectedKeys={props.value}
      onSelectionChange={(keys: Set<Key>) => onChange([...keys].map(String))}
      isDisabled={disabled}
      aria-label={props['aria-label']}
      aria-labelledby={props['aria-labelledby']}
      className={className}
    >
      {children}
    </AriaToggleButtonGroup>
  )
}
