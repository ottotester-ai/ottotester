/**
 * Per-step structured editor for `McpStep[]`.
 *
 * Replaces the legacy flat `<Textarea>` editors for `steps` (one line
 * per step) + `expectedResult` (single final assertion). Now
 * the canonical step shape is `McpStep[]` — each step carries its own
 * `perform` (action prose) and `expect[]` (per-step assertions).
 *
 * `expect` is now an array of typed assertion clauses
 * (`TypedAssertion`), not free text. Each clause has a `kind` selector
 * and a kind-specific value control: a boolean toggle for
 * visible/checked/enabled, a text input for the *_equals / contains /
 * url kinds, a number input for count_equals, and a free-text input
 * for the `freeform` escape hatch. Switching kind resets to that
 * kind's default-shaped clause.
 *
 * Number checks: `number_saved` keeps a number under a name and
 * `number_compare` compares a later number with it. A compare row picks
 * the name from a list of names saved in EARLIER steps, never typing it,
 * so it cannot be misspelled. The editor computes that list per step and
 * flags a compare whose name no earlier step saves. The full set of rules
 * is `findSavedNumberProblems` below, a mirror of the server's, which the
 * parent runs before it lets a save start.
 *
 * Buffered state semantics live in the parent (TestDetail.tsx): this
 * component is a controlled input, dispatching every change up via
 * `onChange`. The parent owns dirty detection and save batching.
 */
import { Plus, Trash2, X } from 'lucide-react'
import { Button, NumberField, Select, TextField } from '@/components/ui'
import type { McpStep, NumberCompareOp, NumberMeasure, TypedAssertion } from '@/types'

export interface McpStepsEditorProps {
  value: McpStep[]
  onChange: (next: McpStep[]) => void
  disabled?: boolean
}

/** All assertion kinds, in the order they appear in the kind dropdown. */
const ASSERTION_KINDS: TypedAssertion['kind'][] = [
  'visible',
  'checked',
  'enabled',
  'text_equals',
  'text_contains',
  'value_equals',
  'count_equals',
  'url_matches',
  'url_equals',
  'url_param_equals',
  'freeform',
  'number_saved',
  'number_compare',
]

/** Human-readable label for each kind, shown in the dropdown. */
const KIND_LABELS: Record<TypedAssertion['kind'], string> = {
  visible: 'is visible',
  checked: 'is checked',
  enabled: 'is enabled',
  text_equals: 'text equals',
  text_contains: 'text contains',
  value_equals: 'value equals',
  count_equals: 'count equals',
  url_matches: 'URL matches',
  url_equals: 'URL is exactly',
  url_param_equals: 'URL parameter is',
  freeform: 'freeform',
  number_saved: 'save a number',
  number_compare: 'compare a number',
}

/** How a number check reads its number, as the measure dropdown says it. */
const MEASURE_LABELS: Record<NumberMeasure, string> = {
  shown: 'number shown in it',
  elements: 'how many match',
}

/** The compare dropdown, in order. Same words `renderAssertion` uses. */
const COMPARE_OP_LABELS: Record<NumberCompareOp, string> = {
  greater_than: 'is more than',
  less_than: 'is less than',
  equals: 'equals',
  not_equals: 'does not equal',
}

/** A number some earlier step saves: the name as typed (trimmed) and the
 * 1-based step that saves it, for the "AND total (step 2)" option. */
interface SavedNumber {
  name: string
  step: number
}

/** Option values in the compare-with dropdown. Saved names are prefixed
 * so no name an operator types can collide with the fixed-number choice. */
const SAVED_OPTION_PREFIX = 'saved:'
const FIXED_NUMBER_OPTION = 'fixed'

/** A fresh clause of the given kind, with empty/default field values. */
function defaultAssertion(kind: TypedAssertion['kind']): TypedAssertion {
  switch (kind) {
    case 'visible':
    case 'checked':
    case 'enabled':
      return { kind, target: '', value: true }
    case 'text_equals':
    case 'text_contains':
    case 'value_equals':
      return { kind, target: '', value: '' }
    case 'count_equals':
      return { kind, target: '', value: 0 }
    case 'url_matches':
      return { kind, pattern: '' }
    case 'url_equals':
      return { kind, value: '' }
    case 'url_param_equals':
      return { kind, param: '', value: '' }
    case 'freeform':
      return { kind, text: '' }
    case 'number_saved':
      return { kind, target: '', measure: 'shown', name: '' }
    case 'number_compare':
      return { kind, target: '', measure: 'shown', op: 'greater_than', value: 0 }
  }
}

/** A compare clause pointed at a saved name or at a fixed number. Exactly
 * one of `against` and `value` survives, so the clause never holds both. */
function compareWith(
  a: Extract<TypedAssertion, { kind: 'number_compare' }>,
  pick: { against: string } | { value: number },
): TypedAssertion {
  const next = { ...a }
  delete next.against
  delete next.value
  return { ...next, ...pick }
}

/** For each step, the numbers saved in the steps BEFORE it. A compare may
 * only use those: a name saved in the same step or a later one does not
 * count. A repeated name keeps its first save, as the server's check
 * does. */
function savedNumbersBeforeEachStep(steps: McpStep[]): SavedNumber[][] {
  const before: SavedNumber[][] = []
  const saved: SavedNumber[] = []
  steps.forEach((step, i) => {
    before.push([...saved])
    for (const e of step.expect ?? []) {
      if (e.kind !== 'number_saved') continue
      const name = e.name.trim()
      if (name === '' || saved.some((s) => savedNumberKey(s.name) === savedNumberKey(name))) continue
      saved.push({ name, step: i + 1 })
    }
  })
  return before
}

/** Carry over `target` when switching between target-bearing kinds so
 * an operator changing "is visible" → "text contains" doesn't lose the
 * description they already typed. */
function changeKind(prev: TypedAssertion, kind: TypedAssertion['kind']): TypedAssertion {
  const next = defaultAssertion(kind)
  if ('target' in next && 'target' in prev) {
    next.target = prev.target
  }
  return next
}

const BOOL_KINDS = new Set<TypedAssertion['kind']>(['visible', 'checked', 'enabled'])
const TEXT_VALUE_KINDS = new Set<TypedAssertion['kind']>([
  'text_equals',
  'text_contains',
  'value_equals',
])

export function McpStepsEditor({ value, onChange, disabled }: McpStepsEditorProps) {
  const steps = value ?? []
  const savedBefore = savedNumbersBeforeEachStep(steps)

  function updateStep(i: number, patch: Partial<McpStep>) {
    onChange(steps.map((s, idx) => (idx === i ? { ...s, ...patch } : s)))
  }
  function updateExpect(stepIdx: number, expectIdx: number, next: TypedAssertion) {
    onChange(
      steps.map((s, idx) =>
        idx === stepIdx
          ? { ...s, expect: s.expect.map((e, ei) => (ei === expectIdx ? next : e)) }
          : s,
      ),
    )
  }
  function addExpect(stepIdx: number) {
    onChange(
      steps.map((s, idx) =>
        idx === stepIdx ? { ...s, expect: [...s.expect, defaultAssertion('visible')] } : s,
      ),
    )
  }
  function removeExpect(stepIdx: number, expectIdx: number) {
    onChange(
      steps.map((s, idx) =>
        idx === stepIdx ? { ...s, expect: s.expect.filter((_, ei) => ei !== expectIdx) } : s,
      ),
    )
  }
  function addStep() {
    onChange([...steps, { perform: '', expect: [] }])
  }
  function removeStep(i: number) {
    onChange(steps.filter((_, idx) => idx !== i))
  }

  if (steps.length === 0) {
    return (
      <div className="space-y-2">
        <p className="text-sm text-muted-foreground italic">No steps yet.</p>
        <Button variant="outline" size="sm" onClick={addStep} disabled={disabled}>
          <Plus className="h-3 w-3 mr-1" /> Add step
        </Button>
      </div>
    )
  }

  return (
    <div className="space-y-3">
      {steps.map((step, i) => (
        <div key={i} className="border rounded-md p-3 space-y-2 bg-muted/10">
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-muted-foreground">Step {i + 1}</span>
            <div className="flex-1" />
            <Button
              variant="ghost"
              size="icon-sm"
              title="Remove step"
              onClick={() => removeStep(i)}
              disabled={disabled}
            >
              <Trash2 className="h-3 w-3" />
            </Button>
          </div>
          <TextField
            multiline
            label="Action"
            labelClassName="text-[10px] uppercase tracking-wider text-muted-foreground"
            value={step.perform ?? ''}
            onChange={(perform) => updateStep(i, { perform })}
            rows={2}
            className="text-sm"
            placeholder="What this step does (e.g. 'Click the Search button')"
            disabled={disabled}
          />
          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-medium uppercase leading-none tracking-wider text-muted-foreground">Expected outcomes</span>
              <Button
                variant="ghost"
                size="sm"
                className="h-6 text-xs"
                onClick={() => addExpect(i)}
                disabled={disabled}
              >
                <Plus className="h-3 w-3 mr-0.5" /> Add expect
              </Button>
            </div>
            {step.expect.length === 0 ? (
              <p className="text-xs text-muted-foreground italic">
                No assertions for this step (the step still runs; absence of expects means we don't verify state at this point).
              </p>
            ) : (
              <div className="space-y-1.5">
                {step.expect.map((assertion, ei) => (
                  <AssertionRow
                    key={ei}
                    assertion={assertion}
                    savedEarlier={savedBefore[i]}
                    disabled={disabled}
                    onChange={(next) => updateExpect(i, ei, next)}
                    onRemove={() => removeExpect(i, ei)}
                  />
                ))}
              </div>
            )}
          </div>
        </div>
      ))}
      <Button variant="outline" size="sm" onClick={addStep} disabled={disabled}>
        <Plus className="h-3 w-3 mr-1" /> Add step
      </Button>
    </div>
  )
}

interface AssertionRowProps {
  assertion: TypedAssertion
  /** Numbers saved in earlier steps of this test, which a compare row
   * offers in its compare-with dropdown. */
  savedEarlier: SavedNumber[]
  disabled?: boolean
  onChange: (next: TypedAssertion) => void
  onRemove: () => void
}

/** One typed-assertion clause: a kind dropdown, the kind-specific
 * fields (target + value / pattern / text), and a remove button. */
function AssertionRow({ assertion, savedEarlier, disabled, onChange, onRemove }: AssertionRowProps) {
  const isNumberKind = assertion.kind === 'number_saved' || assertion.kind === 'number_compare'
  // A compare whose name no earlier step saves: the dropdown keeps showing
  // the name, marked as not saved, and a line under the row says why.
  const missingName =
    assertion.kind === 'number_compare' &&
    assertion.against !== undefined &&
    !savedEarlier.some((s) => savedNumberKey(s.name) === savedNumberKey(assertion.against ?? ''))
      ? assertion.against.trim()
      : null
  return (
    <div className="flex flex-wrap items-center gap-1 rounded border bg-background p-1.5">
      <Select
        value={assertion.kind}
        onChange={(v) => onChange(changeKind(assertion, v as TypedAssertion['kind']))}
        disabled={disabled}
        className="h-7 w-auto px-1 text-xs shadow-none"
        aria-label="Assertion kind"
        options={ASSERTION_KINDS.map((k) => ({ value: k, label: KIND_LABELS[k] }))}
      />

      {'target' in assertion && (
        <TextField
          value={assertion.target}
          onChange={(target) => onChange({ ...assertion, target })}
          placeholder={
            isNumberKind ? "Target (e.g. 'the results total')" : "Target (e.g. 'the search-results heading')"
          }
          aria-label="Target"
          className="h-7 text-sm"
          fieldClassName="flex-1 min-w-[12rem]"
          disabled={disabled}
        />
      )}

      {(assertion.kind === 'number_saved' || assertion.kind === 'number_compare') && (
        <Select
          value={assertion.measure}
          onChange={(v) => onChange({ ...assertion, measure: v as NumberMeasure })}
          disabled={disabled}
          className="h-7 w-auto px-1 text-xs shadow-none"
          aria-label="Which number"
          options={(Object.keys(MEASURE_LABELS) as NumberMeasure[]).map((m) => ({ value: m, label: MEASURE_LABELS[m] }))}
        />
      )}

      {assertion.kind === 'number_saved' && (
        <>
          <span className="px-0.5 text-xs text-muted-foreground">as</span>
          <TextField
            value={assertion.name}
            onChange={(name) => onChange({ ...assertion, name })}
            placeholder="Name (e.g. 'AND total')"
            className="h-7 text-sm"
            fieldClassName="w-32"
            aria-label="Saved number name"
            disabled={disabled}
          />
        </>
      )}

      {assertion.kind === 'number_compare' && (
        <>
          <Select
            value={assertion.op}
            onChange={(v) => onChange({ ...assertion, op: v as NumberCompareOp })}
            disabled={disabled}
            className="h-7 w-auto px-1 text-xs shadow-none"
            aria-label="How to compare"
            options={(Object.keys(COMPARE_OP_LABELS) as NumberCompareOp[]).map((op) => ({ value: op, label: COMPARE_OP_LABELS[op] }))}
          />
          <Select
            value={
              assertion.against === undefined
                ? FIXED_NUMBER_OPTION
                : SAVED_OPTION_PREFIX +
                  (savedEarlier.find((s) => savedNumberKey(s.name) === savedNumberKey(assertion.against ?? ''))
                    ?.name ?? assertion.against)
            }
            onChange={(v) =>
              onChange(
                v === FIXED_NUMBER_OPTION
                  ? compareWith(assertion, { value: assertion.value ?? 0 })
                  : compareWith(assertion, { against: v.slice(SAVED_OPTION_PREFIX.length) }),
              )
            }
            disabled={disabled}
            className={`h-7 w-auto px-1 text-xs shadow-none ${
              missingName !== null ? 'border-destructive text-destructive' : ''
            }`}
            aria-label="Compare with"
            options={[
              ...savedEarlier.map((s) => ({ value: SAVED_OPTION_PREFIX + s.name, label: `${s.name} (step ${s.step})` })),
              ...(missingName !== null
                ? [{ value: SAVED_OPTION_PREFIX + assertion.against, label: `${missingName} (not saved)` }]
                : []),
              ...(savedEarlier.length > 0 || missingName !== null
                ? [{ value: '', label: '──────────', disabled: true }]
                : []),
              { value: FIXED_NUMBER_OPTION, label: 'a fixed number…' },
            ]}
          />
          {assertion.against === undefined && (
            <NumberField
              value={assertion.value ?? 0}
              // Reported when the box is left or Enter is pressed; empty
              // counts as 0, as before.
              onChange={(n) => onChange(compareWith(assertion, { value: n ?? 0 }))}
              className="h-7 text-sm"
              fieldClassName="w-24"
              aria-label="Fixed number"
              // Save waits on this value, so report it as it is typed.
              reportWhileTyping
              disabled={disabled}
            />
          )}
        </>
      )}

      {BOOL_KINDS.has(assertion.kind) && 'value' in assertion && (
        <Select
          value={String(assertion.value)}
          onChange={(v) =>
            onChange({ ...assertion, value: v === 'true' } as TypedAssertion)
          }
          disabled={disabled}
          className="h-7 w-auto px-1 text-xs shadow-none"
          aria-label="Expected value"
          options={[{ value: 'true', label: 'true' }, { value: 'false', label: 'false' }]}
        />
      )}

      {TEXT_VALUE_KINDS.has(assertion.kind) && 'value' in assertion && (
        <TextField
          value={String(assertion.value)}
          onChange={(value) => onChange({ ...assertion, value } as TypedAssertion)}
          placeholder="Expected text"
          aria-label="Expected text"
          className="h-7 text-sm"
          fieldClassName="flex-1 min-w-[8rem]"
          disabled={disabled}
        />
      )}

      {assertion.kind === 'count_equals' && (
        <NumberField
          value={assertion.value}
          // Reported when the box is left or Enter is pressed; never below
          // 0, and empty counts as 0, as before.
          onChange={(n) => onChange({ ...assertion, value: Math.max(0, n || 0) })}
          aria-label="Expected count"
          reportWhileTyping
          className="h-7 text-sm"
          fieldClassName="w-20"
          disabled={disabled}
        />
      )}

      {assertion.kind === 'url_matches' && (
        <TextField
          value={assertion.pattern}
          onChange={(pattern) => onChange({ ...assertion, pattern })}
          placeholder="URL substring or pattern"
          aria-label="URL pattern"
          className="h-7 text-sm"
          fieldClassName="flex-1 min-w-[10rem]"
          disabled={disabled}
        />
      )}

      {assertion.kind === 'url_equals' && (
        <TextField
          value={assertion.value}
          onChange={(value) => onChange({ ...assertion, value })}
          placeholder="Whole URL or path (e.g. ‘/search’)"
          className="h-7 text-sm"
          fieldClassName="flex-1 min-w-[10rem]"
          aria-label="Whole URL"
          disabled={disabled}
        />
      )}

      {assertion.kind === 'url_param_equals' && (
        <>
          <TextField
            value={assertion.param}
            onChange={(param) => onChange({ ...assertion, param })}
            placeholder="Parameter (e.g. ‘query’)"
            className="h-7 text-sm"
            fieldClassName="w-48"
            aria-label="URL parameter name"
            disabled={disabled}
          />
          <span className="px-0.5 text-xs text-muted-foreground">is</span>
          <TextField
            value={assertion.value}
            onChange={(value) => onChange({ ...assertion, value })}
            placeholder="Exact value"
            className="h-7 text-sm"
            fieldClassName="flex-1 min-w-[10rem]"
            aria-label="URL parameter value"
            disabled={disabled}
          />
        </>
      )}

      {assertion.kind === 'freeform' && (
        <TextField
          value={assertion.text}
          onChange={(text) => onChange({ ...assertion, text })}
          placeholder="Free-text assertion"
          aria-label="Free-text assertion"
          className="h-7 text-sm"
          fieldClassName="flex-1 min-w-[12rem]"
          disabled={disabled}
        />
      )}

      <Button
        variant="ghost"
        size="icon-sm"
        title="Remove expect"
        onClick={onRemove}
        disabled={disabled}
      >
        <X className="h-3 w-3" />
      </Button>

      {missingName !== null && (
        <p className="basis-full px-0.5 pt-0.5 text-xs text-destructive">
          No earlier step saves a number called "{missingName}". Pick another, or add a step that saves it.
        </p>
      )}
    </div>
  )
}

/** Canonical key order for serializing a `TypedAssertion`. Passed as the
 * `JSON.stringify` replacer so the output is independent of property
 * insertion order — two structurally-equal clauses then compare equal.
 * Mirrors `ASSERTION_CANONICAL_KEYS` in the server's `mcpStep.ts` (the
 * frontend cannot import server modules). */
const ASSERTION_KEY_ORDER = ['kind', 'pattern', 'param', 'target', 'text', 'value', 'measure', 'name', 'op', 'against']

/** Deep equality check for two McpStep[] arrays. Used by the parent
 * (TestDetail) for dirty detection — typed assertions are compared
 * structurally via canonical (key-order-independent) JSON; a direct
 * walk of the rest is cheap and unambiguous. */
export function mcpStepsEqual(a: McpStep[], b: McpStep[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]
    const y = b[i]
    if ((x.perform ?? '') !== (y.perform ?? '')) return false
    const xe = x.expect ?? []
    const ye = y.expect ?? []
    if (xe.length !== ye.length) return false
    for (let j = 0; j < xe.length; j++) {
      if (JSON.stringify(xe[j], ASSERTION_KEY_ORDER) !== JSON.stringify(ye[j], ASSERTION_KEY_ORDER)) return false
    }
  }
  return true
}

/** The key a saved-number name is matched by: trimmed, ignoring capitals.
 * Mirror of the server's `savedNumberKey` in `mcpStep.ts` (the frontend
 * cannot import server modules). */
export function savedNumberKey(name: string): string {
  return name.trim().toLowerCase()
}

/**
 * Every rule a test's number checks must keep that one clause cannot
 * check alone, one plain sentence per problem. Empty when the test is
 * fine. Mirror of the server's `findSavedNumberProblems` in `mcpStep.ts`,
 * with the same messages word for word: the parent shows the first one
 * before a save starts, and the server refuses the save with the same
 * sentence if this check is ever skipped. Keep the two in step.
 */
export function findSavedNumberProblems(steps: unknown): string[] {
  if (!Array.isArray(steps)) return []
  const problems: string[] = []
  const savedAt = new Map<string, { step: number; name: string }>()
  steps.forEach((step: { expect?: unknown } | null | undefined, i) => {
    const n = i + 1
    const clauses = (Array.isArray(step?.expect) ? step.expect : []) as ReadonlyArray<Record<string, unknown> | null>
    // A comparison may only use names saved in an EARLIER step, so the
    // names this step saves join the map after its comparisons are read.
    const savedHere: Array<{ key: string; name: string }> = []
    for (const c of clauses) {
      if (c?.kind === 'number_compare') {
        // A field that is there counts as there, even blank (see the server).
        const hasAgainst = c.against !== undefined && c.against !== null
        const hasValue = c.value !== undefined && c.value !== null
        if (hasAgainst === hasValue) {
          problems.push(`Step ${n} has a number comparison that needs either a saved number or a fixed number, not both.`)
        } else if (hasAgainst && (typeof c.against !== 'string' || c.against.trim() === '')) {
          problems.push(`Step ${n} compares with a saved number but does not say which one.`)
        } else if (hasAgainst && !savedAt.has(savedNumberKey(c.against as string))) {
          problems.push(`Step ${n} compares with "${String(c.against).trim()}", but no earlier step saves a number by that name.`)
        } else if (hasValue && (typeof c.value !== 'number' || !Number.isFinite(c.value))) {
          problems.push(`Step ${n} compares with a fixed number that is not a number.`)
        }
      } else if (c?.kind === 'number_saved') {
        const name = typeof c.name === 'string' ? c.name.trim() : ''
        if (name === '') {
          problems.push(`Step ${n} saves a number without a name.`)
          continue
        }
        const key = savedNumberKey(name)
        const earlier = savedAt.get(key) ?? savedHere.find((s) => s.key === key)
        if (earlier) {
          const where = 'step' in earlier ? `step ${earlier.step}` : 'this step'
          problems.push(`Step ${n} saves a number called "${name}", but ${where} already saves one by that name.`)
          continue
        }
        savedHere.push({ key, name })
      }
    }
    for (const s of savedHere) savedAt.set(s.key, { step: n, name: s.name })
  })
  return problems
}
