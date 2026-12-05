/**
 * MCP step + typed-assertion shapes — pure types,
 * constants, a renderer, and the zod validation schema. NO Mongoose
 * import.
 *
 * Why its own module: `TestPlan.ts` constructs Mongoose schemas at
 * module load, so importing anything from it drags `mongoose` in.
 * Migrations (`migrateMcpStepExpects`, `backfillMcpSteps`) and their
 * unit tests need the `MCP_STEP_SCHEMA_VERSION` constant and the
 * `TypedAssertion` type WITHOUT pulling Mongoose — the migration test
 * mocks `mongoose` with only `connection`, and a transitive `new
 * Schema()` would crash it. Keeping the step/assertion shapes here,
 * Mongoose-free, lets every layer import them safely. `TestPlan.ts`
 * re-exports these so existing `from './TestPlan.js'` imports keep
 * working.
 */
import { z } from 'zod'

/**
 * Per-assertion generation-time provenance.
 *
 * Records what the generator OBSERVED for an assertion's expected
 * value at generation time, and (when the value derived from input
 * data the agent itself entered) names the source variable(s). The
 * auditor reads `derivedFrom` to verify the generated TypeScript
 * actually references the named column rather than hardcoding the
 * literal — see `derivedFrom` doc on the consumer's rubric.
 *
 * Optional on every TypedAssertion variant — present only when the
 * generator captured provenance, absent on hand-authored plans, on
 * older generated plans, and on assertion kinds that have no
 * literal `value` to attribute (e.g. `visible`, `enabled`, `checked`).
 *
 * `source` is the discriminator that picks which `generationContext`
 * array on the parent TestPlan the entry sources from: `'input'` →
 * `inputRows`, `'expected-values'` → `expectedValuesSets`,
 * `'inputs'` → `inputSets` (for form-fill literals). The
 * `'input'` / `'inputs'` distinction is deliberate
 * and load-bearing: `'input'` (singular) means "this ASSERTION's
 * value came from an input column the agent entered"; `'inputs'`
 * (plural) means "this FILL-CALL's value came from the
 * per-test inputs set the runtime auto-provisioned." Singular reads
 * an assertion's value; plural is the named-entries set the test
 * reads via `readInputs(setId)` at runtime.
 */
export interface TypedAssertionGenerationContext {
  /** The literal value the generator observed at generation time —
   * the page text, the input value, the URL. Preserves "what the
   * agent saw" even if the assertion was later parameterized in
   * source. */
  observedValue: string
  /** One entry per input/expected-values/inputs reference that
   * produced this observation. Multiple entries mean the value was a
   * concatenation or interpolation (e.g. `${firstName} ${lastName}`).
   * The generator emits `source: 'input'`; `'expected-values'` and
   * `'inputs'` came only from older generations. */
  derivedFrom: Array<{
    source: 'input' | 'expected-values' | 'inputs'
    /** Set id from the parent TestPlan's `generationContext` arrays.
     * For `source: 'input'`, this matches an `inputRows[].setId`
     * (the `'__row__'` sentinel for the per-test-case row in 1A);
     * for `source: 'expected-values'`, this matches an
     * `expectedValuesSets[].setId`; for `source: 'inputs'`, this
     * matches an `inputSets[].setId`. */
    setId: string
    /** Row id within the input set; only present for `source:
     * 'input'`. Expected-values and inputs sets are single-row by
     * shape. */
    rowId?: string
    /** Column (input) or named-value (expected-values / inputs) the
     * assertion or fill-call referenced. */
    columnOrName: string
    /** Value at generation time. May differ from `observedValue`
     * when a derivation interpolated multiple sources; matched
     * verbatim against the spec's hardcoded literals by the auditor. */
    value: string
  }>
}

/**
 * Typed planner assertion clause.
 *
 * A discriminated union on `kind` — the planner emits these instead of
 * free-text `expect` strings so the oracle is machine-comparable
 * (dedup, conformance guards, the auditor's structural pre-scan all
 * gain a real shape to inspect). The strict validation authority is the
 * zod `typedAssertionSchema` defined below — applied at the planner's
 * `done`-tool boundary, and reused by `normalizeExpect` and the auditor
 * pre-scan to vet persisted or hand-edited plans; this type is the
 * persisted/read shape every downstream `mcpSteps` reader consumes.
 *
 * `target` is an INTENT-LEVEL description ("the search-results
 * heading"), never a role / CSS / locator — locator binding stays the
 * generator's job. `freeform` is the long-tail escape hatch AND the
 * lossless migration home for the older prose `expect` strings.
 *
 * `checked` covers both checkbox and radio: Playwright's
 * `toBeChecked()` and the ARIA `checked` state treat them identically,
 * so one kind is correct.
 *
 * `generationContext` is an additive-optional field
 * on every variant — populated by the generator post-emission when
 * the assertion's literal value came from input data. Absent on
 * hand-authored plans and on older generated plans.
 */
export type TypedAssertion =
  | { kind: 'visible'; target: string; value: boolean; generationContext?: TypedAssertionGenerationContext; requested?: boolean }
  | { kind: 'checked'; target: string; value: boolean; generationContext?: TypedAssertionGenerationContext; requested?: boolean }
  | { kind: 'enabled'; target: string; value: boolean; generationContext?: TypedAssertionGenerationContext; requested?: boolean }
  | { kind: 'text_equals'; target: string; value: string; generationContext?: TypedAssertionGenerationContext; requested?: boolean }
  | { kind: 'text_contains'; target: string; value: string; generationContext?: TypedAssertionGenerationContext; requested?: boolean }
  | { kind: 'value_equals'; target: string; value: string; generationContext?: TypedAssertionGenerationContext; requested?: boolean }
  | { kind: 'count_equals'; target: string; value: number; generationContext?: TypedAssertionGenerationContext; requested?: boolean }
  | { kind: 'url_matches'; pattern: string; generationContext?: TypedAssertionGenerationContext; requested?: boolean }
  | { kind: 'url_param_equals'; param: string; value: string; generationContext?: TypedAssertionGenerationContext; requested?: boolean }
  | { kind: 'url_equals'; value: string; generationContext?: TypedAssertionGenerationContext; requested?: boolean }
  | { kind: 'freeform'; text: string; generationContext?: TypedAssertionGenerationContext; requested?: boolean }
  | { kind: 'number_saved'; target: string; measure: NumberMeasure; name: string; generationContext?: TypedAssertionGenerationContext; requested?: boolean }
  | {
      kind: 'number_compare'
      target: string
      measure: NumberMeasure
      op: NumberCompareOp
      /** A name saved by a `number_saved` in an earlier step of the same
       * test. Exactly one of `against` and `value` is set. */
      against?: string
      value?: number
      generationContext?: TypedAssertionGenerationContext
      requested?: boolean
    }

/** Every `TypedAssertion` discriminant. Single source of truth for the
 * kind set — shared by the Mongoose subdoc enum and any reader that
 * needs to switch over kinds. */
export const TYPED_ASSERTION_KINDS = [
  'visible',
  'checked',
  'enabled',
  'text_equals',
  'text_contains',
  'value_equals',
  'count_equals',
  'url_matches',
  'url_param_equals',
  'url_equals',
  'freeform',
  'number_saved',
  'number_compare',
] as const

/**
 * The Playwright matcher each kind says exactly: `checked` is
 * `toBeChecked()`, and `text_contains` with its value is
 * `toContainText('...')`. The one table. The kinds left out have no matcher
 * of their own: a check on the page's address is told by what it is given,
 * a number comparison runs through a helper, and free text says anything.
 */
export const MATCHER_OF_KIND = {
  visible: 'toBeVisible',
  checked: 'toBeChecked',
  enabled: 'toBeEnabled',
  text_equals: 'toHaveText',
  text_contains: 'toContainText',
  value_equals: 'toHaveValue',
  count_equals: 'toHaveCount',
} as const

/** Matchers that say another's opposite. */
const OPPOSITE_MATCHERS: Readonly<Record<string, string>> = { toBeHidden: 'toBeVisible', toBeDisabled: 'toBeEnabled' }

/** An assertion in code, as far as `typedCheckOf` needs it. */
export interface AssertionInCode {
  matcher: string
  not: boolean
  /** It sets nothing but how long it waits. */
  plain: boolean
  /** Made on the test's own page. */
  onPage: boolean
  value?: { text: string } | { number: number } | { pattern: string; flags: string } | { other: true } | { unreadable: true }
}

/**
 * The typed check that says exactly what an assertion in code says, or
 * undefined when no kind does: then it is kept in words. The kind comes from
 * the code, and the value too where the code has it as written. `given` is
 * what only a reader of the code can say: what it looks at, in words, and
 * the text or number a value in the code comes to.
 *
 * Exactly, or not at all: an option that changes what is compared, a list, a
 * pattern for a text, a negated value and another tab's address have no
 * kind. Pure.
 */
export function typedCheckOf(a: AssertionInCode, given: { target?: string; value?: string } = {}): TypedAssertion | undefined {
  if (!a.plain) return undefined
  if (a.matcher === 'toHaveURL') {
    if (a.not || !a.onPage || !a.value) return undefined
    if ('text' in a.value) return a.value.text.trim() ? { kind: 'url_equals', value: a.value.text } : undefined
    // A slash is escaped in a regex only because it is written between two.
    return 'pattern' in a.value && a.value.flags === '' ? { kind: 'url_matches', pattern: a.value.pattern.replace(/\\\//g, '/') } : undefined
  }
  const opposite = OPPOSITE_MATCHERS[a.matcher]
  const matcher = opposite ?? a.matcher
  const not = opposite !== undefined ? !a.not : a.not
  const kind = (Object.keys(MATCHER_OF_KIND) as Array<keyof typeof MATCHER_OF_KIND>).find(k => MATCHER_OF_KIND[k] === matcher)
  const target = given.target?.trim()
  if (!kind || !target) return undefined
  if (kind === 'visible' || kind === 'checked' || kind === 'enabled') return a.value ? undefined : { kind, target, value: !not }
  if (not || !a.value) return undefined
  if (kind === 'count_equals') {
    const n = 'number' in a.value ? a.value.number : 'other' in a.value && given.value !== undefined && /^\s*\d+\s*$/.test(given.value) ? Number(given.value) : undefined
    return n !== undefined && Number.isInteger(n) && n >= 0 ? { kind, target, value: n } : undefined
  }
  const value = 'text' in a.value ? a.value.text : 'other' in a.value ? given.value : undefined
  return value !== undefined ? { kind, target, value } : undefined
}

/** How a number check reads its number. `shown` reads the number written
 * in the target ("1,234 results" gives 1234). `elements` counts the
 * elements the target describes, as `count_equals` does. The two differ
 * on a paged list: the total it shows versus the rows on this page. */
export const NUMBER_MEASURES = ['shown', 'elements'] as const
export type NumberMeasure = (typeof NUMBER_MEASURES)[number]

/** How `number_compare` compares. No "at least" or "at most": a check
 * that a setting changed a total wants a strict difference. */
export const NUMBER_COMPARE_OPS = ['greater_than', 'less_than', 'equals', 'not_equals'] as const
export type NumberCompareOp = (typeof NUMBER_COMPARE_OPS)[number]

/** Shared `.describe()` text for an assertion's `target` — kept in one
 * place so the zod schema and the legacy JSON-Schema mirror agree. */
export const targetDesc =
  'Intent-level description of what the assertion targets, e.g. "the search-results heading". NEVER a CSS selector, role, or locator — the generator discovers locators live.'

/** `.describe()` texts for the number-check fields, shared by the zod
 * schema and the legacy JSON-Schema mirror in `done.planner.ts`. */
export const numberTargetDesc =
  'Intent-level description of where the number is, e.g. "the results total" or "the result rows". NEVER a selector.'
export const numberMeasureDesc =
  '`shown`: read the number written in the target ("1,234 results" gives 1234). `elements`: count the elements the target describes, like `count_equals`. On a paged list these differ: the total shown versus the rows on this page.'
export const savedNameDesc =
  'A short name for the saved number, e.g. "AND total". Unique within the test, ignoring capitals and spaces at either end.'
export const againstDesc =
  'The name a `number_saved` in an EARLIER step of this test saved. Use this or `value`, never both.'

/** `.describe()` texts for the URL checks, shared by the zod schema and the
 * legacy JSON-Schema mirror in `done.planner.ts`. Three kinds because they
 * check three things: a part of the address, one parameter's value, and the
 * whole address. A `url_matches` on a parameter's value passes on a longer
 * value too, and can't follow the test's data. */
export const urlPatternDesc =
  'A substring or pattern the page URL must match. For the value of a URL parameter use `url_param_equals`; for the whole address use `url_equals`.'
export const urlParamDesc =
  'The name of the URL parameter, e.g. "query" in /search?query=laptops'
export const urlParamValueDesc =
  'The exact value the parameter must have, as plain text rather than encoded, e.g. "desk lamp" and not "desk+lamp" or "desk%20lamp"'
export const urlAddressDesc =
  'The whole address the page must be at, e.g. "/search?query=laptops". Any other address fails, one with an extra parameter included.'

/**
 * Typed-assertion validation schema — the single strict
 * authority for an assertion clause's shape. A zod `discriminatedUnion`
 * on `kind`; every member is `.strict()`, so a wrong-kind or unknown
 * field (a `target` on a `url_matches` clause, say) is REJECTED rather
 * than silently kept.
 *
 * Defined here, Mongoose-free, so all three consumers validate against
 * ONE definition without crossing layer boundaries: the planner
 * `done`-tool boundary (`application/`), `normalizeExpect` (`domain/`),
 * and the auditor pre-scan (`application/`). The persisted Mongoose
 * subdoc (`TypedAssertionSchema` in `TestCase.ts`) is intentionally
 * loose — this schema is where per-kind field presence is enforced.
 */
/** Zod schema mirror of `TypedAssertionGenerationContext`. The strict
 * `.strict()` shape on each discriminated-union variant requires this
 * field to be declared explicitly per variant — see the `genCtxField`
 * alias below. Validated at the planner
 * `done`-tool boundary and at any `runValidators` checkpoint that
 * exercises the typed assertion schema. */
export const typedAssertionGenerationContextSchema = z
  .object({
    observedValue: z.string(),
    derivedFrom: z
      .array(
        z
          .object({
            source: z.enum(['input', 'expected-values', 'inputs']),
            setId: z.string(),
            rowId: z.string().optional(),
            columnOrName: z.string(),
            value: z.string(),
          })
          .strict(),
      )
      .default([]),
  })
  .strict()

/** Local alias — re-declaring `.optional()` per variant below keeps
 * the strict-union shape explicit while avoiding ten copies of the
 * same chain. */
const genCtxField = typedAssertionGenerationContextSchema.optional()

/** Whether the check is one the person typed in the run's request and the
 * template kept as written (`replaceWeakChecks` off). Set only by the save
 * (`createShreddedTestCase`), which takes off one the model sends. The
 * script checks read it from the saved test, so a resume or a repair keeps
 * the check too. Absent on every other check. */
const requestedField = z.boolean().optional()

export const typedAssertionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('visible'),
    target: z.string().describe(targetDesc),
    value: z.boolean().describe('true = the target is visible; false = the target is not visible'),
    generationContext: genCtxField,
    requested: requestedField,
  }).strict(),
  z.object({
    kind: z.literal('checked'),
    target: z.string().describe(targetDesc),
    value: z.boolean().describe('true = the checkbox/radio is checked; false = unchecked. Covers both checkbox and radio.'),
    generationContext: genCtxField,
    requested: requestedField,
  }).strict(),
  z.object({
    kind: z.literal('enabled'),
    target: z.string().describe(targetDesc),
    value: z.boolean().describe('true = the control is enabled; false = disabled'),
    generationContext: genCtxField,
    requested: requestedField,
  }).strict(),
  z.object({
    kind: z.literal('text_equals'),
    target: z.string().describe(targetDesc),
    value: z.string().describe('The exact text the target must equal'),
    generationContext: genCtxField,
    requested: requestedField,
  }).strict(),
  z.object({
    kind: z.literal('text_contains'),
    target: z.string().describe(targetDesc),
    value: z.string().describe('A substring the target text must contain'),
    generationContext: genCtxField,
    requested: requestedField,
  }).strict(),
  z.object({
    kind: z.literal('value_equals'),
    target: z.string().describe(targetDesc),
    value: z.string().describe('The exact value an input/field must hold'),
    generationContext: genCtxField,
    requested: requestedField,
  }).strict(),
  z.object({
    kind: z.literal('count_equals'),
    target: z.string().describe(targetDesc),
    value: z.number().int().min(0).describe('The exact number of matching elements expected'),
    generationContext: genCtxField,
    requested: requestedField,
  }).strict(),
  z.object({
    kind: z.literal('url_matches'),
    pattern: z.string().describe(urlPatternDesc),
    generationContext: genCtxField,
    requested: requestedField,
  }).strict(),
  z.object({
    kind: z.literal('url_param_equals'),
    param: z.string().trim().min(1).describe(urlParamDesc),
    value: z.string().describe(urlParamValueDesc),
    generationContext: genCtxField,
    requested: requestedField,
  }).strict(),
  z.object({
    kind: z.literal('url_equals'),
    value: z.string().trim().min(1).describe(urlAddressDesc),
    generationContext: genCtxField,
    requested: requestedField,
  }).strict(),
  z.object({
    kind: z.literal('freeform'),
    text: z.string().describe('Free-text assertion — use only when no typed kind fits the intent'),
    generationContext: genCtxField,
    requested: requestedField,
  }).strict(),
  z.object({
    kind: z.literal('number_saved'),
    target: z.string().describe(numberTargetDesc),
    measure: z.enum(NUMBER_MEASURES).describe(numberMeasureDesc),
    name: z.string().trim().min(1).describe(savedNameDesc),
    generationContext: genCtxField,
    requested: requestedField,
  }).strict(),
  // Zod 4 keeps a refined object an object, so the exactly-one rule can
  // sit on the member itself and the union stays discriminated.
  z.object({
    kind: z.literal('number_compare'),
    target: z.string().describe(numberTargetDesc),
    measure: z.enum(NUMBER_MEASURES).describe(numberMeasureDesc),
    op: z.enum(NUMBER_COMPARE_OPS).describe('How the number read now compares with the saved or fixed number'),
    against: z.string().trim().min(1).optional().describe(againstDesc),
    value: z.number().optional().describe('A fixed number to compare against. Use this or `against`, never both.'),
    generationContext: genCtxField,
    requested: requestedField,
  }).strict().refine(
    c => (c.against !== undefined) !== (c.value !== undefined),
    { message: 'A number comparison needs either a saved number (`against`) or a fixed number (`value`), not both.' },
  ),
])

/** Canonical key order for serializing a `TypedAssertion`. Passed as the
 * `JSON.stringify` replacer array so the output is independent of
 * property insertion order — two structurally-equal clauses then
 * compare equal regardless of how they were constructed (planner
 * payload vs. Mongoose-cast doc vs. UI editor). The frontend keeps a
 * local mirror of this list (`ASSERTION_KEY_ORDER` in `McpStepsEditor`)
 * since it cannot import server modules. */
export const ASSERTION_CANONICAL_KEYS = ['kind', 'pattern', 'param', 'target', 'text', 'value', 'measure', 'name', 'op', 'against']

/**
 * Current `IMcpStep` shape version. Stamped on every step the planner
 * emits and on every step the migration touches. Bumped whenever the
 * step or its `expect` shape changes so future shape migrations are
 * explicit rather than inferred. v1 = prose strings (`expect: string[]`);
 * v2 = typed assertion clauses. The `observedLocators` field is
 * additive-optional and does NOT bump the version — older steps with
 * the field absent are valid v2 docs that simply lack the optimization,
 * not a different shape.
 */
export const MCP_STEP_SCHEMA_VERSION = 2

/**
 * Observed-locator shape. Records a Playwright locator the
 * planner actually USED to advance its MCP exploration of a given step
 * — not a prediction, not a recommendation. The generator reads these
 * inline with the step text and prefers the first when present,
 * falling back to its existing locator-discovery flow if the recorded
 * locator doesn't resolve at runtime. Absent on every step authored
 * before this field existed AND on steps that performed no DOM action.
 *
 * `kind` is listed in the order the agents prefer locators: what a
 * person sees first (role, label, placeholder, text, alt text, title),
 * then a test id, then CSS, then XPath. The generator's prompt lists a
 * step's saved locators sorted into this order, so a plan saved in an
 * older order reads the same. The planner records what it used, not what
 * would be best in the abstract. `selector` is the literal Playwright locator string the
 * planner observed working — e.g. `getByRole('button', { name: 'Add
 * to cart' })` or `[data-testid="cart-icon"]`.
 */
export const OBSERVED_LOCATOR_KINDS = [
  'role',
  'label',
  'placeholder',
  'text',
  'altText',
  'title',
  'testid',
  'css',
  'xpath',
] as const

export type ObservedLocatorKind = (typeof OBSERVED_LOCATOR_KINDS)[number]

export interface ObservedLocator {
  kind: ObservedLocatorKind
  selector: string
}

/** Strict zod schema for an observed locator. The single source of
 * truth for the kind set lives in `OBSERVED_LOCATOR_KINDS` above; the
 * Mongoose subdoc enum reads the same constant so adding a kind
 * propagates to both validation layers automatically. */
export const observedLocatorSchema = z
  .object({
    kind: z
      .enum(OBSERVED_LOCATOR_KINDS)
      .describe(
        'Playwright locator family — `testid` / `role` / `label` / `placeholder` / `text` / `altText` / `title` / `css` / `xpath`. Pick the kind that matches the locator string you actually used.',
      ),
    selector: z
      .string()
      .min(1)
      .describe(
        'The literal Playwright locator string you used to advance this step — e.g. `getByRole(\'button\', { name: \'Add to cart\' })` or `[data-testid="cart-icon"]`. Record only what actually worked; do not invent.',
      ),
  })
  .strict()

/**
 * MCP step format — used by Playwright MCP integration.
 * Each step has an action (perform) and zero or more typed assertions
 * (expect). Older steps (`schemaVersion` 1 / absent) carried
 * `expect: string[]`; the one-time migration rewrites those to
 * `{ kind: 'freeform', text }` and stamps `schemaVersion: 2`.
 */
export interface IMcpStep {
  /** Action to perform: 'Click the "Submit" button' */
  perform?: string
  /** Typed assertions to verify. */
  expect: TypedAssertion[]
  /** Shape-version marker. Absent on older docs the
   * migration hasn't reached yet — treat absent as `1`. Current writers
   * stamp `MCP_STEP_SCHEMA_VERSION`. */
  schemaVersion?: number
  /** Locators the planner actually used to advance this step during
   * MCP exploration. Listed in priority order; the generator
   * prefers the first. Absent for steps that performed no DOM action
   * AND for every step authored before this field existed — a present
   * but empty `observedLocators` array carries no signal, so writers
   * must omit the field entirely in that case rather than persist
   * `[]` (the Mongoose subdoc uses `default: undefined` to preserve
   * this distinction). */
  observedLocators?: ObservedLocator[]
}

/**
 * Render a single `TypedAssertion` as a human-readable English clause.
 *
 * The canonical lossless display form for typed assertions — used by
 * the generator prompt (so the LLM sees the planned oracle as prose),
 * the TestCase text export, the git YAML serializer, and any other
 * reader that needs to show an assertion to a human. Behavior-neutral
 * by design: a migrated `freeform` assertion renders to exactly the
 * original prose string, so an older plan reads identically after
 * migration.
 */
export function renderAssertion(a: TypedAssertion): string {
  switch (a.kind) {
    case 'visible':
      return a.value ? `${a.target} is visible` : `${a.target} is not visible`
    case 'checked':
      return a.value ? `${a.target} is checked` : `${a.target} is not checked`
    case 'enabled':
      return a.value ? `${a.target} is enabled` : `${a.target} is disabled`
    case 'text_equals':
      return `${a.target} has text "${a.value}"`
    case 'text_contains':
      return `${a.target} contains text "${a.value}"`
    case 'value_equals':
      return `${a.target} has value "${a.value}"`
    case 'count_equals':
      return `${a.target} count is ${a.value}`
    case 'url_matches':
      return `URL matches "${a.pattern}"`
    case 'url_param_equals':
      return `URL parameter "${a.param}" is "${a.value}"`
    case 'url_equals':
      return `URL is exactly "${a.value}"`
    case 'freeform':
      return a.text
    case 'number_saved':
      return `save ${numberSubject(a.measure, a.target)} as "${a.name}"`
    case 'number_compare':
      return `${numberSubject(a.measure, a.target)} ${COMPARE_WORDS[a.op]} ${a.against !== undefined ? `"${a.against}"` : String(a.value)}`
  }
}

/** What an agent reads after a check the person typed in the run's request
 * and kept as written (`requested`). The shared code rules say such a check
 * is written as planned, `page.locator('body')` included. */
export const KEPT_AS_WRITTEN = '(kept as written)'

/** A plan check as the generator and healer read it: its words, then
 * `KEPT_AS_WRITTEN` when it is the person's own kept check. The one
 * rendering both prompts use, so they mark it alike. */
export function renderPlanCheck(a: TypedAssertion): string {
  return a.requested === true ? `${renderAssertion(a)} ${KEPT_AS_WRITTEN}` : renderAssertion(a)
}

/**
 * The key two checks' words are compared by, to tell whether a plan's
 * check is one the person typed in the run's request: lowercase, spaces
 * squeezed, a final period and one leading "the" dropped, and "visible X"
 * read as "X is visible". So "Expect: visible the page body" and a planned
 * "page body is visible" are one check. Beside `renderAssertion`, which
 * gives a typed check its words, so both modules that compare them (the
 * plan step checks and the save) use one rule.
 */
export function checkWordsKey(words: string): string {
  const plain = words.trim().replace(/\s+/g, ' ').toLowerCase().replace(/[.;!?]+$/, '').trim()
  const visibleFirst = /^visible\s+(.+)$/.exec(plain)
  const sentence = visibleFirst ? `${visibleFirst[1]} is visible` : plain
  return sentence.replace(/^the /, '')
}

/** "the number in the results total" / "the count of the result rows".
 * The two phrasings are how the generator tells `shown` from `elements`
 * in the prose it reads, so they are part of the generator's contract. */
function numberSubject(measure: NumberMeasure, target: string): string {
  return measure === 'elements' ? `the count of ${target}` : `the number in ${target}`
}

const COMPARE_WORDS: Record<NumberCompareOp, string> = {
  greater_than: 'is more than',
  less_than: 'is less than',
  equals: 'equals',
  not_equals: 'does not equal',
}

/** The key a saved-number name is matched by: trimmed, ignoring capitals.
 * "AND total" and " and total" are one name, so a test cannot hold two
 * saved numbers that read the same. The generated spec's `savedNumbers()`
 * helper matches names the same way. */
export function savedNumberKey(name: string): string {
  return name.trim().toLowerCase()
}

/**
 * Every rule a test's number checks must keep that one clause cannot
 * check alone, in plain words, one message per problem. Empty when the
 * test is fine.
 *
 *  - a comparison names a saved number, and some EARLIER step saves it
 *  - no two saves in one test use the same name (see `savedNumberKey`)
 *  - a save has a name, and a comparison has exactly one of a saved
 *    name or a fixed number (the zod schema says this too; repeated here
 *    so the planner and the editor get a sentence, not a schema error)
 *
 * One definition for the planner's `done` call and the editor's save
 * (`caseRepository.applyEdit`). The step editor keeps a mirror of it.
 * Reads its input loosely: it runs on unvalidated input, and a shape that
 * is not a list of steps is left for the schema validators to refuse.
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
        // A field that is there counts as there, even blank: a blank
        // `against` beside a `value` would otherwise be stored, and read
        // back as a comparison with no name and the number lost.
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
        const earlier = savedAt.get(key) ?? savedHere.find(s => s.key === key)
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
