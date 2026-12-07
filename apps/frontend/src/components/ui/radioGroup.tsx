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
  className?: string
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
      className={cn(orientation === 'horizontal' ? 'flex flex-wrap gap-4' : 'flex flex-col gap-2', className)}
    >
      {label != null && (
        <AriaLabel className={cn('mb-1 block text-sm font-medium leading-none', labelClassName)}>{label}</AriaLabel>
      )}
      {children}
    </AriaRadioGroup>
  )
}

export interface RadioProps {
  value: string
  children: React.ReactNode
  disabled?: boolean
  /** Classes for the choice's label, around the circle and its text. */
  className?: string
}

export function Radio({ value, children, disabled, className }: RadioProps) {
  return (
    <AriaRadio
      value={value}
      isDisabled={disabled}
      className={cn('group flex items-center gap-2 text-sm data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50', className)}
    >
      <span
        aria-hidden
        className={cn(
          'flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-primary shadow-sm',
          'group-data-[focus-visible]:ring-1 group-data-[focus-visible]:ring-ring'
        )}
      >
        <span className="hidden h-2 w-2 rounded-full bg-primary group-data-[selected]:block" />
      </span>
      {children}
    </AriaRadio>
  )
}
