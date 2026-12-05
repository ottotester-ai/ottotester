/**
 * Regeneration diff service — pure function that compares a binding's
 * existing field mapping against a regenerated script's field shape
 * and emits a per-change entry with one of three severity levels.
 *
 * Pure: no I/O, no imports from the application or infrastructure
 * layer. Caller fetches the binding (`fieldMappings`), the Set
 * (`columns`), the previous script's field shape (`previousFields`),
 * and the regenerated script's field shape (`nextFields`) and hands
 * the four into `computeBindingDiff`. Returns the structured payload
 * the route layer stamps onto the binding's `pendingDiff` field.
 *
 * ── Severity contract (load-bearing) ──────────────────────────────
 *
 *   blocking
 *     A mapped script field now references a Set column that no longer
 *     exists. This is the only state where run-dispatch refuses. The
 *     operator must either remap to an existing column, add the
 *     missing column to the Set, or accept the field's removal.
 *
 *     Concretely: `fieldMappings[field] === <column-not-on-set>`. The
 *     field itself still exists in the regenerated script (otherwise
 *     this would be a `remove` informational instead).
 *
 *   warning
 *     The regenerated script introduces a NEW field that isn't mapped.
 *     Runs proceed (the script's literal value flows at runtime); the
 *     mapping gap is offered for operator resolution. Suggested
 *     column-name is the field name itself — matches the auto-create
 *     convention so accepting the suggestion lands the operator in
 *     the same shape a fresh first-generation would produce.
 *
 *   informational
 *     The previous script's field shape carried a name the regenerated
 *     script no longer references. The mapping is harmless but
 *     stale; cleanup is offered. Operator action is purely cosmetic.
 *
 * ── Kind contract (within a severity level) ───────────────────────
 *
 *   rename     The diff service does NOT auto-infer rename pairs
 *              from a regenerator's field-shape change (would require
 *              name-similarity heuristics that produce false positives
 *              on real script edits). v1 treats genuine renames as a
 *              paired (remove, add). The `rename` kind value IS used
 *              today as the discriminator for the blocking
 *              "remap-required" entry — a script field whose existing
 *              mapping points at a now-missing column. Operator-facing
 *              copy treats this as "remap this field to a live
 *              column," not "we detected a rename." A future change may
 *              add genuine rename inference by fusing adjacent
 *              add+remove pairs via selector-position match.
 *   add        New field in regenerated script; no mapping covers it.
 *   remove     Previous mapping references a field the regenerated
 *              script no longer consumes.
 *
 * ── Ordering (load-bearing) ───────────────────────────────────────
 *
 *   Within `entries`: blocking first, then warning, then informational.
 *   Within each severity: renames (none today), then adds, then removes.
 *   Within each (severity, kind): alphabetical by field name.
 *
 *   The renderer doesn't re-sort — the order it sees in the array IS
 *   the operator-facing order. A test in this directory locks the
 *   sort to catch a future regression.
 *
 * ── What this service does NOT do ─────────────────────────────────
 *
 *   - It does not mutate the binding. The caller (the auto-create /
 *     regeneration hook in `application/agents/`) writes the result
 *     onto `pendingDiff` via the repository's update path.
 *   - It does not decide whether to provision a Set or a Binding —
 *     those branch into the auto-create service. This is the
 *     "what changed?" answer only.
 *   - It does not emit cell-level diffs. v1 surfaces only field-
 *     shape diffs; if a Set's row values shifted under the operator,
 *     that's not regeneration's concern.
 */

import type { ITestDataSetColumn } from '@server/db/models/TestDataSet.js'
import type {
  IBindingDiffEntry,
  IBindingPendingDiff,
  BindingDiffSeverity,
  BindingDiffKind,
} from '@server/db/models/DataBinding.js'

export type {
  IBindingDiffEntry,
  IBindingPendingDiff,
  BindingDiffSeverity,
  BindingDiffKind,
}

/** Input shape for the diff service. Callers gather it from the
 * binding (`fieldMappings`), the bound Set (`columns`), and the
 * two field-shape snapshots. */
export interface BindingDiffInput {
  scriptId: string
  /** The pre-regeneration script's field names. */
  previousFieldNames: string[]
  /** The regenerated script's field names. */
  nextFieldNames: string[]
  /** Map<scriptFieldName, columnName> from the binding. */
  fieldMappings: Record<string, string>
  /** Columns currently on the bound Set. Used to detect "mapping
   * references a column that no longer exists" blocking entries. */
  columns: ITestDataSetColumn[]
}

/** Convenience sort key that materializes the severity ordering
 * once. The diff service consumes this; tests reference it to lock
 * the contract. */
export const SEVERITY_ORDER: Record<BindingDiffSeverity, number> = {
  blocking: 0,
  warning: 1,
  informational: 2,
}

export const KIND_ORDER: Record<BindingDiffKind, number> = {
  rename: 0,
  add: 1,
  remove: 2,
}

/** Compute the regeneration diff. Returns `null` when there is no
 * change (steady state — the regenerated script's field shape exactly
 * matches the previous one AND every mapped column still exists).
 *
 * `null` is the explicit "no pending changes" sentinel the caller
 * stamps onto `binding.pendingDiff` to clear any stale prior diff.
 *
 * Stamps `computedAt: new Date()` on the returned payload — the
 * persisted row's "regeneration timestamp" is exactly when this
 * function ran. The function IS otherwise deterministic on its
 * inputs (same inputs → same `entries` ordering and content); the
 * timestamp is the one externally-visible non-determinism, isolated
 * into a single Date construction so tests can mock if needed. */
export function computeBindingDiff(
  input: BindingDiffInput,
): IBindingPendingDiff | null {
  const prev = new Set(input.previousFieldNames)
  const next = new Set(input.nextFieldNames)
  const columnNames = new Set(input.columns.map((c) => c.name))

  const entries: IBindingDiffEntry[] = []

  // 1. Blocking — mapped script field points at a now-missing column.
  //    Walk the next-script fields (the ones a future run will read)
  //    and check the binding's mapping against the current Set.
  //    A field that isn't mapped at all is NOT blocking — it falls
  //    into the `add` warning branch below.
  for (const field of input.nextFieldNames) {
    const mapped = input.fieldMappings[field]
    if (!mapped) continue
    if (!columnNames.has(mapped)) {
      entries.push({
        field,
        kind: 'rename', // semantically a remap is needed; rendered as blocking
        severity: 'blocking',
        previousColumn: mapped,
        message:
          `Field "${field}" is mapped to column "${mapped}" but that ` +
          `column is no longer on the Set. Remap or restore the column ` +
          `before this test can run.`,
      })
    }
  }

  // 2. Warning — regenerated script adds a field the binding doesn't
  //    cover. Suggest a column name matching the field (the
  //    auto-create convention) so accepting the suggestion lands in
  //    the same shape a fresh first-generation would.
  for (const field of input.nextFieldNames) {
    if (prev.has(field)) continue // existed before, not an add
    if (input.fieldMappings[field]) continue // somehow already mapped — skip
    entries.push({
      field,
      kind: 'add',
      severity: 'warning',
      nextColumn: field,
      message:
        `Field "${field}" is new in the regenerated script. Add a ` +
        `column named "${field}" or map it to an existing column.`,
    })
  }

  // 3. Informational — previous-script field that the regenerated
  //    script no longer references. Surface only if the mapping
  //    points at SOMETHING (a previously unmapped field that the
  //    regeneration also doesn't reference is genuine cleanup and
  //    surfaces nothing).
  for (const field of input.previousFieldNames) {
    if (next.has(field)) continue // still there
    const mapped = input.fieldMappings[field]
    if (!mapped) continue
    entries.push({
      field,
      kind: 'remove',
      severity: 'informational',
      previousColumn: mapped,
      message:
        `Field "${field}" (mapped to column "${mapped}") is no longer ` +
        `referenced by the regenerated script. The mapping is harmless ` +
        `but can be cleaned up.`,
    })
  }

  if (entries.length === 0) return null

  // Sort by (severity, kind, field). The renderer relies on the
  // emitted order — see ordering contract above.
  entries.sort((a, b) => {
    const sevDelta = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]
    if (sevDelta !== 0) return sevDelta
    const kindDelta = KIND_ORDER[a.kind] - KIND_ORDER[b.kind]
    if (kindDelta !== 0) return kindDelta
    return a.field.localeCompare(b.field)
  })

  return {
    scriptId: input.scriptId,
    computedAt: new Date(),
    previousFieldNames: input.previousFieldNames.slice().sort(),
    nextFieldNames: input.nextFieldNames.slice().sort(),
    entries,
  }
}

/** Convenience: does the diff carry at least one blocking entry?
 * The run-dispatch path reads this single boolean rather than
 * iterating the entries array. */
export function hasBlockingEntries(diff: IBindingPendingDiff | null): boolean {
  if (!diff) return false
  return diff.entries.some((e) => e.severity === 'blocking')
}
