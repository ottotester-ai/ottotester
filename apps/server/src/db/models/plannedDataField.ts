/**
 * Planned data field — the semantic identity of one piece of test data.
 * Pure types, constants, a zod schema, and the key
 * validity oracle. NO Mongoose import.
 *
 * Why its own module (mirrors `mcpStep.ts`): `TestCase.ts` builds
 * Mongoose schemas at module load, so importing it drags `mongoose`
 * in. The planner `done`-tool boundary (`application/`), the dispatcher
 * shred seam (`domain/`), and the provisioning hook (`application/`)
 * all need the `IPlannedDataField` shape + `isValidDataFieldKey`
 * WITHOUT pulling Mongoose. Keeping the shape here, Mongoose-free, lets
 * every layer import it safely; `TestCase.ts` builds the persisted
 * subdoc from these types.
 *
 * ── The contract this field anchors ────────────────────────────────
 *
 * The planner emits one entry per piece of data a test types in or
 * checks. The `key` is the SEMANTIC identity that flows the whole way
 * through: planner → `TestCase.plannedDataFields` → Test Data Set
 * column name → `data.<key>` in the generated spec → runtime read. The
 * key is the planner's job to name, before any code exists: a value
 * still written out in a script is one it doesn't read from its data, so
 * the script's text says nothing about what its data is. A field found
 * while a test is written or healed joins the plan the same way.
 */
import { z } from 'zod'

/** Whether the planned field is typed INTO the page (`fill`) or
 * CHECKED against it (`assertion`). Provenance only — it does NOT tag
 * the resulting column. The locked decision is ONE flat set
 * per test with NO role metadata on columns; a fill and an assertion
 * that share a `key` collapse to one shared column (see the collision
 * rule in `testDataAutoCreate`). `source` survives on the plan so the
 * collision can be explained and so a future display can show what a
 * field is for, but it never becomes column metadata.
 *
 * `handOn` (ADR 0041) is a value the app makes up, such as the id it
 * gives a new record, that a prerequisite test reads off the page and
 * hands on to the tests that need it with `writeFixtureOutput`. Nobody
 * types it, so it gets no column. */
export const PLANNED_DATA_FIELD_SOURCES = ['fill', 'assertion', 'handOn'] as const
export type PlannedDataFieldSource = (typeof PLANNED_DATA_FIELD_SOURCES)[number]

/** Where a field's value comes from when a prerequisite test provides it
 * (ADR 0041): the Provides label of a test in this test's own chain, and
 * the key of a field that test declares. A structured pair rather than a
 * dotted string, so a label is never split by hand. */
export interface IPlannedDataFieldFrom {
  stateId: string
  key: string
}

/** Whether a field gets a Test Data column of its own. A field whose
 * value a prerequisite test provides (`from`), or one this test hands on
 * (`handOn`), gets none: a value typed there would be ignored. The one
 * copy of the rule, so provisioning and the run read it the same way. */
export function needsOwnColumn(field: Pick<IPlannedDataField, 'source' | 'from'>): boolean {
  return !field.from && field.source !== 'handOn'
}

/** Whether a test only checks a field's value, and the value is its own. In
 * a test made from a team's own, such a value is the team's, not data. */
export function onlyChecked(field: Pick<IPlannedDataField, 'source' | 'from'>): boolean {
  return field.source === 'assertion' && !field.from
}

/** Whether the field carries a text value or an uploaded file.
 * `text` (default) is the original behavior — a string the spec fills or
 * checks. `file` marks a file-upload field: provisioning creates a
 * `file`-type Test Data Set column (NOT seeded with a value — you can't
 * seed a file), and the generated spec reads `data.<key>.path` to pass to
 * `setInputFiles`. Absent means `text`; old plans without the field read
 * exactly as before. */
export const PLANNED_DATA_FIELD_KINDS = ['text', 'file'] as const
export type PlannedDataFieldKind = (typeof PLANNED_DATA_FIELD_KINDS)[number]

/** How a planner-derived input class was justified ("Add input
 * variations"), in descending order of trust. `dom-constraint` (a
 * `<select>` option, a number bound, a format) and `refdoc` (a documented
 * rule) are high-confidence; `probed` is a single live confirmation;
 * `heuristic` is an unconfirmed guess that flags the seeded row for
 * operator review. */
export const PLANNED_DATA_CLASS_ORIGINS = ['dom-constraint', 'refdoc', 'probed', 'heuristic'] as const
export type PlannedDataClassOrigin = (typeof PLANNED_DATA_CLASS_ORIGINS)[number]

/** Confidence in a derived class. `low` (a heuristic guess) stamps
 * `needsReview` on the provisioned row so the operator confirms it. */
export const PLANNED_DATA_CLASS_CONFIDENCES = ['high', 'low'] as const
export type PlannedDataClassConfidence = (typeof PLANNED_DATA_CLASS_CONFIDENCES)[number]

/** Built-in floor for the per-field input-class cap — the bottom
 * of the cascade AppSettings(admin) → `MAX_INPUT_CLASSES_PER_FIELD` env →
 * this. Single-sourced here (the shape's home) so the resolver and the
 * planner prompt builder never diverge on the number. */
export const DEFAULT_MAX_INPUT_CLASSES_PER_FIELD = 6

/** One distinct VALID input class for a `fill` field. The planner
 * emits these only when the run asks for input variations; provisioning
 * turns each into one extra Test Data row (one-variable-at-a-time). Every
 * class is an ACCEPTING value — invalid/rejecting inputs are a later slice.
 *
 * `key` is the class identity WITHIN the field, derived from the observed
 * constraint (`option:express`, `min`, `max`, `format:email`) — never from
 * `value`, so a re-plan that picks a different example value keeps the same
 * key. Provisioning composes it with the field key into the row's
 * `variationKey` (`<fieldKey>::<class.key>`), the append-dedup identity. */
export interface IPlannedDataClass {
  key: string
  label: string
  value: string
  origin: PlannedDataClassOrigin
  confidence: PlannedDataClassConfidence
}

export interface IPlannedDataField {
  /** Semantic, stable identifier — the Test Data Set column name AND
   * the property the generated spec reads as `data.<key>`. lowercase
   * camelCase, letters/digits/underscore, never the banned `field_N`
   * placeholder shape (see `isValidDataFieldKey`). The planner names
   * it; provisioning fails loud rather than inventing `field_1`. */
  key: string
  /** Best-guess seed value the planner observed or expects. Optional —
   * the planner often plans a fill before it has typed anything, so it
   * may not have a concrete value. When absent, provisioning falls back
   * to its realistic-value hint table keyed on the field name. Never set
   * for a `file` field. */
  value?: string
  /** Whether this field is typed in or checked, or handed on to the tests
   * that need it (`handOn`). Provenance only. */
  source: PlannedDataFieldSource
  /** The prerequisite test this field's value comes from (ADR 0041). The
   * run resolves it from that test's own value in the same run and pass;
   * the field gets no column. Text fields only, and never on a `handOn`
   * field: `done` refuses both. */
  from?: IPlannedDataFieldFrom
  /** `text` (default / absent) or `file` for a file-upload field.
   * A `file` field provisions a file-type column and is read at runtime as
   * `data.<key>.path`. */
  kind?: PlannedDataFieldKind
  /** When true, this field is a value the test CREATES fresh — a new
   * username / email / account name / record title that must be unique
   * every run. Provisioning turns on the resulting column's "new value
   * each run" flag so a create-flow doesn't collide with
   * itself on re-run. Only honored on a `fill` source (you never freshen
   * a value the test merely asserts); absent = static, the historical
   * behavior. */
  freshPerRun?: boolean
  /** Distinct VALID input classes for this fill field. Populated
   * by the planner ONLY when the run asked for input variations; each
   * entry seeds one extra Test Data row. Absent (never `[]`) otherwise.
   * See `IPlannedDataClass`. */
  classes?: IPlannedDataClass[]
  /** The column of the test's picked Test Data Set this field reads, when
   * the test reads one (`TestCase.chosenDataSetId`). The field keeps its
   * own `key` for the spec's `data.<key>`; the column can be named
   * anything, a form's own field id included. A column the Set doesn't
   * have yet is added to it. Used when the test's link to the Set is made;
   * after that the link's mapping wins. Absent on every other field. */
  column?: string
  /** The field's id on the page, from a Set made from a form schema: the
   * agent finds the field by it instead of by its label. Set by the
   * planner from the form's outline, so a test that reads its own Set
   * still has it. Absent on every other field. */
  pageId?: string
  /** On a test planned for one answer of a form: the answer that opens
   * this field, in words ("when Country is USA: UNITED STATES"). Absent on
   * every other field. */
  opensWhen?: string
}

/** What the planner is told about a field's `pageId`. Shared by the zod
 * schema and the planner's JSON schema, which a test keeps in step. */
export const PLANNED_DATA_FIELD_PAGE_ID_DESC =
  "The field's id on the page, copied exactly from a form's outline (\"field id on the page\"). Only when the outline gives one; omit otherwise."

/** What the planner is told about a field's `opensWhen`. */
export const PLANNED_DATA_FIELD_OPENS_WHEN_DESC =
  'Only on a test planned for one answer of a form: the answer that opens this field, copied from the outline ("when ..."). Omit on every other field.'

/** What the planner is told about a field's `column`. Shared by the zod
 * schema and the planner's JSON schema, which a test keeps in step. */
export const PLANNED_DATA_FIELD_COLUMN_DESC =
  "The column of the picked Test Data Set this field reads, copied exactly as the Set lists it (it may contain dashes or spaces). Only on a test that reads a picked Set (`testDataSetId`). When the Set has no column for this field, name the column it should get, in the Set's own naming style; it is added to the Set. Omit for a field a prerequisite test provides (`from`)."

/** What the planner is told about a test's `testDataSetId`. */
export const PLANNED_TEST_DATA_SET_DESC =
  'The id of the picked Test Data Set this test reads, from the list of picked Sets in the prompt. At most one per test. Omit when no picked Set fits this test; OttoTester then makes a Set for it if it has data fields.'

/** The banned auto-placeholder shape (`field_1`, `field_27`, …): a name
 * that says nothing about the value. Provisioning treats a planned field with such a key
 * (or any non-identifier-safe key) as a hard failure, not a fallback. */
const BANNED_PLACEHOLDER_KEY = /^field_\d+$/

/** True when `key` is a usable semantic data-field key:
 *   - lowercase-leading camelCase, Mongo-safe: `/^[a-z][a-zA-Z0-9_]*$/`
 *     (starts with a lowercase letter — no leading digit or uppercase —
 *     then letters/digits/underscore only; no dots)
 *   - 1..64 chars
 *   - NOT the banned `field_N` placeholder shape
 *
 * The lowercase-leading requirement enforces the documented contract
 * (the planner is told to emit lowercase camelCase everywhere): without
 * it, `OrganizationName` and `organizationName` could become two
 * columns for one field. The single oracle both the provisioning
 * hard-fail guard and the naming-oracle tests use, so "what counts as
 * nameable" lives in one place. */
export function isValidDataFieldKey(key: string): boolean {
  if (typeof key !== 'string') return false
  if (key.length === 0 || key.length > 64) return false
  if (BANNED_PLACEHOLDER_KEY.test(key)) return false
  return /^[a-z][a-zA-Z0-9_]*$/.test(key)
}

// ── Split-identity detection + repair ──────────────────────────────
//
// A single entity referenced across a test's search, create, and verify
// steps should be ONE `plannedDataField` reused throughout. The planner
// sometimes names those references as separate fields (e.g. a `fill`
// `searchUsername` used for search + create, and an `assertion`
// `createdUsername` used to verify) — so the steps drift and the test
// creates one value but verifies another. This pair of pure helpers
// DETECTS that split (shared by the auditor preScan) and REPAIRS it
// (applied in the shred path before provisioning).
//
// The predicate is deliberately HIGH-PRECISION so an automatic repair
// can't corrupt a plan by merging genuinely-distinct fields: it fires
// only when a `fill` and an `assertion` field share BOTH an equal,
// non-empty `value` AND the same identity "core" (the key with role
// affixes stripped). Value-equality alone would wrongly merge, say, a
// `fill firstName="Test"` and an `assertion lastName="Test"`; requiring
// the cores to match (`username` === `username`) prevents that.

/** Role affixes stripped when computing a key's identity core. Kept
 * small + conservative — only words that describe a field's ROLE in a
 * search/create/verify chain, never a field's meaning. */
const IDENTITY_ROLE_AFFIXES = new Set([
  'search', 'searched', 'find', 'lookup',
  'create', 'created', 'creating', 'new', 'add', 'added',
  'existing', 'verify', 'verified', 'verifying', 'confirm', 'confirmed',
  'expected', 'actual', 'entered', 'typed', 'the',
])

/** The identity a key refers to, with role affixes removed. camelCase /
 * snake_case → lowercase tokens, drop role affixes, rejoin. So
 * `searchUsername` and `createdUsername` both reduce to `username`,
 * while `firstName` and `lastName` stay distinct. Empty when a key is
 * ALL affixes (e.g. `created`) — callers treat empty as "no match" so
 * two all-affix keys never merge. */
export function identityCore(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/_/g, ' ')
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 0 && !IDENTITY_ROLE_AFFIXES.has(t))
    .join('')
}

export interface SplitIdentityPair {
  /** The `fill` field that owns the identity (kept on merge). */
  fillKey: string
  /** The redundant `assertion` field (dropped on merge). */
  assertionKey: string
  value: string
}

/** Find `fill`+`assertion` field pairs that are the SAME identity split
 * across two keys — equal non-empty value AND matching identity core.
 * Returns the offending pairs (empty when none). Named for the
 * invariant so both the detector (preScan) and the repair
 * (`mergeSplitIdentityFields`) reuse it. */
export function findSplitIdentityFields(fields: IPlannedDataField[]): SplitIdentityPair[] {
  const pairs: SplitIdentityPair[] = []
  const fills = fields.filter((f) => f.source === 'fill' && typeof f.value === 'string' && f.value.length > 0)
  for (const a of fields) {
    if (a.source !== 'assertion' || typeof a.value !== 'string' || a.value.length === 0) continue
    const aCore = identityCore(a.key)
    if (!aCore) continue
    const fill = fills.find((f) => f.key !== a.key && f.value === a.value && identityCore(f.key) === aCore)
    if (fill) pairs.push({ fillKey: fill.key, assertionKey: a.key, value: a.value })
  }
  return pairs
}

/** Repair a split identity: drop each redundant `assertion` field so the
 * verify step resolves to the surviving `fill` field (which keeps its
 * `freshPerRun`). Deterministic, pure, order-preserving; a no-op when no
 * split is present. Drops only `assertion` entries whose key was flagged
 * — never a `fill` (or other) entry that happens to reuse the same key,
 * since the shred seam doesn't enforce unique keys (Copilot review). */
export function mergeSplitIdentityFields(fields: IPlannedDataField[]): IPlannedDataField[] {
  const dropKeys = new Set(findSplitIdentityFields(fields).map((p) => p.assertionKey))
  return dropKeys.size === 0
    ? fields
    : fields.filter((f) => !(f.source === 'assertion' && dropKeys.has(f.key)))
}

/** Defensively coerce a raw `classes` value (as it reaches the shred
 * seam) into well-formed `IPlannedDataClass[]`, dropping malformed entries.
 * Returns `undefined` when the input isn't an array or nothing survives —
 * preserving the "absent, not empty" signal. The done-tool zod is the
 * boundary validator; this is the persistence-layer guard, mirroring the
 * key/source re-check the shredder already performs. Pure. */
export function sanitizePlannedClasses(raw: unknown): IPlannedDataClass[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: IPlannedDataClass[] = []
  for (const c of raw) {
    if (typeof c !== 'object' || c === null) continue
    const rec = c as Record<string, unknown>
    const key = typeof rec.key === 'string' ? rec.key.trim() : ''
    const label = typeof rec.label === 'string' ? rec.label.trim() : ''
    const value = typeof rec.value === 'string' ? rec.value : ''
    const origin = rec.origin
    const confidence = rec.confidence
    if (!key || !label) continue
    if (!PLANNED_DATA_CLASS_ORIGINS.includes(origin as PlannedDataClassOrigin)) continue
    if (!PLANNED_DATA_CLASS_CONFIDENCES.includes(confidence as PlannedDataClassConfidence)) continue
    out.push({
      key,
      label,
      value,
      origin: origin as PlannedDataClassOrigin,
      confidence: confidence as PlannedDataClassConfidence,
    })
  }
  return out.length > 0 ? out : undefined
}

/** Strict zod schema for one input class. Reused inside
 * `plannedDataFieldSchema` below. `value` is required — a class exists to
 * seed a concrete row value; `key` is the constraint-derived identity. */
export const plannedDataClassSchema = z
  .object({
    key: z
      .string()
      .min(1)
      .describe(
        'Stable class identity WITHIN the field, from the observed constraint — "option:express", "min", "max", "format:email". Never derived from the value. Re-planning the same class must produce the same key.',
      ),
    label: z
      .string()
      .min(1)
      .describe('Plain-language class name the operator reads, e.g. "Shipping method: express".'),
    value: z.string().describe('One representative value for this class (a valid, accepting value).'),
    origin: z
      .enum(PLANNED_DATA_CLASS_ORIGINS)
      .describe('dom-constraint | refdoc | probed | heuristic (descending trust).'),
    confidence: z
      .enum(PLANNED_DATA_CLASS_CONFIDENCES)
      .describe('high for observed/confirmed; low for a guess (flags the seeded row for review).'),
  })
  .strict()

/** What the planner reads about `source` and `from`. Shared with the
 * `done` tool's JSON mirror, so the two can't drift. */
export const PLANNED_DATA_FIELD_SOURCE_DESC =
  "`fill` if the test types this value into the page; `assertion` if the test checks this value against the page; `handOn` for a value the app makes up (like the id it gives a new record) that this prerequisite test reads off the page and hands on to the tests that need it. A `handOn` field gets no column, and the test's script hands it on with `writeFixtureOutput`."
export const PLANNED_DATA_FIELD_FROM_DESC =
  "Set when a prerequisite test provides this value: `{ stateId, key }`, where `stateId` is a label in this test's own chain (one it requires, or one further up) and `key` is a field the test providing it declares. Name the test that first types in or hands on the value, never a field that itself has a `from`. The run fills the value in from that test in the same run, so the field gets no column. Text fields only, and never on a `handOn` field."

/** Strict zod schema for a planned data field — validated at the
 * planner `done`-tool boundary and reused by the dispatcher shred seam.
 * The `key` refinement shares `isValidDataFieldKey` so the boundary
 * rejects an unnameable key (a `field_N` slip, a key with spaces or
 * dots) before it ever reaches persistence. */
export const plannedDataFieldSchema = z
  .object({
    key: z
      .string()
      .refine(isValidDataFieldKey, {
        message:
          'key must be a semantic name (letters/digits/underscore, no leading digit, ≤64 chars) — never a field_N placeholder',
      })
      .describe(
        'Semantic, stable identifier for this data field — becomes the Test Data column name and the `data.<key>` the spec reads. lowercase camelCase (organizationName, confirmationNumber). NEVER field_1 / field_N.',
      ),
    value: z
      .string()
      .optional()
      .describe(
        'Best-guess seed value for this field (the value you would type, or expect to see). Optional — omit when you have no concrete value yet; the system fills a realistic default.',
      ),
    source: z
      .enum(PLANNED_DATA_FIELD_SOURCES)
      .describe(PLANNED_DATA_FIELD_SOURCE_DESC),
    from: z
      .object({
        stateId: z.string().min(1).describe('The Provides label of a test in this test\'s own chain: one it requires, or one further up.'),
        key: z.string().min(1).describe('The key of a field that test declares.'),
      })
      .strict()
      .optional()
      .describe(PLANNED_DATA_FIELD_FROM_DESC),
    kind: z
      .enum(PLANNED_DATA_FIELD_KINDS)
      .optional()
      .describe(
        "`text` (default — omit it) for a value field; `file` for a file-upload field the test exercises via a file input. A `file` field is read at runtime as `data.<key>.path` and carries NO seed value.",
      ),
    freshPerRun: z
      .boolean()
      .optional()
      .describe(
        'Set true ONLY for a value you type in while creating a NEW thing that must be unique every run — a new username, email, account name, or record title, or the new name you give a thing when you rename it. Do NOT set it for a value used to sign in as, or to look up, something that already exists, and never for a password. The system gives this field a fresh value each run so the test does not collide with itself on a re-run.',
      ),
    classes: z
      .array(plannedDataClassSchema)
      .optional()
      .describe(
        'Distinct VALID input classes for this fill field — one representative value each — populated ONLY when the run asks for input variations (see the "Add input variations" instruction). Omit entirely otherwise; never an empty array.',
      ),
    column: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe(PLANNED_DATA_FIELD_COLUMN_DESC),
    pageId: z.string().min(1).max(300).optional().describe(PLANNED_DATA_FIELD_PAGE_ID_DESC),
    opensWhen: z.string().min(1).max(500).optional().describe(PLANNED_DATA_FIELD_OPENS_WHEN_DESC),
  })
  .strict()

// ── Own copies of a prerequisite chain (ADR 0041) ───────────────────
//
// By default every test that requires a state shares one run of the chain
// that makes it. A test that uses its data up (terminate, delete), or that
// needs special details, asks for its own run instead. Kept here, beside
// `from`, because both are the contract for values passed between tests,
// and the done tool, the shredder and the model all need it without
// Mongoose.

/** One detail value for an own copy: the field `key` of the test that
 * provides `stateId`, in this test's copied chain, and the value to type
 * there instead of that field's own. Typed-in text fields only. */
export interface IOwnCopyDetail {
  stateId: string
  key: string
  value: string
}

/** Which own copy of a chain a run is: `copy` is the id of the test the
 * copy is for, which is the copy's id, and `copyFor` is that test's name.
 * The one shape, from the Playwright project's metadata to each stored copy
 * outcome, so nothing converts between two. Absent means the shared run. */
export interface CopyRef {
  copy: string
  copyFor: string
}

/** A test's request for its own run of the chain behind one of its
 * Requires (`stateId`), with any details for the tests in that chain. A
 * test asking for several labels gets one merged private chain. */
export interface IOwnCopy {
  stateId: string
  details?: IOwnCopyDetail[]
}

/** What the planner reads about `ownCopies`. Shared with the `done` tool's
 * JSON mirror, so the two can't drift. */
export const OWN_COPIES_DESC =
  "Ask for this test's own run of the chain behind a Requires label, instead of sharing one run with every other test that requires it. Ask when this test uses its data up (terminates, deletes, cancels or otherwise changes it so another test could not use it after), or when it needs details the shared run doesn't make, such as an employee born in 1970. Each `stateId` must be one this test requires. `details` sets typed-in text fields of the tests in that chain for this copy only: `{ stateId, key, value }`, where `stateId` is a label in the copied chain and `key` a field its test types in. Only a test without a Provides label may ask. Omit it to share the chain, which is the default."
export const OWN_COPY_DETAILS_DESC =
  "Values for this copy only: `{ stateId, key, value }`. `stateId` is the label of a test in the copied chain, `key` a field that test types in (never a `handOn`, `from` or file field), and `value` what to type there instead."

/** Strict zod schema for one own-copy request, validated at the planner
 * `done`-tool boundary. The rules that need the rest of the plan (a label
 * the test requires, a key the chain declares) are `planLinkIssues`'. */
export const ownCopySchema = z
  .object({
    stateId: z.string().min(1).describe('A Requires label of this test whose chain it runs on its own.'),
    details: z
      .array(
        z
          .object({
            stateId: z.string().min(1).describe('The label of a test in the copied chain.'),
            key: z.string().min(1).describe('A field that test types in.'),
            value: z.string().describe('What to type there for this copy.'),
          })
          .strict(),
      )
      .optional()
      .describe(OWN_COPY_DETAILS_DESC),
  })
  .strict()

/** Defensively read a raw `ownCopies` value as it reaches the shred seam:
 * keep well-formed requests, with their well-formed details, two requests
 * for one label as one. Trims labels and keys; a detail's value is kept
 * as sent. Which labels a test may copy is the save's to decide, once it
 * knows what the test links to. Returns `undefined` when nothing
 * survives, so a test that asks for no copy carries no empty array. Pure. */
export function sanitizeOwnCopies(raw: unknown): IOwnCopy[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: IOwnCopy[] = []
  for (const c of raw) {
    if (!c || typeof c !== 'object') continue
    const rec = c as { stateId?: unknown; details?: unknown }
    const stateId = typeof rec.stateId === 'string' ? rec.stateId.trim() : ''
    if (!stateId) continue
    const details = (Array.isArray(rec.details) ? rec.details : []).flatMap((d: unknown): IOwnCopyDetail[] => {
      if (!d || typeof d !== 'object') return []
      const det = d as { stateId?: unknown; key?: unknown; value?: unknown }
      if (typeof det.stateId !== 'string' || typeof det.key !== 'string' || typeof det.value !== 'string') return []
      const label = det.stateId.trim()
      const key = det.key.trim()
      return label && key ? [{ stateId: label, key, value: det.value }] : []
    })
    // Two requests for one label are one copy, with both lists of details.
    const existing = out.find(o => o.stateId === stateId)
    if (existing) {
      if (details.length > 0) existing.details = [...(existing.details ?? []), ...details]
      continue
    }
    out.push(details.length > 0 ? { stateId, details } : { stateId })
  }
  return out.length > 0 ? out : undefined
}
