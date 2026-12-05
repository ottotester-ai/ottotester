/**
 * BrowserStepLimitRow — "Time limit per browser action", shared by the
 * Create Tests and Resume Tests settings, the runs that plan or write.
 *
 * While OttoTester plans or writes tests it works the site one action at a
 * time: opening a page, a click, a short script. This is the longest one
 * action may take, stored as the template's `browserStepTimeout` in ms and
 * shown here in seconds. If one takes longer, the run stops.
 *
 * It may never be more than the time limit per test. The row says so under
 * the field, in the words `browserStepLimitProblem` gives, and the dialog
 * keeps Save and Run off while it does. Neither number is changed for the
 * operator: changing a field they didn't touch would be a surprise. The
 * template save checks the same rule, and the run start never uses more
 * than the per-test limit either.
 */
import { useId } from 'react'
import { Info } from 'lucide-react'
import {
  browserStepLimitProblem,
  DEFAULT_BROWSER_STEP_TIMEOUT_MS,
  effectiveBrowserStepTimeoutMs,
  MIN_BROWSER_STEP_TIMEOUT_MS,
  secondsInWords,
} from '@ottotester/shared-types'
import { Label, Input, Tooltip } from '@/components/ui'
import { cn } from '@/lib/utils'

const MIN_SEC = MIN_BROWSER_STEP_TIMEOUT_MS / 1000

/** The seconds a dialog opens with: the saved limit, or the default, and
 * never more than the time limit per test, the same value a run would use.
 * Settings saved before the limit existed open on a value they can save. */
export function openingBrowserStepSeconds(savedMs: number | null | undefined, perTestSeconds: number): number {
  return Math.round(effectiveBrowserStepTimeoutMs(savedMs, perTestSeconds * 1000) / 1000)
}

/** What is wrong with the two values, in the words shown under the field,
 * or null. A dialog keeps Save and Run off while this is set.
 *
 * Nothing is wrong under a per-test limit below the 10-second minimum: no
 * action limit could fit, so the dialog saves none of its own and the run
 * uses the per-test limit (`browserStepMsToSave`). A message there would
 * leave the operator nothing to change but the per-test limit. */
export function browserStepLimitError(seconds: number, perTestSeconds: number): string | null {
  if (perTestSeconds < MIN_SEC) return null
  return browserStepLimitProblem(seconds * 1000, perTestSeconds * 1000)
}

/**
 * The milliseconds a dialog sends for the field, or null to clear it.
 *
 * - It fits under the per-test limit: what the operator left there,
 *   floored at the minimum for a value typed and not yet left.
 * - The per-test limit is under the 10-second minimum, so nothing fits:
 *   cleared. A cleared limit means the default, never above the per-test
 *   limit, which is what a run uses for settings saved before the field
 *   existed. Leaving it out would keep a saved value the save then
 *   refuses, and sending the minimum would be refused too.
 * - Shown and above the per-test limit: sent as typed, but Save and Run
 *   are off then, so it never is.
 * - Hidden (Resume Tests with Generate off, where nothing uses it) and
 *   above the per-test limit: held at the per-test limit. The operator
 *   can't see it to fix it, and the save would otherwise be refused for a
 *   field they never saw.
 */
export function browserStepMsToSave(seconds: number, perTestSeconds: number, shown: boolean): number | null {
  const typed = Math.max(Math.round(seconds) || 0, MIN_SEC)
  if (typed <= perTestSeconds) return typed * 1000
  if (perTestSeconds < MIN_SEC) return null
  return (shown ? typed : perTestSeconds) * 1000
}

export function BrowserStepLimitRow({ value, perTestSeconds, onChange, align = 'end', className = 'space-y-1' }: {
  /** Seconds. */
  value: number
  /** The dialog's time limit per test, in seconds: the highest this may be. */
  perTestSeconds: number
  onChange: (next: number) => void
  /** Which way the info tooltip opens. Defaults to 'end' (opens left),
   * for the right column it sits in. */
  align?: 'start' | 'end'
  /** The wrapper's spacing, so the field lines up with the one beside it. */
  className?: string
}) {
  const id = useId()
  const problemId = useId()
  const problem = browserStepLimitError(value, perTestSeconds)
  // The floor, unless the per-test limit is below it: then the per-test
  // limit, which is what such a run uses.
  const floor = Math.min(MIN_SEC, perTestSeconds)
  return (
    <div className={className}>
      <div className="flex items-center gap-1.5">
        <Label htmlFor={id} className="text-xs">Time limit per browser action (sec)</Label>
        <Tooltip
          content={
            'While OttoTester plans or writes tests, it works your site one action at a time, like opening a page or clicking. ' +
            'This is the longest one action may take. If one takes longer, the run stops. ' +
            `It doesn't limit how long the AI takes to answer. Default: ${secondsInWords(DEFAULT_BROWSER_STEP_TIMEOUT_MS / 1000)}.`
          }
          triggerLabel="What is the time limit per browser action?"
          align={align}
        >
          <Info className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
        </Tooltip>
      </div>
      <Input
        id={id}
        type="number"
        min={floor}
        max={perTestSeconds}
        step={1}
        value={value}
        aria-invalid={problem ? true : undefined}
        aria-describedby={problem ? problemId : undefined}
        onChange={e => {
          // Any non-negative whole number while typing; the floor is
          // applied when the field is left, like the wait for each check.
          const parsed = parseInt(e.target.value, 10)
          onChange(Number.isFinite(parsed) && parsed >= 0 ? parsed : 0)
        }}
        onBlur={() => onChange(Math.max(value || 0, floor))}
        className={cn('w-28', problem && 'border-destructive')}
      />
      {problem && <p id={problemId} className="text-[11px] text-destructive">{problem}</p>}
    </div>
  )
}
