/**
 * Switch — turn one setting on or off, with the change taking effect at
 * once. Built on React Aria Components (`Switch`).
 *
 * React Aria keeps a real `<input role="switch">` inside, so a screen
 * reader hears "switch, on" or "off", and Space flips it. The app draws the
 * track and its knob.
 *
 * Name it with `children`, the text shown beside it, or with `aria-label`
 * when that text sits elsewhere.
 */
import * as React from 'react'
import { Switch as AriaSwitch } from 'react-aria-components'
import { cn } from '@/lib/utils'

export interface SwitchProps {
  checked: boolean
  onCheckedChange: (checked: boolean) => void
  disabled?: boolean
  /** Text shown beside the switch, which also names it. */
  children?: React.ReactNode
  'aria-label'?: string
  /** Classes for the outer label, around the track and its text. */
  className?: string
}

export function Switch({ checked, onCheckedChange, disabled, children, className, ...aria }: SwitchProps) {
  return (
    <AriaSwitch
      isSelected={checked}
      onChange={onCheckedChange}
      isDisabled={disabled}
      aria-label={aria['aria-label']}
      className={cn('group inline-flex items-center gap-2.5 data-[disabled]:opacity-50', className)}
    >
      <span
        className={cn(
          'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full bg-muted-foreground/30 transition-colors',
          'group-data-[selected]:bg-primary',
          'group-data-[focus-visible]:ring-2 group-data-[focus-visible]:ring-ring group-data-[focus-visible]:ring-offset-2 ring-offset-background'
        )}
      >
        <span className="inline-block h-4 w-4 translate-x-0.5 rounded-full bg-white shadow transition-transform group-data-[selected]:translate-x-4" />
      </span>
      {children}
    </AriaSwitch>
  )
}
