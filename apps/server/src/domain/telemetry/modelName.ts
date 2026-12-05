/**
 * A model spec, as the pool names models.
 *
 * The engine stores `supplier:rest`. The pool wants `maker/name` plus a
 * boolean saying whether the name floats. Three things stand between
 * them, and each was found by testing the contract against real rows
 * rather than reading the schema.
 *
 * **A reseller namespaces, a maker does not.** `openrouter:z-ai/glm-4.7`
 * already carries its maker. `anthropic:claude-opus-4-6` does not,
 * because a supplier selling its own model has no reason to repeat
 * itself. So for a direct supplier the supplier IS the maker. Measured
 * on this repository: 60 distinct specs, 3 needed this.
 *
 * **A marked name is a moving target.** OpenRouter writes `~maker/name`
 * for "whatever is latest", and 189 generator executions here use one.
 * The marker is lifted into a boolean rather than kept in the value: a
 * vendor's notation inside a stored id means something downstream has to
 * branch on that character to know a row is a moving target, which is
 * the rule `CLAUDE.md` states and which this engine already paid for
 * once when a single aggregator's name reached 33 files.
 *
 * **The flag is decided AFTER the model, never before.** The receiver
 * refuses `model: null` with `modelFloats: true`, because there is no
 * model to float. A normalizer that read the marker first would carry a
 * stale `true` into an unattributed record and earn a 400 somebody would
 * have to work backwards from. So there is one return path and it
 * settles the model first.
 *
 * A `null` model is rare rather than routine, and an earlier version of
 * this comment had that wrong. Re-measured on 2026-09-09: of every run
 * scored since 2026-07-01, none lacks a model. The unattributed rows are
 * all from May 2026 and carry no execution rows at all, because they
 * predate the collection. The rule above stands anyway: it is about what
 * the receiver refuses, not about how often we would send it.
 *
 * Layer: `domain/`. It knows nothing about HTTP and nothing about which
 * suppliers exist: whether a supplier resells is passed in, because that
 * fact lives in `infrastructure/llm/` and domain code does not reach
 * there.
 */

/** What the pool stores about which model ran. */
export interface PoolModel {
  /** `maker/name`, or null when nothing could be attributed. */
  model: string | null
  /** Whether the name names a moving target. Never true when `model` is
   * null; the receiver refuses that pair outright. */
  modelFloats: boolean
}

/** The marker a reseller puts in front of a maker to mean "latest". */
const FLOATS_MARKER = '~'

/**
 * Turn a stored spec into what the pool wants.
 *
 * `spec` is `supplier:rest` as the engine records it, or null/undefined
 * when the score could not be attributed to any execution.
 *
 * `supplierResells` says whether that supplier sells models it did not
 * make. Passed in rather than looked up, because the adapter table that
 * knows lives in `infrastructure/llm/` and this is domain code.
 */
export function toPoolModel(
  spec: string | null | undefined,
  supplierResells: (supplier: string) => boolean,
): PoolModel {
  // Settle the model first. Every early return here is an unattributed
  // record, and the flag must be false on all of them.
  if (typeof spec !== 'string' || spec.trim() === '') {
    return { model: null, modelFloats: false }
  }

  const trimmed = spec.trim()
  const colon = trimmed.indexOf(':')
  if (colon <= 0 || colon === trimmed.length - 1) {
    // No supplier prefix, or nothing after it. The engine always writes
    // one, so this is a row we do not understand rather than a shape to
    // guess at, and guessing would put an unqualified name in a field
    // the receiver holds to a pattern.
    return { model: null, modelFloats: false }
  }

  const supplier = trimmed.slice(0, colon)
  let rest = trimmed.slice(colon + 1)

  // Only now, with a model in hand, does the marker mean anything.
  const floats = rest.startsWith(FLOATS_MARKER)
  if (floats) rest = rest.slice(FLOATS_MARKER.length)

  // A reseller's rest already carries the maker; a direct supplier's
  // does not, and the supplier is the maker.
  const model = supplierResells(supplier) ? rest : `${supplier}/${rest}`

  // A reseller that gave us nothing usable, such as `openrouter:~`, is
  // unattributed rather than a name with an empty half.
  if (!model.includes('/') || model.startsWith('/') || model.endsWith('/')) {
    return { model: null, modelFloats: false }
  }

  return { model, modelFloats: floats }
}
