/**
 * stateId — the canonical identifier for app-state preconditions.
 * Format: `<entity>:<state>` (e.g., 'order:paid',
 * 'newsletter:subscribed'). Validated by isValidStateId, parsed
 * by parseStateId, composed by formatStateId.
 *
 * ─────────────────────────────────────────────────────────────
 *  NOTE TO FUTURE MAINTAINER (and to my future self)
 * ─────────────────────────────────────────────────────────────
 *
 * This module is a deliberate punt. If we were designing the
 * state model from scratch today with no migration cost, we
 * would NOT pack `entity` and `state` into a colon-separated
 * string. We would have:
 *
 *   - separate `entity` and `state` fields on TestCase
 *   - a per-variant `StateMachine` registry enforcing valid
 *     entity/state pairs
 *   - explicit transition edges + transition intent metadata
 *
 * The single-field shape is here because:
 *
 *   1. Doing the richer model up front would have ballooned
 *      the change from one schema field to a new collection +
 *      registry + UI surface + planner-prompt rework + migration
 *      scaffolding. We punted.
 *
 *   2. None of the foreseeable future metadata (setup strategy,
 *      consumed-by action, transition intent, state-machine
 *      registry, indexable entity queries) actually belongs on
 *      the IDENTIFIER. They belong on surrounding fields and
 *      tables.
 *
 *   3. The single load-bearing invariant that makes this safe:
 *      `parseStateId` is the ONLY place that splits a stateId
 *      string. CI-enforced (see scripts/check-stateid-discipline).
 *      As long as that holds, denormalizing entity + state into
 *      separately-stored fields is a single-file change here,
 *      not a 30-call-site sweep.
 *
 * ─────────────────────────────────────────────────────────────
 *  WHEN TO REVISIT
 * ─────────────────────────────────────────────────────────────
 *
 *   - A query joins on entity alone in a hot path. Today
 *     parseStateId-then-filter is fine; if you reach for an
 *     indexed Mongo path, that's the signal to denormalize.
 *
 *   - Operator UX needs entity-aware autocomplete / validation
 *     that a regex can't express.
 *
 *   - State-machine reasoning (transitions, valid next states)
 *     becomes load-bearing in the planner or auditor.
 *
 *   - Compound state ("subscribed AND has-recent-activity")
 *     becomes a real need that multiple `stateRequires` entries
 *     can't express cleanly.
 *
 * ─────────────────────────────────────────────────────────────
 *  THE MIGRATION (when one of those triggers fires)
 * ─────────────────────────────────────────────────────────────
 *
 *   1. Add optional `stateEntity` + `stateName` fields to
 *      ITestCase. Make them indexable.
 *
 *   2. Update writes (TestCase repo + planner persistence) to
 *      populate them via parseStateId at persistence time. This
 *      is the only path that needs to know about both shapes.
 *
 *   3. Backfill existing rows with a one-time migration: for
 *      each fixture with stateId, parseStateId and set the new
 *      fields. Idempotent.
 *
 *   4. Update parseStateId to prefer the denormalized fields
 *      when available (pass the TestCase row in), fall back to
 *      string parsing for transitional rows. Eventually drop
 *      the string-parsing fallback once every row is migrated.
 *
 *   5. Add Mongo indexes on `stateEntity` / `stateName` as the
 *      query patterns demand.
 *
 *   6. If state-machine validation is the trigger: introduce a
 *      `StateMachine` collection per variant; validate writes
 *      against it. This is additive — stateId continues to
 *      work; the validator just enforces stronger invariants.
 *
 * The grep gate (scripts/check-stateid-discipline.mjs) blocks
 * any new `stateId.split` outside this module. That gate is
 * what makes the migration above a one-file change instead of
 * a sweep. Don't remove it until you've finished step 4.
 */

const STATE_ID_PATTERN = /^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*$/

/** Type guard for the `entity:state` shape. Cheap; safe to call
 * on every write. Returns `false` for `null`, `undefined`, empty
 * string, or any string violating the pattern. */
export function isValidStateId(value: unknown): value is string {
  return typeof value === 'string' && STATE_ID_PATTERN.test(value)
}

/** Parse a stateId into its components. Throws on invalid input —
 * callers should `isValidStateId` first if the value might be
 * untrusted. The Mongoose schema validator guarantees persisted
 * values are valid, so reads from the DB can call this directly.
 *
 * The grep gate enforces this is the ONLY string-splitter call
 * site for stateId. See module docstring. */
export function parseStateId(stateId: string): { entity: string; state: string } {
  if (!isValidStateId(stateId)) {
    throw new Error(
      `Invalid stateId: ${JSON.stringify(stateId)} (expected '<entity>:<state>' with lowercase, alphanumeric + hyphens)`,
    )
  }
  // The regex guarantees exactly one colon and both sides non-empty,
  // so the split is total. Declared `as [string, string]` to keep
  // the tuple type tight; the regex check above is the safety net.
  const [entity, state] = stateId.split(':') as [string, string]
  return { entity, state }
}

/** Inverse of parseStateId — compose a stateId from parts.
 * Validates the resulting string so callers can't smuggle in
 * a malformed value by constructing parts ad hoc. */
export function formatStateId(parts: { entity: string; state: string }): string {
  const candidate = `${parts.entity}:${parts.state}`
  if (!isValidStateId(candidate)) {
    throw new Error(
      `Invalid stateId parts: ${JSON.stringify(parts)} (would produce ${JSON.stringify(candidate)}, expected '<entity>:<state>')`,
    )
  }
  return candidate
}

/** Whole words that start with a vowel letter but not a vowel sound, so
 * they take "a": a user, a unit, a url, a European office. Whole words, not
 * prefixes: a prefix such as `uni` would also catch "an uninsured patient". */
const A_WORDS = new Set([
  'one', 'once', 'euro', 'european',
  'unit', 'units', 'unique', 'union', 'uniform', 'universal', 'university',
  'url', 'usb', 'user', 'users', 'usual', 'utility',
])
/** Whole words that start with a silent "h", so they take "an": an hour,
 * an honest answer, an heir. */
const AN_WORDS = new Set(['hour', 'hours', 'honest', 'honor', 'honour', 'heir'])

/** Say a label in plain words, for a screen: `employee:active` reads
 * "an active employee", `leave-request:pending` reads "a pending leave
 * request". `exists` is left out, since "an employee" already says it.
 * Hyphens become spaces. A malformed label gives `undefined` instead of
 * throwing, so one bad stored value can't break a screen that lists many.
 *
 * It lives here, not in the browser, because this module is the only
 * place allowed to split a label. The tests list sends its result with
 * each test that has a label, and the delete warning for a test that
 * others need says the same words. */
export function stateIdInWords(stateId: string): string | undefined {
  if (!isValidStateId(stateId)) return undefined
  const { entity, state } = parseStateId(stateId)
  const thing = entity.replace(/-/g, ' ')
  const phrase = state === 'exists' ? thing : `${state.replace(/-/g, ' ')} ${thing}`
  const first = phrase.split(' ')[0] ?? ''
  const vowelSound = AN_WORDS.has(first) || (/^[aeiou]/.test(first) && !A_WORDS.has(first))
  const article = vowelSound ? 'an' : 'a'
  return `${article} ${phrase}`
}

/** Export the regex for callers that need to surface a user-facing
 * validation hint with the same source of truth. Not for ad-hoc
 * splitting — `parseStateId` is the only sanctioned reader.
 * Frozen to keep the regex state side-effect-free across modules. */
export const STATE_ID_REGEX: RegExp = STATE_ID_PATTERN
