/**
 * parameterizePlannedValues — deterministic remediation for a planned
 * data value the generator left hardcoded inline.
 *
 * ## The problem it fixes
 *
 * When the planner declares a data field (e.g. `userRole = "ESS"`) and
 * that value also appears in a step's recorded locator
 * (`getByRole('option', { name: 'ESS' })`) or an assertion, the generator
 * faithfully echoes the literal. The contract gate
 * (`findLegacyTestDataViolations`) then rejects the spec — it wants the
 * value read as `data.<key>` — and the LLM retry loop burns its whole
 * budget failing to scrub a literal buried in a locator, producing NO
 * script.
 *
 * ## Why a swap, not more retries
 *
 * The gate already computes the exact value→key mapping (it's in the
 * failure message). So the fix is mechanical: rewrite each flagged quoted
 * literal to `data.<key>`. We do it deterministically instead of
 * re-prompting — the model can't reliably converge, and the mapping is
 * already known. Once the spec is clean the EXISTING post-gate
 * `autoCreateOrDiffTestData` materializes the Set + binding as it always
 * does; this module only produces the parameterized spec text.
 *
 * ## Why here, and why regex not AST
 *
 * Runs as a generator post-write transform BEFORE the gates (the slot
 * `ensureHelperImports` / `sanitizeGotoUrls` already occupy), so a
 * fixable hardcode is corrected on the current attempt — zero wasted
 * retries. The gate stays a pure validator; this is the remediation half.
 *
 * Detection reuses the gate's own `findPlannedValueHardcodes` + shared
 * `wholeValueLiterals` (validation.ts) so the swap set is EXACTLY what
 * the gate flags, and the two can't drift.
 *
 * ## Safety posture
 *
 * Every skip degrades to the current retry behavior — an un-swapped
 * hardcode leaves the gate red, which re-prompts as before. So the
 * transform never has to be complete, only never wrong. It declines
 * (returns null / leaves a literal) when:
 *   - the spec has no `const data = await readData(...)` binding (emitting
 *     `data.<key>` would reference an unbound identifier);
 *   - a value maps to more than one key (ambiguous — can't pick);
 *   - a key isn't identifier-safe (dot-access would be invalid);
 *   - the literal sits in a module specifier or an object-literal key
 *     position, where a bare expression can't stand in.
 *
 * Layer: `application/scriptProcessing/` — a pure spec-source transform,
 * sibling of the contract gate. No I/O, no domain imports beyond the
 * Mongoose-free `plannedDataField` type + key oracle.
 */
import { findPlannedValueHardcodes, wholeValueLiterals } from './validation.js'
import { isValidDataFieldKey, type IPlannedDataField } from '@server/db/models/plannedDataField.js'

/** Replace every string literal that is `value` with `replacement`,
 * except in the two positions where substituting a bare expression for a
 * string literal is invalid: a module specifier (`from '...'`,
 * `import('...')`, `require('...')`, `import '...'`) and an object-literal
 * key (`{ 'x': ... }`). Over-skipping is the safe direction — a skipped
 * literal is left for the gate to re-flag, never mis-rewritten. */
function swapValueInExpressionPositions(
  code: string,
  value: string,
  replacement: string,
): string {
  // From the last, so the ones before it stay where they are.
  return wholeValueLiterals(code, value).reduceRight((full, literal) => {
    // Module specifier: a string path can't become an identifier. Look
    // back a bounded window (NOT just the current line) so a specifier
    // split across newlines — `import(\n  '...'\n)` — is still caught: the
    // `\s` in the pattern spans the newline, and the `$` anchor means a
    // wider window can't introduce a false match (only the tokens
    // immediately before the literal can satisfy the anchor).
    const before = full.slice(Math.max(0, literal.start - 100), literal.start)
    if (/\b(?:from|import|require)\s*\(?\s*$/.test(before)) return full
    // Object-literal KEY (`{ 'x': ... }`). Anything immediately followed
    // by `:` is skipped conservatively — this also spares a ternary
    // then-branch (`cond ? 'x' : y`), an acceptable over-skip since the
    // fallback is simply "leave it for the retry".
    const after = full.slice(literal.end)
    if (/^\s*:/.test(after)) return full
    return full.slice(0, literal.start) + replacement + after
  }, code)
}

/**
 * Rewrite planned-data-value hardcodes in a generated spec to
 * `data.<key>` references. Returns the rewritten source, or `null` when
 * there is nothing safe to swap (the caller then leaves the spec as-is
 * and the contract gate / retry loop proceed unchanged). Pure — operates
 * on the emitted source string, no I/O.
 */
export function parameterizePlannedValues(
  scriptCode: string,
  plannedFields?: ReadonlyArray<IPlannedDataField>,
): string | null {
  // Precondition: the spec must already bind `data` from its OWN readData
  // call. Without that binding, `data.<key>` is an unbound identifier. The
  // "planned fields but never calls readData" case is left to the retry
  // loop (which is what teaches the model to add the call) — this swap
  // only fixes a spec that already reads its data but left a value
  // hardcoded (the case that surfaced this, where the gate reported ONLY
  // the hardcode).
  // Anchored to line-start (multiline) so a commented-out or in-string
  // `const data = await readData(` — which does NOT bind `data` at runtime
  // — can't be mistaken for a real binding (a `//`-prefixed line fails the
  // `^\s*const` anchor).
  if (!/^\s*const\s+data\s*=\s*await\s+readData\s*\(/m.test(scriptCode)) return null

  const hardcodes = findPlannedValueHardcodes(scriptCode, plannedFields)
  if (hardcodes.length === 0) return null

  // Group keys by value: a value that maps to more than one planned key is
  // ambiguous (we can't tell which key the literal meant), so skip that
  // value — the gate re-flags it and the model resolves it on retry —
  // while still rewriting every UNAMBIGUOUS value in the file.
  const keysByValue = new Map<string, Set<string>>()
  for (const { value, key } of hardcodes) {
    const set = keysByValue.get(value) ?? new Set<string>()
    set.add(key)
    keysByValue.set(value, set)
  }

  let out = scriptCode
  for (const [value, keys] of keysByValue) {
    if (keys.size !== 1) continue
    const key = [...keys][0]!
    // A key that isn't identifier-safe can't be dot-accessed; skip it (it
    // would already have failed provisioning upstream). Dot-access matches
    // the generator's own emitted `data.<key>` convention — no bracket form.
    if (!isValidDataFieldKey(key)) continue
    out = swapValueInExpressionPositions(out, value, `data.${key}`)
  }

  return out === scriptCode ? null : out
}
