/**
 * Checkbox — a box that is ticked or not. Built on React Aria Components,
 * which renders a real (visually hidden) checkbox input inside a label, so
 * clicks on the box, Space, and a `Label htmlFor={id}` beside it all work.
 *
 * A screen either names it with `aria-label`, gives it an `id` that a
 * `Label` points at, or wraps it and its text in a `<label>`.
 */
import * as React from 'react'
import { Checkbox as AriaCheckbox } from 'react-aria-components'
import { Check } from 'lucide-react'
import { cn } from '@/lib/utils'

export interface CheckboxProps {
  checked?: boolean
  onCheckedChange?: (checked: boolean) => void
  disabled?: boolean
  /** Goes on the checkbox input, so a `Label htmlFor` can point at it. */
  id?: string
  'aria-label'?: string
  /** Extra classes for the box. */
  className?: string
}

const Checkbox = React.forwardRef<HTMLInputElement, CheckboxProps>(
  ({ className, checked, onCheckedChange, disabled, id, ...aria }, ref) => {
    return (
      <AriaCheckbox
        inputRef={ref as React.RefObject<HTMLInputElement | null>}
        id={id}
        isSelected={checked}
        onChange={onCheckedChange}
        isDisabled={disabled}
        aria-label={aria['aria-label']}
        className="group relative inline-flex items-center"
      >
        {({ isSelected }) => (
          <div
            className={cn(
              'h-4 w-4 shrink-0 rounded-sm border border-primary shadow-sm',
              'group-data-[focus-visible]:ring-1 group-data-[focus-visible]:ring-ring',
              'flex items-center justify-center',
              isSelected && 'bg-primary text-primary-foreground',
              className
            )}
          >
            {isSelected && <Check className="h-3 w-3" />}
          </div>
        )}
      </AriaCheckbox>
    )
  }
)
Checkbox.displayName = 'Checkbox'

export { Checkbox }
