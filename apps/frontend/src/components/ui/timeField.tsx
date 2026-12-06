/**
 * TimeField — the one time-of-day control, in the same style as
 * `DateField`. You type the hour and minute as separate parts, plus AM
 * or PM where the viewer's clock uses them. It has no picker.
 *
 * The screen gets `HH:mm` on a 24-hour clock once hour and minute are
 * typed, or '' until then, whatever clock the viewer sees.
 *
 * Built on React Aria Components.
 */
import { DateInput, DateSegment, TimeField as AriaTimeField } from 'react-aria-components'
import { Time } from '@internationalized/date'
import { cn } from '@/lib/utils'
import { segmentClass, fieldSizes, type FieldSize } from './fieldParts'

export interface TimeFieldProps {
  /** `HH:mm` on a 24-hour clock, or '' for no time. */
  value: string
  /** Called with `HH:mm` on a 24-hour clock, or '' when there is none. */
  onChange: (value: string) => void
  'aria-label'?: string
  'aria-labelledby'?: string
  id?: string
  size?: FieldSize
  className?: string
  isDisabled?: boolean
}

function toTime(value: string): Time | null {
  const m = /^(\d{2}):(\d{2})$/.exec(value)
  if (!m) return null
  const h = Number(m[1])
  const min = Number(m[2])
  return h < 24 && min < 60 ? new Time(h, min) : null
}

const pad = (n: number) => String(n).padStart(2, '0')

export function TimeField({ value, onChange, id, size = 'default', className, isDisabled, ...aria }: TimeFieldProps) {
  return (
    <AriaTimeField
      id={id}
      value={toTime(value)}
      onChange={(t) => onChange(t ? `${pad(t.hour)}:${pad(t.minute)}` : '')}
      granularity="minute"
      isDisabled={isDisabled}
      aria-label={aria['aria-label']}
      aria-labelledby={aria['aria-labelledby']}
      className={cn('min-w-0', className)}
    >
      <DateInput
        className={cn(
          'flex w-full items-center rounded-md border border-input bg-background px-2 tabular-nums whitespace-nowrap ring-offset-background',
          'focus-within:outline-hidden focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-2',
          'data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50',
          fieldSizes[size].box,
        )}
      >
        {(segment) => <DateSegment segment={segment} className={segmentClass} />}
      </DateInput>
    </AriaTimeField>
  )
}
