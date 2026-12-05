/**
 * Per-assertion input-derivation classifier.
 *
 * After the generator emits a spec, walk the test case's planned
 * TypedAssertions and decide which carried a literal value that came
 * from input data the agent itself entered. For each match, derive
 * the per-assertion `generationContext.derivedFrom` metadata the
 * auditor uses to cross-check the assertion's emitted code against
 * the input variable.
 *
 * Pure function — no IO, no Mongoose. The caller (generator runtime)
 * persists the returned diff onto each TypedAssertion via
 * `testCaseRepo.updateMcpStepsGenerationContext`.
 *
 * Design choices:
 *
 *   - We only consider assertion kinds whose `value` is a literal
 *     string the page is expected to show: `text_equals`,
 *     `text_contains`, `value_equals`, and the value of a URL parameter
 *     (`url_param_equals`). A whole address (`url_equals`) is matched by
 *     its parts, decoded: a parameter's value or a path segment that is
 *     exactly an input value. An address holds a lot that isn't data, so
 *     a part of a word in it says nothing. `url_matches` is not matched:
 *     the planner writes a data value there only by mistake, and its
 *     `done` refuses one. Boolean kinds (`visible`, `enabled`, `checked`) and
 *     `count_equals` have no string value to attribute. `freeform`
 *     is intentionally skipped — its `text` is prose, not a literal.
 *
 *   - Verbatim substring match against the input row's column
 *     values. The issue calls this "echo-back": when the assertion
 *     value contains the input value verbatim, we attribute it.
 *     Numeric-arithmetic relationships (`quantity * unit-price`) are
 *     NOT classified here — they require a different signal (the
 *     LLM's own attestation or an arithmetic walker). 1A ships the
 *     simple, false-negative-leaning classifier; the auditor can
 *     still flag suspicious hardcoded literals on its own pass.
 *
 *   - Single-source attribution only. When two input columns
 *     contain the same string (rare, but possible — e.g. both
 *     `firstName` and `username` happen to be `'jdoe'`), we attribute
 *     to BOTH columns. The auditor reads `derivedFrom` as evidence,
 *     not as a unique pointer.
 */
import type {
  IMcpStep,
  TypedAssertion,
  TypedAssertionGenerationContext,
} from '@server/db/models/mcpStep.js'
import type { InputRowSnapshot } from '@server/domain/credentials/credentialsRepository.js'
import { urlPartsOf } from './urlChecks.js'

/** One position in the original mcpSteps array we want to patch. The
 * caller maps this back to a Mongo `$set` path
 * (`mcpSteps.${stepIndex}.expect.${assertionIndex}.generationContext`). */
export interface AssertionGenContextPatch {
  stepIndex: number
  assertionIndex: number
  generationContext: TypedAssertionGenerationContext
}

/** Assertion kinds whose `value` field is a literal user-visible string
 * worth scanning for input-derivation. Kept narrow: substring matches
 * on a numeric `count_equals` or a boolean would surface noise, not
 * provenance. See the file-level docstring for the rationale. */
const SCANNABLE_VALUE_KINDS: ReadonlySet<TypedAssertion['kind']> = new Set([
  'text_equals',
  'text_contains',
  'value_equals',
  'url_param_equals',
  'url_equals',
])

/** Compute per-assertion provenance for a test case's mcpSteps given
 * the input rows the generator consumed at generation time. Returns
 * one patch per assertion whose literal value verbatim-matches at
 * least one input column's value. Empty patches are NOT emitted —
 * absence of the field is the persisted "we have no provenance"
 * signal. */
export function deriveAssertionInputContext(
  mcpSteps: IMcpStep[],
  inputRows: InputRowSnapshot[],
): AssertionGenContextPatch[] {
  const patches: AssertionGenContextPatch[] = []
  if (inputRows.length === 0) return patches

  for (let stepIdx = 0; stepIdx < mcpSteps.length; stepIdx++) {
    const step = mcpSteps[stepIdx]
    const expects = step.expect ?? []
    for (let aIdx = 0; aIdx < expects.length; aIdx++) {
      const a = expects[aIdx]
      if (!SCANNABLE_VALUE_KINDS.has(a.kind)) continue

      // Cast narrows to the variants with a `value: string` field —
      // SCANNABLE_VALUE_KINDS guarantees this at runtime.
      const value = (a as { value: string }).value
      if (!value || typeof value !== 'string') continue

      const urlValues = a.kind === 'url_equals' ? new Set(urlPartsOf(value, 'address').map(p => p.value)) : undefined
      const derivedFrom: TypedAssertionGenerationContext['derivedFrom'] = []
      for (const row of inputRows) {
        for (const [columnOrName, columnValue] of Object.entries(row.valuesSnapshot)) {
          if (!columnValue || typeof columnValue !== 'string') continue
          // Verbatim substring — echo-back semantics. Two thresholds:
          //   - The column value is non-trivial (>= 2 chars) so we
          //     don't attribute every assertion containing the
          //     digit '5' to a column with `count = 5`.
          //   - The assertion value contains the column value as a
          //     substring (covers both exact echo `'jdoe'` and
          //     contains `'Welcome, jdoe!'`). A whole address is compared
          //     part by part instead.
          if (columnValue.length < 2) continue
          if (urlValues ? urlValues.has(columnValue) : value.includes(columnValue)) {
            derivedFrom.push({
              source: 'input',
              setId: row.setId,
              rowId: row.rowId,
              columnOrName,
              value: columnValue,
            })
          }
        }
      }

      if (derivedFrom.length > 0) {
        patches.push({
          stepIndex: stepIdx,
          assertionIndex: aIdx,
          generationContext: {
            observedValue: value,
            derivedFrom,
          },
        })
      }
    }
  }

  return patches
}
