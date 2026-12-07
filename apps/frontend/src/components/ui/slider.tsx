/**
 * Slider — pick a number by dragging along a track. Built on React Aria
 * Components (`Slider`, `SliderTrack`, `SliderThumb`, `Label`).
 *
 * `onChange` gets the number. The arrow keys move it by `step`, Page Up
 * and Page Down by a tenth of the range, and Home and End jump to the
 * ends. A screen reader hears the label and the value.
 *
 * Name it with `label`, the text shown above it, or `aria-label`.
 * Never a bare `<input type="range">` in a screen.
 */
import * as React from 'react'
import { Label as AriaLabel, Slider as AriaSlider, SliderThumb, SliderTrack } from 'react-aria-components'
import { cn } from '@/lib/utils'
import { fieldLabelClass } from './textField'

export interface SliderProps {
  value: number
  onChange: (value: number) => void
  minValue?: number
  maxValue?: number
  step?: number
  label?: React.ReactNode
  'aria-label'?: string
  disabled?: boolean
  /** Classes for the element around the label and track. */
  className?: string
}

export function Slider({ value, onChange, minValue = 0, maxValue = 100, step = 1, label, disabled, className, ...rest }: SliderProps) {
  return (
    <AriaSlider
      value={value}
      onChange={onChange}
      minValue={minValue}
      maxValue={maxValue}
      step={step}
      isDisabled={disabled}
      aria-label={rest['aria-label']}
      className={cn('flex flex-col gap-2 data-[disabled]:opacity-50', className)}
    >
      {label != null && (
        <div>
          <AriaLabel className={fieldLabelClass}>{label}</AriaLabel>
        </div>
      )}
      {/* 28px tall, so the row is as tall as the old 36px range box with
          its 8px gap. */}
      <SliderTrack className="relative h-7 w-full">
        {({ state }) => (
          <>
            {/* The rail, and the filled part up to the thumb. */}
            <div className="absolute top-1/2 h-1.5 w-full -translate-y-1/2 rounded-full bg-muted" />
            <div
              className="absolute top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-primary"
              style={{ width: `${state.getThumbPercent(0) * 100}%` }}
            />
            <SliderThumb className="top-1/2 h-4 w-4 rounded-full border-2 border-primary bg-background shadow-sm outline-hidden data-[dragging]:bg-primary/20 data-[focus-visible]:ring-2 data-[focus-visible]:ring-ring data-[focus-visible]:ring-offset-2" />
          </>
        )}
      </SliderTrack>
    </AriaSlider>
  )
}
