/**
 * Checkbox — a box that is ticked or not. Built on React Aria Components,
 * which renders a real (visually hidden) checkbox input inside a label, so
 * clicks on the box, Space, and a `Label htmlFor={id}` beside it all work.
 *
 * Name it with `children`, the text beside it: React Aria's checkbox is
 * itself a label, so a click on the text ticks it. `labelClassName` styles
 * that label, which holds the box and the text (a row's layout, gap and
 * hover). Without visible text, use `aria-label`, or an `id` that a `Label`
 * points at.
 *
 * `indeterminate` shows a dash, for a "pick all" box when only some rows
 * are picked. A click then ticks it.
 */
import * as React from 'react'
import { Checkbox as AriaCheckbox } from 'react-aria-components'
import { Check, Minus } from 'lucide-react'
import { cn } from '@/lib/utils'

export interface CheckboxProps {
  checked?: boolean
  onCheckedChange?: (checked: boolean) => void
  disabled?: boolean
  indeterminate?: boolean
  id?: string
  'aria-label'?: string
  /** Classes for the box. */
  className?: string
  /** The text beside the box, which names it and ticks it on a click. */
  children?: React.ReactNode
  /** Classes for the label that holds the box and its text. */
  labelClassName?: string
  /** Hover text, over the box and its text. */
  title?: string
  'data-testid'?: string
}

const Checkbox = React.forwardRef<HTMLInputElement, CheckboxProps>(
  ({ className, checked, onCheckedChange, disabled, indeterminate, id, children, labelClassName, title, ...aria }, ref) => {
    // React Aria's label takes no title, so it is set on the label itself,
    // where it covers the box and its text.
    const labelRef = React.useRef<HTMLLabelElement>(null)
    React.useLayoutEffect(() => {
      const label = labelRef.current
      if (!label) return
      if (title) label.setAttribute('title', title)
      else label.removeAttribute('title')
    }, [title])
    return (
      <AriaCheckbox
        ref={labelRef}
        inputRef={ref as React.RefObject<HTMLInputElement | null>}
        id={id}
        isSelected={checked}
        isIndeterminate={indeterminate}
        onChange={onCheckedChange}
        isDisabled={disabled}
        aria-label={aria['aria-label']}
        data-testid={aria['data-testid']}
        className={cn(
          'group relative inline-flex items-center',
          children != null && 'gap-2',
          'data-[disabled]:cursor-not-allowed',
          labelClassName
        )}
      >
        {({ isSelected, isIndeterminate }) => (
          <>
            <div
              className={cn(
                'h-4 w-4 shrink-0 rounded-sm border border-primary shadow-sm',
                'group-data-[focus-visible]:ring-1 group-data-[focus-visible]:ring-ring',
                'group-data-[disabled]:opacity-50',
                'flex items-center justify-center',
                (isSelected || isIndeterminate) && 'bg-primary text-primary-foreground',
                className
              )}
            >
              {isIndeterminate ? <Minus className="h-3 w-3" /> : isSelected && <Check className="h-3 w-3" />}
            </div>
            {children}
          </>
        )}
      </AriaCheckbox>
    )
  }
)
Checkbox.displayName = 'Checkbox'

export { Checkbox }
