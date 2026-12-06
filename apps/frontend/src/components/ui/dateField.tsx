/**
 * DateField — the one date control. You type the month, day and year as
 * separate parts, or pick a day from the calendar button. It looks and
 * works the same in every browser, unlike the browser's own date box.
 *
 * The screen only ever gets two things through `onChange`: a full
 * `YYYY-MM-DD` date, or '' when the field is cleared or not finished.
 * A part-typed date stays in the field and the screen gets ''. A day the
 * month doesn't have (February 31) is marked in red with a reason under
 * it, and the screen gets '' until it's fixed. When focus leaves, React
 * Aria changes such a day to the month's last day. The field refuses that
 * change: it empties, keeps the reason, and counts as unfinished, so
 * leaving the field can't change a comparison or schedule.
 *
 * A screen that must tell "left empty" from "not finished" (an optional
 * end date) passes `onUnfinishedChange`. It hears true while some parts
 * are typed but the field holds no whole date.
 *
 * The year counts as typed once it has four digits. React Aria sends a
 * date after each year digit (0002, 0020, 0202), so a year under 1000
 * reads as not finished, and the screen gets ''.
 *
 * Built on React Aria Components. The calendar opens in a popover that
 * sits above any dialog. Escape closes the calendar first and puts focus
 * back on its button, so the dialog it sits in stays open.
 */
import * as React from 'react'
import {
  Button as AriaButton,
  Calendar,
  CalendarCell,
  CalendarGrid,
  CalendarGridBody,
  CalendarGridHeader,
  CalendarHeaderCell,
  DateInput,
  DatePicker,
  DateSegment,
  Dialog as AriaDialog,
  Group,
  Heading,
  Popover,
} from 'react-aria-components'
import { CalendarDate, parseDate } from '@internationalized/date'
import { CalendarIcon, ChevronLeft, ChevronRight } from 'lucide-react'
import { cn } from '@/lib/utils'
import { segmentClass, fieldSizes, type FieldSize } from './fieldParts'

export interface DateFieldProps {
  /** `YYYY-MM-DD`, or '' for no date. */
  value: string
  /** Called with a full `YYYY-MM-DD` date, or '' when there is none. */
  onChange: (value: string) => void
  /** Name the field for screen readers when no visible label points at it. */
  'aria-label'?: string
  /** The id of a visible label that names the field. */
  'aria-labelledby'?: string
  id?: string
  /** Match the height of the boxes around it. Default 'default' (36px). */
  size?: FieldSize
  className?: string
  isDisabled?: boolean
  /** Hears true while some parts are typed but there is no whole date
   * yet, and false once the field is whole or empty again. */
  onUnfinishedChange?: (unfinished: boolean) => void
}

/** A `YYYY-MM-DD` string as a calendar date, or null when it isn't one. */
function toCalendarDate(value: string): CalendarDate | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null
  try {
    const d = parseDate(value)
    // parseDate quietly moves a day past the month's end; refuse that.
    return d.toString() === value ? d : null
  } catch {
    return null
  }
}

/** The month's day count when the typed day is past it, else null. */
function overflowMessage(month: number, day: number, year: number): string | null {
  if (!month || !day || !year) return null
  const last = new CalendarDate(year, month, 1).calendar.getDaysInMonth(new CalendarDate(year, month, 1))
  if (day <= last) return null
  const name = new Date(Date.UTC(2000, month - 1, 1)).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' })
  return `${name} ${year} has ${last} days.`
}

export function DateField({
  value,
  onChange,
  id,
  size = 'default',
  className,
  isDisabled,
  onUnfinishedChange,
  ...aria
}: DateFieldProps) {
  // The field keeps its own date, apart from the screen's. Feeding the
  // screen's '' back in would wipe a date that is only part-typed, so the
  // screen's value is read in only when it changes from what was last sent.
  const [inner, setInner] = React.useState<CalendarDate | null>(() => toCalendarDate(value))
  const lastSent = React.useRef(value)
  // React Aria keeps a day past the month's end while you type (it
  // settles it when the field loses focus). Read the typed parts so the
  // field can say why it isn't a date yet.
  const [overflow, setOverflow] = React.useState<string | null>(null)

  const unfinishedSent = React.useRef(false)
  const leaving = React.useRef(false)
  function tellUnfinished(unfinished: boolean) {
    if (unfinished === unfinishedSent.current) return
    unfinishedSent.current = unfinished
    onUnfinishedChange?.(unfinished)
  }

  // A new value from the screen replaces whatever was typed, warning and all.
  if (value !== lastSent.current) {
    lastSent.current = value
    setInner(toCalendarDate(value))
    setOverflow(null)
    unfinishedSent.current = false
  }
  const errorId = React.useId()

  function send(out: string) {
    if (out === lastSent.current) return
    lastSent.current = out
    onChange(out)
  }

  // While the day is past the month's end, the screen must not keep the
  // date it last got (typing 3 then 1 sends the 3rd first), so send ''.
  function checkParts(wrapper: HTMLElement) {
    const { overflow: message, unfinished } = readParts(wrapper)
    setOverflow(message)
    if (message) send('')
    tellUnfinished(unfinished)
  }

  return (
    <div
      className={cn('min-w-0', className)}
      // Only keys typed in the month, day or year count. The Tab that
      // leaves lands its key release on the calendar button.
      onKeyUp={(e) => { if ((e.target as HTMLElement).hasAttribute('data-type')) checkParts(e.currentTarget) }}
      // On leaving with a day past the month's end, React Aria would move
      // the day back into the month and send that date. Stop the leave
      // from reaching it, so the typed date stays as it is, still marked.
      // Focus leaving the typing area (month, day, year) is when React Aria
      // moves a day past the month's end. Note it, so that change is refused.
      onBlurCapture={(e) => {
        if (!overflow) return
        const typingArea = (e.target as HTMLElement).closest('[data-type]')?.parentElement
        if (typingArea && !typingArea.contains(e.relatedTarget as Node | null)) {
          leaving.current = true
          setTimeout(() => { leaving.current = false }, 0)
        }
      }}
    >
      <DatePicker
        id={id}
        value={inner}
        onChange={(d) => {
          if (leaving.current && overflow) {
            // React Aria's own change on leaving: refuse it. Empty the
            // field, keep the reason, and stay unfinished.
            setInner(null)
            setOverflow(`${overflow.replace(/ Type the date again\.$/, '')} Type the date again.`)
            send('')
            tellUnfinished(true)
            return
          }
          // A whole date (typed or picked) ends any warning. If the typing
          // goes on past the month's end, the key check sets it again.
          setOverflow(null)
          setInner(d)
          const whole = d !== null && d.year >= 1000
          send(whole ? d.toString() : '')
          if (d) tellUnfinished(!whole)
        }}
        isDisabled={isDisabled}
        isInvalid={overflow !== null}
        shouldForceLeadingZeros
        aria-label={aria['aria-label']}
        aria-labelledby={aria['aria-labelledby']}
        aria-describedby={overflow ? errorId : undefined}
        className="w-full"
      >
        <Group
          className={cn(
            'flex w-full items-center rounded-md border border-input bg-background pl-2 ring-offset-background',
            'focus-within:outline-hidden focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-2',
            'data-[invalid]:border-destructive data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50',
            fieldSizes[size].box,
          )}
        >
          <DateInput className="flex flex-1 items-center tabular-nums whitespace-nowrap">
            {(segment) => (
              <DateSegment
                segment={segment}
                className={segmentClass}
              />
            )}
          </DateInput>
          <AriaButton
            aria-label="Open calendar"
            className={cn(
              'ml-auto flex shrink-0 items-center justify-center self-stretch rounded-r-md border-l border-input text-muted-foreground',
              'hover:bg-muted hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
              fieldSizes[size].button,
            )}
          >
            <CalendarIcon className="h-4 w-4" aria-hidden />
          </AriaButton>
        </Group>
        <Popover
          placement="bottom end"
          offset={4}
          className="z-[60] rounded-lg border bg-background p-3 shadow-lg outline-hidden"
        >
          <AriaDialog className="outline-hidden" aria-label="Choose a date">
            <Calendar className="w-[252px] text-sm">
              <header className="mb-2 flex items-center justify-between">
                <AriaButton slot="previous" aria-label="Previous month" className="grid h-7 w-7 place-items-center rounded-md border border-input text-muted-foreground hover:bg-muted">
                  <ChevronLeft className="h-4 w-4" aria-hidden />
                </AriaButton>
                <Heading className="text-sm font-semibold" />
                <AriaButton slot="next" aria-label="Next month" className="grid h-7 w-7 place-items-center rounded-md border border-input text-muted-foreground hover:bg-muted">
                  <ChevronRight className="h-4 w-4" aria-hidden />
                </AriaButton>
              </header>
              <CalendarGrid className="w-full border-collapse">
                <CalendarGridHeader>
                  {(day) => <CalendarHeaderCell className="pb-1 text-[11px] font-normal text-muted-foreground">{day}</CalendarHeaderCell>}
                </CalendarGridHeader>
                <CalendarGridBody>
                  {(date) => (
                    <CalendarCell
                      date={date}
                      className={cn(
                        'm-px grid h-8 w-8 cursor-default place-items-center rounded-md text-sm outline-hidden',
                        'hover:bg-muted data-[outside-month]:text-muted-foreground/50',
                        'data-[today]:font-bold data-[focus-visible]:ring-2 data-[focus-visible]:ring-ring',
                        'data-[selected]:bg-primary data-[selected]:text-primary-foreground',
                      )}
                    />
                  )}
                </CalendarGridBody>
              </CalendarGrid>
            </Calendar>
          </AriaDialog>
        </Popover>
      </DatePicker>
      {overflow && (
        <p id={errorId} className="mt-1 text-xs text-destructive">
          {overflow}
        </p>
      )}
    </div>
  )
}

/** Read the month, day and year parts as shown. `overflow` is the reason
 * when the day is past the month's end. `unfinished` is true when some
 * parts are typed but they don't make a whole date. Parts not typed yet
 * read as 0. */
function readParts(input: HTMLElement): { overflow: string | null; unfinished: boolean } {
  const part = (type: string) => {
    const el = input.querySelector<HTMLElement>(`[data-type="${type}"]`)
    if (!el || el.hasAttribute('data-placeholder')) return 0
    return Number(el.getAttribute('aria-valuenow') ?? el.textContent)
  }
  const month = part('month')
  const day = part('day')
  const year = part('year')
  const overflow = overflowMessage(month, day, year)
  const typed = month > 0 || day > 0 || year > 0
  const whole = month > 0 && day > 0 && year >= 1000 && overflow === null
  return { overflow, unfinished: typed && !whole }
}
