import mongoose, { Schema, Document } from 'mongoose'
import { randomUUID } from 'crypto'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'

export type TestIntent = 'happy-path' | 'negative' | 'edge-case'

/** The three kinds as an array, for the places that need to enumerate
 * rather than narrow — a Mongoose `enum`, a route validator, an "all of
 * them" default. Declared beside the type so the two cannot
 * drift; `satisfies` makes a mismatch a compile error rather than a
 * runtime surprise.
 *
 * Collapsed from five to three: the old `validation` and
 * `error-handling` were sub-cases of `negative` (they overlapped it,
 * breaking MECE), so they fold in. `happy-path` is labeled "Positive"
 * in the UI; the stored value is kept to avoid churning ~15 call sites
 * for an identifier no user reads. Classification is edge-first: if the
 * point of the test is a boundary it is `edge-case`; else correct values
 * expecting success is `happy-path`; else (bad input, or the app should
 * refuse or error) is `negative`. */
export const TEST_INTENTS = [
  'happy-path',
  'negative',
  'edge-case',
] as const satisfies readonly TestIntent[]

export type TestPlanType = 'smoke' | 'regression' | 'accessibility' | 'exploratory' | 'custom'

export type TestCategoryName = 'crud' | 'search' | 'accessibility' | 'readability' | 'performance' | 'navigation' | 'ui'

/**
 * TestCaseStatus — workflow state of a test case (NOT execution result).
 *
 * Workflow states:
 * - planned: Test case spec exists (from planner), no script yet
 * - scripted: Playwright script written (from generator), ready for execution
 * - blocked: Cannot proceed (real app issue, healer returned fixed:false)
 *
 * Note: Execution results (passed/failed) are tracked on TestScript
 * via lastPassedAt/lastFailedAt, NOT here. State only changes when
 * action completes (no in-progress states like 'generating', 'executing').
 */
export type TestCaseStatus = 'planned' | 'scripted' | 'blocked'

export type TestCasePriority = 'P0' | 'P1' | 'P2' | 'P3'

/**
 * MCP step + typed-assertion shapes live in the
 * Mongoose-free `./mcpStep.js` module so migrations and their unit
 * tests can import the `MCP_STEP_SCHEMA_VERSION` constant and the
 * `TypedAssertion` type without dragging in the schema construction in
 * this file. Re-exported here so existing `from './TestPlan.js'`
 * imports of `IMcpStep` / `TypedAssertion` / `renderAssertion` etc.
 * keep working unchanged.
 */
export type {
  IMcpStep,
  TypedAssertion,
  TypedAssertionGenerationContext,
  ObservedLocator,
  ObservedLocatorKind,
} from './mcpStep.js'
export {
  TYPED_ASSERTION_KINDS,
  NUMBER_MEASURES,
  NUMBER_COMPARE_OPS,
  OBSERVED_LOCATOR_KINDS,
  MCP_STEP_SCHEMA_VERSION,
  renderAssertion,
  observedLocatorSchema,
  typedAssertionGenerationContextSchema,
} from './mcpStep.js'

/**
 * Snapshot captured during test case planning — represents page state at a specific step.
 */
export interface ITestCaseSnapshot {
  stepIndex: number       // which step this snapshot follows (0 = after navigation)
  url: string             // page URL at this point
  snapshot: string        // aria snapshot of page state
  capturedAt: Date
}

/**
 * TestCase specs now live in the standalone `testcases` collection — see
 * `server/src/db/models/TestCase.ts`. The `IPlanTestCase`
 * interface used to be an embedded-subdocument shape on TestPlan; its
 * equivalent is now `TestCaseRow` in TestCase.ts.
 */

export interface IPlanPage {
  url: string
  purpose: string
  fingerprint: string
  visited?: boolean
  classification?: 'in-scope' | 'out-of-scope'
  classificationReason?: string
  // Snapshots moved to Variant.pages[] — the variant owns page metadata
}

export interface IPlanWorkflow {
  name: string
  pageUrls: string[]
  description: string
}

/**
 * Snapshot of one input row consumed during script generation. One
 * entry per (set, row) the generator's exploration
 * actually used to fill form data. `valuesSnapshot` is a frozen copy
 * of the row's columns AS THEY WERE at generation — the live row may
 * be edited later, but the auditor needs the snapshot to cross-check
 * whether an assertion's hardcoded literal matches a value the agent
 * itself entered.
 *
 * `setId` carries `'__row__'` for the per-test-case row; the
 * `expectedValuesSets` array uses actual SharedDataSet ids. Asymmetric on purpose — the per-test-case
 * row has no set identity of its own.
 */
export interface IPlanInputRow {
  setId: string
  rowId: string
  valuesSnapshot: Record<string, string>
  claimedAt: Date
}

/** Snapshot of one expected-values set captured at generation time.
 * Older generations filled this array per assertion sourced from an
 * `expected-values` Shared Data Set, read through a
 * `readExpectedValues(setId)` runtime helper. That helper is retired
 * and nothing writes the array now. The two arrays are siblings under
 * `generationContext` so the `derivedFrom.source` discriminator on a
 * TypedAssertion maps cleanly to one of them. */
export interface IPlanExpectedValuesSet {
  setId: string
  valuesSnapshot: Record<string, string>
  capturedAt: Date
}

/** Snapshot of one inputs set captured at generation time.
 * Sibling to `IPlanExpectedValuesSet` — same shape, different semantic
 * role: this carries the per-test inputs sharedSet's entries (form-
 * fill values the generator entered), where the expected-values
 * snapshot carries assertion outputs. */
export interface IPlanInputsSet {
  setId: string
  valuesSnapshot: Record<string, string>
  capturedAt: Date
}

/** Per-TestPlan generation-time provenance. All three arrays are
 * defined in the schema. The generator populates `inputRows`; only
 * older generations wrote `expectedValuesSets` and `inputSets`.
 * Optional at the plan level — older plans (and any
 * plan whose generation never wrote a snapshot) round-trip without
 * the field. */
export interface IPlanGenerationContext {
  inputRows: IPlanInputRow[]
  expectedValuesSets: IPlanExpectedValuesSet[]
  inputSets: IPlanInputsSet[]
}

export interface ITestPlan extends Document<string> {
  _id: string                       // UUID
  workspaceId: string
  applicationId: string
  variantId: string

  /**
   * Plan name, distinguishes multiple plans within a single variant.
   * Defaults to 'Default' for variants that have only ever had one plan.
   * Unique per (applicationId, variantId, name).
   */
  name: string
  description?: string
  type?: TestPlanType

  /** Overview from Playwright planner format */
  overview?: string

  pages: IPlanPage[]
  visitQueue: string[]
  workflows: IPlanWorkflow[]
  fingerprint: string

  /** Track which workflow generated this plan */
  generatedBy?: 'planner-v1' | 'playwright-mcp'

  /** Generation-time provenance snapshot. What input
   * rows + expected-values sets the generator OBSERVED when writing
   * the scripts under this plan. Absent on plans whose generation
   * pre-dates this field or whose generation never produced an input
   * snapshot. The auditor reads this alongside per-assertion
   * `derivedFrom` (on TypedAssertion) to verify input-derived
   * assertions actually reference the named variables in the spec
   * code rather than hardcoding the observed literals. */
  generationContext?: IPlanGenerationContext

  createdByRunId: string
  updatedByRunId?: string
  createdAt: Date
  updatedAt: Date
}

const PlanPageSchema = new Schema<IPlanPage>({
  url: { type: String, required: true },
  purpose: { type: String, default: '' },
  fingerprint: { type: String, default: '' },
  visited: Boolean,
  classification: { type: String, enum: ['in-scope', 'out-of-scope'] },
  classificationReason: String,
}, { _id: false })

const PlanWorkflowSchema = new Schema<IPlanWorkflow>({
  name: { type: String, required: true },
  pageUrls: [String],
  description: { type: String, default: '' },
}, { _id: false })

/** Persisted shape for one captured input row.
 *
 * `valuesSnapshot` is `Mixed` because Mongoose's typed Map subdoc
 * needs a schema for each entry; the values are operator-supplied
 * strings of arbitrary shape (extractor field names like `email`,
 * `quantity`, etc.), so a flat `Mixed` keeps the persist path simple
 * and lossless. The strict shape lives in `IPlanInputRow` above and
 * is enforced by callers, not by the schema. */
const PlanInputRowSchema = new Schema<IPlanInputRow>({
  setId: { type: String, required: true },
  rowId: { type: String, required: true },
  valuesSnapshot: { type: Schema.Types.Mixed, required: true, default: () => ({}) },
  claimedAt: { type: Date, required: true, default: Date.now },
}, { _id: false })

/** Persisted shape for one captured expected-values set. Only older
 * generations wrote these; nothing writes them now. */
const PlanExpectedValuesSetSchema = new Schema<IPlanExpectedValuesSet>({
  setId: { type: String, required: true },
  valuesSnapshot: { type: Schema.Types.Mixed, required: true, default: () => ({}) },
  capturedAt: { type: Date, required: true, default: Date.now },
}, { _id: false })

/** Persisted shape for one captured inputs set. Sibling to
 * `PlanExpectedValuesSetSchema`. */
const PlanInputsSetSchema = new Schema<IPlanInputsSet>({
  setId: { type: String, required: true },
  valuesSnapshot: { type: Schema.Types.Mixed, required: true, default: () => ({}) },
  capturedAt: { type: Date, required: true, default: Date.now },
}, { _id: false })

const PlanGenerationContextSchema = new Schema<IPlanGenerationContext>({
  inputRows: { type: [PlanInputRowSchema], default: () => [] },
  // Expected-values sets. Only older generations filled it, from an
  // expected-values Shared Data Set. Nothing writes it now.
  expectedValuesSets: { type: [PlanExpectedValuesSetSchema], default: () => [] },
  // Inputs sets. Sibling to `expectedValuesSets`. Only older
  // generations filled it, and only when they saw `.fill` literals
  // worth seeding. Nothing writes it now.
  inputSets: { type: [PlanInputsSetSchema], default: () => [] },
}, { _id: false })

const TestPlanSchema = new Schema<ITestPlan>({
  _id: { type: String, default: () => randomUUID() },
  workspaceId: WORKSPACE_ID_FIELD,
  applicationId: { type: String, required: true, index: true },
  variantId: { type: String, required: true, index: true },

  name: { type: String, required: true, default: 'Default' },
  description: String,
  type: {
    type: String,
    enum: ['smoke', 'regression', 'accessibility', 'exploratory', 'custom'],
  },

  overview: { type: String },

  pages: [PlanPageSchema],
  visitQueue: [String],
  workflows: [PlanWorkflowSchema],
  fingerprint: { type: String, default: '' },

  /** Track which workflow generated this plan */
  generatedBy: {
    type: String,
    enum: ['planner-v1', 'playwright-mcp'],
  },

  // Generation-time provenance. Optional; the
  // generator writes here after a successful spec emission, but
  // existing plans round-trip without the field.
  generationContext: { type: PlanGenerationContextSchema, default: undefined },

  createdByRunId: { type: String, required: true },
  updatedByRunId: String,
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
})

// Unique compound index replaces the old composite-key constraint.
// Multiple plans per variant are supported as long as names are distinct.
TestPlanSchema.index({ applicationId: 1, variantId: 1, name: 1 }, { unique: true })

export const TestPlan = mongoose.model<ITestPlan>('TestPlan', TestPlanSchema)
