/**
 * The comparison setup panel on the Compare screen.
 *
 * Holds a *draft* selection (axis, the two buckets, optional suite
 * filter) and emits a complete `CompareSelection` via `onApply` only
 * when the draft is valid. The page commits that selection to the URL
 * — the URL, not this component, is the source of truth for what's
 * actually being compared. The page re-keys this component on the
 * committed selection, so the draft re-seeds after every Apply / nav.
 *
 * Date fields are `YYYY-MM-DD` (native date inputs); the page expands
 * them to full ISO instants when calling the API.
 */
import { useState, type ReactNode } from 'react'
import { Button, Card, CardContent, Combobox, Input } from '@/components/ui'
import { cn } from '@/lib/utils'
import type { ComparisonAxis } from '@/types'

/** The committed comparison selection — URL/draft form. Date fields
 * are `YYYY-MM-DD`; the page converts them to ISO for the API. */
export type CompareSelection =
  | { axis: 'release'; a: string; b: string; suiteId?: string }
  | {
      axis: 'date'
      aFrom: string
      aTo: string
      bFrom: string
      bTo: string
      suiteId?: string
    }

interface ComparisonControlsProps {
  releases: string[]
  releasesLoading: boolean
  suites: { id: string; name: string }[]
  /** Seeds the draft; the page re-keys on this so it stays in sync. */
  committed: CompareSelection | null
  onApply: (selection: CompareSelection) => void
}

export function ComparisonControls({
  releases,
  releasesLoading,
  suites,
  committed,
  onApply,
}: ComparisonControlsProps) {
  const [axis, setAxis] = useState<ComparisonAxis>(committed?.axis ?? 'release')
  const [relA, setRelA] = useState(committed?.axis === 'release' ? committed.a : '')
  const [relB, setRelB] = useState(committed?.axis === 'release' ? committed.b : '')
  const [aFrom, setAFrom] = useState(committed?.axis === 'date' ? committed.aFrom : '')
  const [aTo, setATo] = useState(committed?.axis === 'date' ? committed.aTo : '')
  const [bFrom, setBFrom] = useState(committed?.axis === 'date' ? committed.bFrom : '')
  const [bTo, setBTo] = useState(committed?.axis === 'date' ? committed.bTo : '')
  const [suiteId, setSuiteId] = useState(committed?.suiteId ?? '')

  // Per-axis validity.
  const sameRelease =
    relA.trim() !== '' && relA.trim() === relB.trim()
  const releaseValid =
    relA.trim() !== '' && relB.trim() !== '' && !sameRelease
  const datesFilled =
    aFrom !== '' && aTo !== '' && bFrom !== '' && bTo !== ''
  // Lexical compare is correct for `YYYY-MM-DD`.
  const dateOrderOk = aFrom <= aTo && bFrom <= bTo
  const dateValid = datesFilled && dateOrderOk
  const canApply = axis === 'release' ? releaseValid : dateValid

  function handleApply() {
    const suite = suiteId.trim() || undefined
    if (axis === 'release' && releaseValid) {
      onApply({
        axis: 'release',
        a: relA.trim(),
        b: relB.trim(),
        ...(suite ? { suiteId: suite } : {}),
      })
    } else if (axis === 'date' && dateValid) {
      onApply({
        axis: 'date',
        aFrom,
        aTo,
        bFrom,
        bTo,
        ...(suite ? { suiteId: suite } : {}),
      })
    }
  }

  return (
    <Card>
      <CardContent className="p-4 space-y-4">
        {/* Axis toggle */}
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium text-muted-foreground">
            Compare by
          </span>
          <div className="flex items-center gap-1">
            {(['release', 'date'] as const).map((opt) => (
              <button
                key={opt}
                type="button"
                aria-pressed={axis === opt}
                onClick={() => setAxis(opt)}
                className={cn(
                  'px-2.5 py-1 rounded-md text-xs transition-colors',
                  axis === opt
                    ? 'bg-primary text-primary-foreground'
                    : 'text-muted-foreground hover:bg-muted',
                )}
              >
                {opt === 'release' ? 'Release' : 'Date range'}
              </button>
            ))}
          </div>
        </div>

        {/* Bucket pickers */}
        {axis === 'release' ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label="Baseline (A)">
              <Combobox
                value={relA}
                onChange={setRelA}
                options={releases}
                placeholder={releasesLoading ? 'Loading releases…' : 'e.g. v2.2.0'}
              />
            </Field>
            <Field label="Compare to (B)">
              <Combobox
                value={relB}
                onChange={setRelB}
                options={releases}
                placeholder={releasesLoading ? 'Loading releases…' : 'e.g. v2.3.0'}
              />
            </Field>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label="Baseline (A)">
              <DateRange from={aFrom} to={aTo} onFrom={setAFrom} onTo={setATo} />
            </Field>
            <Field label="Compare to (B)">
              <DateRange from={bFrom} to={bTo} onFrom={setBFrom} onTo={setBTo} />
            </Field>
          </div>
        )}

        {/* Suite filter + apply */}
        <div className="flex flex-wrap items-end justify-between gap-3">
          <Field label="Suite filter (optional)">
            <select
              value={suiteId}
              onChange={(e) => setSuiteId(e.target.value)}
              className="h-9 rounded-md border bg-background px-3 text-sm"
            >
              <option value="">All suites</option>
              {suites.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </Field>
          <div className="flex items-center gap-3">
            {axis === 'release' && sameRelease && (
              <span className="text-xs text-destructive">
                Pick two different releases.
              </span>
            )}
            {axis === 'date' && datesFilled && !dateOrderOk && (
              <span className="text-xs text-destructive">
                Each window's start must be on or before its end.
              </span>
            )}
            <Button onClick={handleApply} disabled={!canApply}>
              Compare
            </Button>
          </div>
        </div>
      </CardContent>
    </Card>
  )
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <span className="block text-xs font-medium text-muted-foreground">
        {label}
      </span>
      {children}
    </div>
  )
}

function DateRange({
  from,
  to,
  onFrom,
  onTo,
}: {
  from: string
  to: string
  onFrom: (v: string) => void
  onTo: (v: string) => void
}) {
  return (
    <div className="flex items-center gap-1.5">
      <Input
        type="date"
        value={from}
        onChange={(e) => onFrom(e.target.value)}
        className="text-sm"
        aria-label="Window start"
      />
      <span className="text-xs text-muted-foreground">to</span>
      <Input
        type="date"
        value={to}
        onChange={(e) => onTo(e.target.value)}
        className="text-sm"
        aria-label="Window end"
      />
    </div>
  )
}
