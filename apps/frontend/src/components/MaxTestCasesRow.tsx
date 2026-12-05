/**
 * MaxTestCasesRow — the "Max test cases" control shared by the Create Tests
 * and Resume Tests dialogs, with the hook that keeps its number inside the
 * per-run ceiling.
 *
 * Lifted out of the Create dialog unchanged when the Resume dialog needed
 * the same field, so the label, the clamp and the "Capped at" line cannot
 * drift between the two. A sibling of `BetweenTestsPauseRow`, which is
 * shared the same way.
 *
 * The ceiling comes from the server (`useMaxTestCasesPerRun`) and is not
 * known at first render. Both pieces cope with that: the row shows no
 * "Capped at" line until it arrives, and the hook trims, or seeds, the
 * number once it does. The server clamps whatever it is sent regardless.
 */
import { useEffect, useState } from 'react'
import { Label, Input } from '@/components/ui'
import { useMaxTestCasesPerRun } from '@/hooks/useRunLimits'

export interface MaxTestCases {
  /** The number on screen. `null` means none yet: a new Resume template
   * waiting for the ceiling, which then becomes its starting value. */
  value: number | null
  setValue: (next: number) => void
  /** The ceiling in force, or null until the server says. */
  ceiling: number | null
}

/**
 * Hold the field's number and keep it at or under the ceiling.
 *
 * When the ceiling arrives, a number above it drops to it, and a number at
 * or below it is kept. A `null` start is replaced by the ceiling then,
 * because nothing has been typed; typing always leaves a number, so a
 * value someone chose is never overwritten by the ceiling.
 */
export function useMaxTestCases(initial: number | null): MaxTestCases {
  const ceiling = useMaxTestCasesPerRun()
  const [value, setValue] = useState<number | null>(initial)

  useEffect(() => {
    if (ceiling === null) return
    setValue(prev => (prev === null ? ceiling : Math.min(prev, ceiling)))
  }, [ceiling])

  return { value, setValue, ceiling }
}

/**
 * A dialog's settings with Max test cases trimmed to the ceiling, the way
 * `useMaxTestCases` trims the field once the ceiling arrives.
 *
 * The launch footer compares what is on screen with how the dialog opened.
 * The opening values were taken before the ceiling was known, so both
 * sides go through this first: the trim is not a change anyone made.
 */
export function trimToCeiling<T extends Record<string, unknown>>(settings: T, ceiling: number | null): T {
  const n = settings.maxTestCases
  if (ceiling === null || typeof n !== 'number' || n <= ceiling) return settings
  return { ...settings, maxTestCases: ceiling }
}

export function MaxTestCasesRow({ value, onChange, ceiling, hint }: {
  value: number | null
  onChange: (next: number) => void
  ceiling: number | null
  /** One plain line under the field, for a dialog that needs to say what
   * the number means there. */
  hint?: string
}) {
  return (
    <div className="space-y-1">
      <Label className="text-xs">Max test cases</Label>
      <Input
        type="number"
        min={1}
        {...(ceiling !== null ? { max: ceiling } : {})}
        value={value ?? ''}
        onChange={e => {
          // parseInt returns NaN on empty or garbage and "1.9" becomes 1.
          // Fall back to 1 rather than keep a non-finite value, then clamp
          // on both sides so the server's lower and upper bounds never trip.
          const parsed = parseInt(e.target.value, 10)
          const safe = Number.isFinite(parsed) ? parsed : 1
          const floored = Math.max(safe, 1)
          onChange(ceiling === null ? floored : Math.min(floored, ceiling))
        }}
        className="w-24"
      />
      {ceiling !== null && (
        <p className="text-[10px] text-muted-foreground">Capped at {ceiling}.</p>
      )}
      {hint && <p className="text-[10px] text-muted-foreground">{hint}</p>}
    </div>
  )
}
