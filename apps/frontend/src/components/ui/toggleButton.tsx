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
 *   control. React Aria reads the row out as radio buttons (`role="radio"`,
 *   `aria-checked`); the arrow keys move along it, and Tab leaves it.
 * - `selectionMode="multiple"`: any number at once, such as filters. Each
 *   button keeps `aria-pressed`.
 */
import * as React from 'react'
import {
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
  id?: string
  'aria-label'?: string
  'data-testid'?: string
}

export const ToggleButton = React.forwardRef<HTMLButtonElement, ToggleButtonProps>(
  ({ pressed, onPressedChange, value, children, disabled, className, ...rest }, ref) => (
    <AriaToggleButton
      ref={ref}
      id={value ?? rest.id}
      isSelected={value === undefined ? pressed : undefined}
      onChange={value === undefined ? onPressedChange : undefined}
      isDisabled={disabled}
      aria-label={rest['aria-label']}
      data-testid={rest['data-testid']}
      className={cn('outline-hidden data-[focus-visible]:ring-2 data-[focus-visible]:ring-ring', className)}
    >
      {children}
    </AriaToggleButton>
  )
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
  const selected = props.selectionMode === 'single' ? [props.value] : props.value
  return (
    <AriaToggleButtonGroup
      selectionMode={props.selectionMode}
      // One-at-a-time rows always have one pressed, as radio buttons do.
      disallowEmptySelection={props.selectionMode === 'single'}
      selectedKeys={selected}
      onSelectionChange={(keys: Set<Key>) => {
        const values = [...keys].map(String)
        if (props.selectionMode === 'single') {
          if (values[0] !== undefined) props.onChange(values[0])
        } else {
          props.onChange(values)
        }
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
