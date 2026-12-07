/**
 * ScheduleFields — the "when" form for a scheduled run: frequency, time,
 * timezone, a weekday picker, start / optional end dates, and a plain-English
 * preview. The one timetable form, used by the Run Suite dialog's When
 * tab for both creating a schedule and editing one from Runs.
 *
 * Holds its own field state and reports the built schedule payload up through
 * `onChange` on mount and on every change. It reports null while the time,
 * the start date or the end date is only part-typed, so the dialog can't
 * save a timetable that has no time, no start, or quietly no end. An end
 * date left empty stays optional. Pass a stable `onChange` (a
 * useState setter, or a useCallback) — it is in the effect's dependency list.
 */
import { useEffect, useId, useState } from 'react'
import { Clock } from 'lucide-react'
import { DateField, Select, TextField, TimeField, ToggleButton, ToggleButtonGroup } from '@/components/ui'
import { useUserTimezone } from '@/hooks/useUserTimezone'
import { calendarDateInZone } from '@/lib/utils'

export type ScheduleFrequency = 'once' | 'daily' | 'weekly' | 'cron'

/** What a caller needs to create or update a scheduled run. */
export interface SchedulePayload {
  frequency: ScheduleFrequency
  cronExpression: string
  timezone: string
  startDate: string
  endDate?: string
  daysOfWeek?: number[]
}

const DAYS_OF_WEEK = [
  { label: 'Sun', value: 0 },
  { label: 'Mon', value: 1 },
  { label: 'Tue', value: 2 },
  { label: 'Wed', value: 3 },
  { label: 'Thu', value: 4 },
  { label: 'Fri', value: 5 },
  { label: 'Sat', value: 6 },
]

const COMMON_TIMEZONES = [
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'UTC',
  'Europe/London',
  'Europe/Berlin',
  'Asia/Tokyo',
  'Asia/Kolkata',
  'Australia/Sydney',
]

export function buildCronExpression(frequency: ScheduleFrequency, time: string, daysOfWeek: number[], cronExpression: string, startDate: string): string {
  const [hours, minutes] = time.split(':')
  switch (frequency) {
    case 'once': {
      const [, month, day] = startDate.split('-')
      return `${minutes} ${hours} ${parseInt(day)} ${parseInt(month)} *`
    }
    case 'daily':
      return `${minutes} ${hours} * * *`
    case 'weekly': {
      // Sort a copy — `daysOfWeek` is React state; sorting it in place mutates
      // state and can desync the render.
      const days = daysOfWeek.length > 0 ? [...daysOfWeek].sort((a, b) => a - b).join(',') : '1'
      return `${minutes} ${hours} * * ${days}`
    }
    case 'cron':
      return cronExpression
  }
}

export function describeCron(frequency: ScheduleFrequency, time: string, timezone: string, daysOfWeek: number[], cronExpression: string, startDate: string): string {
  const tz = timezone.replace(/_/g, ' ')
  switch (frequency) {
    case 'once':
      return `Once on ${startDate} at ${time} ${tz}`
    case 'daily':
      return `Every day at ${time} ${tz}`
    case 'weekly': {
      // Copy before sorting — see buildCronExpression.
      const dayNames = [...daysOfWeek].sort((a, b) => a - b).map(d => DAYS_OF_WEEK.find(day => day.value === d)?.label).filter(Boolean).join(', ')
      return `Every ${dayNames || 'Monday'} at ${time} ${tz}`
    }
    case 'cron':
      return `Custom: ${cronExpression} (${tz})`
  }
}

export function parseTimeFromCron(cron: string): string {
  const parts = cron.split(/\s+/)
  if (parts.length >= 2) {
    return `${parts[1].padStart(2, '0')}:${parts[0].padStart(2, '0')}`
  }
  return '09:00'
}

/** Seed values for editing an existing schedule (Runs). Omit for a new one. */
export interface ScheduleFieldsInitial {
  frequency?: ScheduleFrequency
  cronExpression?: string
  timezone?: string
  startDate?: string
  endDate?: string
  daysOfWeek?: number[]
}

export function ScheduleFields({ initial, onChange }: {
  initial?: ScheduleFieldsInitial
  onChange: (payload: SchedulePayload | null) => void
}) {
  const userTz = useUserTimezone()
  const [frequency, setFrequency] = useState<ScheduleFrequency>(initial?.frequency || 'daily')
  const [time, setTime] = useState(initial?.cronExpression ? parseTimeFromCron(initial.cronExpression) : '09:00')
  const [timezone, setTimezone] = useState(initial?.timezone || 'America/New_York')
  // A saved start date is UTC midnight of the day picked, so its UTC date
  // is that day. A new schedule starts today in the viewer's profile
  // zone: today in UTC is already tomorrow on a US evening.
  const [startDate, setStartDate] = useState(
    initial?.startDate ? new Date(initial.startDate).toISOString().split('T')[0] : calendarDateInZone(new Date(), userTz),
  )
  const [endDate, setEndDate] = useState(initial?.endDate ? new Date(initial.endDate).toISOString().split('T')[0] : '')
  const [daysOfWeek, setDaysOfWeek] = useState<number[]>(initial?.daysOfWeek || [1, 2, 3, 4, 5])
  const [cronExpression, setCronExpression] = useState(
    initial?.frequency === 'cron' ? (initial.cronExpression || '0 9 * * 1-5') : '0 9 * * 1-5',
  )

  const frequencyId = useId()
  const daysId = useId()

  // Report the built payload up on mount and on every field change. `onChange`
  // must be stable (a setState setter) so this does not loop.
  // The shared time and date fields send '' until every part is typed. An
  // empty end date is allowed, so the end field also says when it is only
  // part-typed rather than empty.
  const [endUnfinished, setEndUnfinished] = useState(false)
  const unfinishedPart = startDate === '' ? 'start date'
    : frequency !== 'cron' && time === '' ? 'time'
    : endUnfinished ? 'end date'
    : null
  const unfinished = unfinishedPart !== null

  useEffect(() => {
    if (unfinished) {
      onChange(null)
      return
    }
    const cron = buildCronExpression(frequency, time, daysOfWeek, cronExpression, startDate)
    onChange({
      frequency,
      cronExpression: cron,
      timezone,
      startDate,
      endDate: endDate || undefined,
      daysOfWeek: frequency === 'weekly' ? daysOfWeek : undefined,
    })
  }, [unfinished, frequency, time, timezone, startDate, endDate, daysOfWeek, cronExpression, onChange])

  const preview = unfinished
    ? `Type every part of the ${unfinishedPart} to see when it runs.`
    : describeCron(frequency, time, timezone, daysOfWeek, cronExpression, startDate)

  return (
    <div className="space-y-4">
      {/* Frequency */}
      <div className="space-y-2">
        <span id={frequencyId} className="text-sm font-medium leading-none">Frequency</span>
        {/* One at a time: it reads as radio buttons, and the arrow keys move. */}
        <ToggleButtonGroup
          selectionMode="single"
          aria-labelledby={frequencyId}
          value={frequency}
          onChange={v => setFrequency(v as ScheduleFrequency)}
          className="grid grid-cols-4 gap-1"
        >
          {(['once', 'daily', 'weekly', 'cron'] as const).map(f => (
            <ToggleButton
              key={f}
              value={f}
              className="px-3 py-1.5 text-center text-xs rounded-md transition-colors bg-muted text-muted-foreground hover:bg-muted/80 data-[selected]:bg-primary data-[selected]:text-primary-foreground data-[selected]:hover:bg-primary"
            >
              {f === 'cron' ? 'Custom' : f.charAt(0).toUpperCase() + f.slice(1)}
            </ToggleButton>
          ))}
        </ToggleButtonGroup>
      </div>

      {/* Time (for once/daily/weekly) */}
      {frequency !== 'cron' && (
        <div className="flex gap-3">
          <div className="space-y-2 flex-1">
            <span className="text-sm font-medium leading-none">Time</span>
            <TimeField value={time} onChange={setTime} aria-label="Time" />
          </div>
          <div className="space-y-2 flex-1">
            <Select
              label="Timezone"
              options={COMMON_TIMEZONES.map(tz => ({ value: tz, label: tz.replace(/_/g, ' ') }))}
              value={timezone}
              onChange={v => setTimezone(v)}
              className="text-xs"
            />
          </div>
        </div>
      )}

      {/* Day of week (for weekly) */}
      {frequency === 'weekly' && (
        <div className="space-y-2">
          <span id={daysId} className="text-sm font-medium leading-none">Days</span>
          {/* Any number at once; each day says whether it is pressed. */}
          <ToggleButtonGroup
            selectionMode="multiple"
            aria-labelledby={daysId}
            value={daysOfWeek.map(String)}
            onChange={v => setDaysOfWeek(v.map(Number).sort((a, b) => a - b))}
            className="flex gap-1"
          >
            {DAYS_OF_WEEK.map(d => (
              <ToggleButton
                key={d.value}
                value={String(d.value)}
                className="flex w-9 h-9 items-center justify-center text-xs rounded-md transition-colors bg-muted text-muted-foreground hover:bg-muted/80 data-[selected]:bg-primary data-[selected]:text-primary-foreground data-[selected]:hover:bg-primary"
              >
                {d.label}
              </ToggleButton>
            ))}
          </ToggleButtonGroup>
        </div>
      )}

      {/* Custom cron */}
      {frequency === 'cron' && (
        <div className="space-y-2">
          <TextField
            label="Cron Expression"
            value={cronExpression}
            onChange={setCronExpression}
            placeholder="0 9 * * 1-5"
            className="font-mono text-sm"
          />
          <p className="text-[10px] text-muted-foreground">Format: minute hour day-of-month month day-of-week</p>
          <div className="space-y-2">
            <Select
              label="Timezone"
              options={COMMON_TIMEZONES.map(tz => ({ value: tz, label: tz.replace(/_/g, ' ') }))}
              value={timezone}
              onChange={v => setTimezone(v)}
              className="text-xs"
            />
          </div>
        </div>
      )}

      {/* Start / End dates */}
      <div className="flex gap-3">
        <div className="space-y-2 flex-1">
          <span className="text-sm font-medium leading-none">Start Date</span>
          <DateField value={startDate} onChange={setStartDate} aria-label="Start date" />
        </div>
        <div className="space-y-2 flex-1">
          <span className="text-sm font-medium leading-none">End Date <span className="text-muted-foreground font-normal">(optional)</span></span>
          <DateField value={endDate} onChange={setEndDate} onUnfinishedChange={setEndUnfinished} aria-label="End date" />
        </div>
      </div>

      {/* Preview */}
      <div className="flex items-center gap-2 p-3 bg-muted/30 rounded-md border">
        <Clock className="h-4 w-4 text-muted-foreground shrink-0" />
        <p className="text-sm">{preview}</p>
      </div>
    </div>
  )
}
