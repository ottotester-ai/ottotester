/**
 * RadioGroup and Radio — pick one of a few choices, all shown at once.
 * Built on React Aria Components (`RadioGroup`, `Radio`, `Label`).
 *
 * The group is one Tab stop; the arrow keys move between choices and pick
 * as they go, as the browser's own radio buttons do. React Aria keeps a real
 * `<input type="radio">` in each choice, and the app draws the circle.
 *
 * Name the group with `label`, the text shown above it, or `aria-label` (or
 * `aria-labelledby`) when that text is elsewhere. Each `Radio` is named by
 * its `children`. `onChange` gets the picked value.
 */
import * as React from 'react'
import { Label as AriaLabel, Radio as AriaRadio, RadioGroup as AriaRadioGroup } from 'react-aria-components'
import { cn } from '@/lib/utils'

export interface RadioGroupProps {
  value: string
  onChange: (value: string) => void
  children: React.ReactNode
  label?: React.ReactNode
  labelClassName?: string
  disabled?: boolean
  orientation?: 'vertical' | 'horizontal'
  'aria-label'?: string
  'aria-labelledby'?: string
  /** Classes for the group, around its label and its choices. */
  className?: string
  /** Classes for the box that holds the choices (their layout and gaps). */
  listClassName?: string
  'data-testid'?: string
}

export function RadioGroup({
  value,
  onChange,
  children,
  label,
  labelClassName,
  disabled,
  orientation = 'vertical',
  className,
  listClassName,
  ...aria
}: RadioGroupProps) {
  return (
    <AriaRadioGroup
      value={value}
      onChange={onChange}
      isDisabled={disabled}
      orientation={orientation}
      aria-label={aria['aria-label']}
      aria-labelledby={aria['aria-labelledby']}
      data-testid={aria['data-testid']}
      className={className}
    >
      {label != null && (
        <AriaLabel className={cn('mb-2 block text-sm font-medium leading-none', labelClassName)}>{label}</AriaLabel>
      )}
      <div className={cn(orientation === 'horizontal' ? 'flex flex-wrap gap-4' : 'flex flex-col gap-2', listClassName)}>
        {children}
      </div>
    </AriaRadioGroup>
  )
}

export interface RadioProps {
  value: string
  children: React.ReactNode
  disabled?: boolean
  /** Classes for the choice's label, around the circle and its text. Style
   * the picked choice with `data-[selected]:` classes. */
  className?: string
  /** Classes for the circle, such as `mt-0.5` beside text that wraps. */
  circleClassName?: string
  /** Leave the circle out, for a choice drawn as a card or button whose
   * border shows it is picked. */
  hideCircle?: boolean
  'aria-label'?: string
  'data-testid'?: string
}

export function Radio({ value, children, disabled, className, circleClassName, hideCircle, ...aria }: RadioProps) {
  return (
    <AriaRadio
      value={value}
      isDisabled={disabled}
      aria-label={aria['aria-label']}
      data-testid={aria['data-testid']}
      className={cn(
        'group flex items-center gap-2 text-sm outline-hidden',
        'data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50',
        hideCircle && 'data-[focus-visible]:ring-2 data-[focus-visible]:ring-ring',
        className
      )}
    >
      {!hideCircle && (
        <span
          aria-hidden
          className={cn(
            'flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-primary shadow-sm',
            'group-data-[focus-visible]:ring-1 group-data-[focus-visible]:ring-ring',
            circleClassName
          )}
        >
          <span className="hidden h-2 w-2 rounded-full bg-primary group-data-[selected]:block" />
        </span>
      )}
      {children}
    </AriaRadio>
  )
}
