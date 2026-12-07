/**
 * The comparison setup panel on the Compare screen.
 *
 * Holds a *draft* selection (axis, the two buckets, optional suite
 * filter) and emits a complete `CompareSelection` via `onApply` only
 * when the draft is valid. `compareBlocker` decides that, and its
 * reason is shown beside the button while Compare is off. The page
 * commits that selection to the URL — the URL, not this component, is the source of truth for what's
 * actually being compared. The page re-keys this component on the
 * committed selection, so the draft re-seeds after every Apply / nav.
 *
 * Date fields are `YYYY-MM-DD` (the shared `DateField`); the page expands
 * them to full ISO instants when calling the API.
 */
import { useState, type ReactNode } from 'react'
import { Button, Card, CardContent, Combobox, DateField, Select, ToggleButton, ToggleButtonGroup } from '@/components/ui'
import { cn } from '@/lib/utils'
import type { ComparisonAxis } from '@/types'
import { compareBlocker, SIDE_LABEL } from '../compareBlocker'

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

  const blocker = compareBlocker({ axis, relA, relB, aFrom, aTo, bFrom, bTo })
  const canApply = blocker === null

  function handleApply() {
    const suite = suiteId.trim() || undefined
    if (!canApply) return
    if (axis === 'release') {
      onApply({
        axis: 'release',
        a: relA.trim(),
        b: relB.trim(),
        ...(suite ? { suiteId: suite } : {}),
      })
    } else {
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
          <span id="compare-by-label" className="text-xs font-medium text-muted-foreground">
            Compare by
          </span>
          <ToggleButtonGroup
            selectionMode="single"
            aria-labelledby="compare-by-label"
            value={axis}
            onChange={(v) => setAxis(v as typeof axis)}
            className="flex items-center gap-1"
          >
            {(['release', 'date'] as const).map((opt) => (
              <ToggleButton
                key={opt}
                value={opt}
                className="px-2.5 py-1 rounded-md text-xs transition-colors text-muted-foreground hover:bg-muted data-[selected]:bg-primary data-[selected]:text-primary-foreground"
              >
                {opt === 'release' ? 'Release' : 'Date range'}
              </ToggleButton>
            ))}
          </ToggleButtonGroup>
        </div>

        {/* Bucket pickers */}
        {axis === 'release' ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label={SIDE_LABEL.a}>
              <Combobox
                value={relA}
                onChange={setRelA}
                options={releases}
                placeholder={releasesLoading ? 'Loading releases…' : 'e.g. v2.2.0'}
              />
            </Field>
            <Field label={SIDE_LABEL.b}>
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
            <Field label={SIDE_LABEL.a}>
              <DateRange side={SIDE_LABEL.a} from={aFrom} to={aTo} onFrom={setAFrom} onTo={setATo} />
            </Field>
            <Field label={SIDE_LABEL.b}>
              <DateRange side={SIDE_LABEL.b} from={bFrom} to={bTo} onFrom={setBFrom} onTo={setBTo} />
            </Field>
          </div>
        )}

        {/* Suite filter + apply */}
        <div className="flex flex-wrap items-end justify-between gap-3">
          <Field label="Suite filter (optional)">
            <Select
              aria-label="Suite filter (optional)"
              value={suiteId}
              onChange={(v) => setSuiteId(v)}
              options={[
                { value: '', label: 'All suites' },
                ...suites.map((s) => ({ value: s.id, label: s.name })),
                // A saved link can name a suite since deleted. Show it, so the
                // filter Apply sends is never hidden behind a blank picker.
                ...(suiteId && !suites.some((s) => s.id === suiteId)
                  ? [{ value: suiteId, label: 'Unavailable suite' }]
                  : []),
              ]}
              className="w-auto"
            />
          </Field>
          <div className="flex items-center gap-3">
            {blocker && (
              <span
                role="status"
                className={cn(
                  'text-xs max-w-sm text-right',
                  blocker.tone === 'wrong' ? 'text-destructive' : 'text-muted-foreground',
                )}
              >
                {blocker.message}
              </span>
            )}
            <Button onPress={handleApply} disabled={!canApply}>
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
  side,
  from,
  to,
  onFrom,
  onTo,
}: {
  side: string
  from: string
  to: string
  onFrom: (v: string) => void
  onTo: (v: string) => void
}) {
  return (
    <div className="flex items-center gap-1.5">
      <DateField value={from} onChange={onFrom} className="flex-1" aria-label={`${side} start`} />
      <span className="text-xs text-muted-foreground">to</span>
      <DateField value={to} onChange={onTo} className="flex-1" aria-label={`${side} end`} />
    </div>
  )
}
