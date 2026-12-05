/**
 * RunTemplate — unified Mongoose discriminator model for the three
 * kinds of run configuration: 'replay', 'generation', and 'resume'.
 *
 * Why a single collection with discriminator inheritance rather than
 * three separate collections:
 *
 *   - All three kinds share a common identity (`workspaceId`, `name`,
 *     `kind`, `isDefault`, `variantId`, timestamps). A discriminator
 *     model means one `findById` — the dispatcher's fallback lookup
 *     pattern (try ReplayTemplate, fall back to `app.templates`) goes
 *     away entirely. One ID space, one query.
 *   - The three kinds are FLAVORS of one concern ("how to run this
 *     variant"), not three independent entities. CLAUDE.md: "Two
 *     unrelated concerns in one directory is a smell" — three
 *     collections for the same concern would be three smells.
 *   - Per-kind sub-schemas let callers narrow via `findReplayById` /
 *     `findGenerationById` / `findResumeById` without hitting a cross-
 *     kind row; the base `findById` returns the discriminated union.
 *
 * Schema hierarchy:
 *
 *   RunTemplate (base collection `runtemplates`)
 *     ├── ReplayRunTemplate     (kind: 'replay')
 *     ├── GenerationRunTemplate (kind: 'generation')
 *     └── ResumeRunTemplate     (kind: 'resume')
 *
 * Replaces `domain/replayTemplates/` + the `Application.templates[]`
 * embedded sub-schema in one change.
 *
 * Cascade semantics:
 *   - Workspace delete   → handled by workspace-scoping registry; the
 *                          model is registered in `db/scoped.ts`.
 *   - Application delete → cascade generation + resume templates
 *                          (applicationId match) in
 *                          `domain/applications/` cascade chain.
 *   - Variant delete     → SOFT-ORPHAN all templates via `variantId`:
 *                          stamp `wasOrphaned: true`, null `variantId`.
 *                          Same pattern as the candidateTests cascade.
 */

import mongoose, { Schema, type Document, type Model } from 'mongoose'
import { randomUUID } from 'crypto'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'
import { DEFAULT_PLAYWRIGHT_TIMEOUT_MS, MIN_BROWSER_STEP_TIMEOUT_MS } from '@server/domain/runTemplates/timeoutDefaults.js'

/** Settings only a real `true` or `false` may set. Mongoose would turn
 * `"true"` or `1` into `true`, which must never give the permission
 * "Automatically replace weak checks" gives. */
const BOOLEAN_ONLY_SETTINGS = ['replaceWeakChecks'] as const

/** The first boolean-only setting sent as something else, or undefined.
 * The one rule the template save (`runTemplateRepository`) and a one-run
 * override (`applyRunSettingsOverride`) share. Beside the schema, whose
 * Boolean cast it guards. */
export function nonBooleanSetting(fields: Record<string, unknown>): string | undefined {
  return BOOLEAN_ONLY_SETTINGS.find(key => key in fields && fields[key] !== undefined && typeof fields[key] !== 'boolean')
}

// ── Kind discriminator ─────────────────────────────────────────

export type RunTemplateKind = 'replay' | 'generation' | 'resume'

// ── Pool ───────────────────────────────────────────────────────

/** Which of the three ways of starting a run owns this template.
 * A run starts by hand, on a schedule, or from CI, and all three
 * once read one variant-wide list — so editing a template
 * before a manual run silently changed what tonight's schedule and the
 * next commit's CI run would do.
 *
 * A template belongs to exactly one pool. Only that pool's consumers
 * can list it or point at it, which is what makes it safe for the
 * manual dialog to save edits (slice 2): nothing outside that pool
 * reads the row.
 *
 * NOT to be confused with a Test Data Set's `mode: 'pool'` — unrelated
 * concept on an unrelated model. The `RunTemplatePool` type name is
 * prefixed for exactly that reason. */
export type RunTemplatePool = 'manual' | 'scheduler' | 'ci'

export const RUN_TEMPLATE_POOLS: RunTemplatePool[] = ['manual', 'scheduler', 'ci']

// ── Shared types re-exported for callers ──────────────────────

export type PipelinePhase = 'plan' | 'generate' | 'execute' | 'heal'
export type LogLevel = 'info' | 'debug' | 'trace'
export type CaptureMode = 'off' | 'on-failure' | 'always'
/** The capture choices, the one list the schema and a one-off run's check
 * (`applyRunSettingsOverride`) both read, so a save and a run accept the
 * same values. */
export const CAPTURE_MODES: readonly CaptureMode[] = ['off', 'on-failure', 'always']
export type BrowserType = 'chromium' | 'firefox' | 'webkit'
/** How many rows of a test's Set a run uses. `off` and `single-row` mean
 * the same thing, one row: a run only checks for `all-rows`. The screens
 * offer One row (saved as `off`) and All rows. `single-row` stays valid so
 * templates and API callers that already use it keep working. */
export type TestDataMode = 'off' | 'single-row' | 'all-rows'
export type StabilityExpectation = 'established' | 'volatile'

// ── Base interface ─────────────────────────────────────────────

/** Fields shared across all three kinds. Callers should branch on
 * `kind` to access per-kind fields. */
export interface IRunTemplate extends Document<string> {
  _id: string
  workspaceId: string
  /** Which run configuration flavor this document represents. The
   * Mongoose discriminator key — stored as `kind` on every row. */
  kind: RunTemplateKind
  /** Variant this template is bound to. Required for all kinds.
   * Nulled + `wasOrphaned` stamped on variant delete. */
  variantId: string | null
  /** Application id auto-derived from the variant on save. Required
   * for generation and resume kinds; populated for replay too so
   * application-delete cascade can use a simple `applicationId` filter
   * across all kinds. */
  applicationId: string | null
  name: string
  description?: string
  /** True when the variant-delete cascade ran. `variantId` is null on
   * orphaned rows. The UI surfaces "originally from <deleted variant>."
   * Mirrors the candidateTests cascade pattern. */
  wasOrphaned: boolean
  /** Marks the system default for this variant+kind. Used by the UI
   * to badge defaults and gate deletion of the last default. */
  isDefault: boolean
  /** Which way of starting a run owns this template — see
   * `RunTemplatePool`. Defaults to 'manual'; existing rows are assigned
   * by the `assignRunTemplatePools` boot migration. */
  pool: RunTemplatePool
  /** Pause in ms inserted after each test during the run. Paces
   * back-to-back specs so a rate-limited app under test isn't overwhelmed
   * — the between-tests companion to the per-action `slowMotionMs`. On the
   * base because all three kinds run specs and configure it identically.
   * Default 0 (no pause); additive, no migration. */
  interTestDelayMs?: number
  /** Pause in ms before each action within a test — Playwright's slowMo.
   * Moved onto the templates from the variant's browser
   * config. INTENTIONALLY no schema default so an unset template value
   * stays nullish and the resolve chain falls back
   * `template → variant → env`; a `0` default would shadow the variant's
   * stored value. Additive, no migration. */
  slowMotionMs?: number
  createdAt: Date
  updatedAt: Date
}

// ── Replay kind ────────────────────────────────────────────────

/** A stored replay configuration: which variant, which test
 * selection (suiteId or testCaseIds), and all the execution knobs.
 *
 * This is the promoted shape of the former `ReplayTemplate` model —
 * all fields are carried forward verbatim plus `kind: 'replay'` +
 * the soft-orphan flag (`wasOrphaned`). */
export interface IReplayRunTemplate extends IRunTemplate {
  kind: 'replay'
  // ── Test selection ──
  /** '__all__' for a full-regression sweep, or a specific suite id. */
  suiteId?: string
  /** Cherry-pick override — explicit list of test case ids. */
  testCaseIds?: string[]
  // ── Execution knobs (verbatim carry-forward from ReplayTemplate) ──
  testDataMode: TestDataMode
  healOnFailure: boolean
  playwrightTimeout: number
  /** Per-assertion polling timeout in ms. Default 5000 matches
   * Playwright's own built-in default. Lean reads surface undefined for
   * older docs — downstream is undefined-tolerant. */
  assertionTimeout?: number
  captureTrace: CaptureMode
  captureScreenshot: CaptureMode
  /** When a test's video is kept: the same three choices as traces.
   * Optional, so a template saved before it reads as absent, which the
   * run start treats as 'on-failure' (failures only, as before). Sign-in
   * and data-setup steps keep their video whatever this says. */
  captureVideo?: CaptureMode
  logLevel: LogLevel
  createIssueOnFailure: boolean
  /** When true, the terminal hook dispatches a GitHub Check Run POST
   * to the linked GitHub integration for this workspace on any
   * terminal failure. Only meaningful when the workspace has a
   * `provider: 'github'` CiIntegration AND the triggering run carries
   * `buildMetadata` with `commitSha` + `repo` fields. Default `false`.
   *
   * Generation and Resume kinds do NOT carry this field — those runs
   * do not produce a PR-meaningful pass/fail signal (no fixed test
   * selection, no commit anchor). The dispatch path guards on
   * `template.kind === 'replay'` before reading this. */
  postCheckRunOnFailure: boolean
  browser: BrowserType
  /** Run-health UI gates. Default true. */
  reportConsoleErrors?: boolean
  reportNetworkErrors?: boolean
}

// ── Generation kind ────────────────────────────────────────────

/** A stored generation (discovery) configuration: variant + the
 * full set of discovery-phase knobs lifted verbatim from the
 * former `Application.templates[] IRunTemplate` embedded shape.
 *
 * Promotes generation templates from embedded sub-documents to
 * first-class collection rows. */
export interface IGenerationRunTemplate extends IRunTemplate {
  kind: 'generation'
  // ── Planning / generation knobs (verbatim from IRunTemplate) ──
  aiInstructions?: string
  /** Candidate tests the user explicitly picked in the Discover &
   * Generate dialog. At run time these are materialized into
   * TestCases linked by `candidateTestId` (copied from the UUID — never
   * name-matched), so the per-candidate "tests created" count is exact.
   * Saved on the template because the dialog saves a template and the
   * run fires later; absent on legacy / no-pick templates (additive,
   * no migration). Order is the dialog's priority order. */
  pickedCandidateIds?: string[]
  /** Test Data Sets the tester picked under "Test Data Sets to use". While
   * OttoTester explores it fills fields from them, and each new test reads
   * one of them when it runs. Only the template's own variant's Sets: the
   * route refuses others on save, and the run start drops any that are gone
   * or belong elsewhere (a run from the dialog sends unsaved settings).
   * Absent on templates saved before the field existed; additive. */
  testDataSetIds?: string[]
  maxTestCases?: number
  playwrightTimeout?: number
  /** The longest one browser action may take while this run plans or
   * writes tests, in ms: "Time limit per browser action". Absent on
   * templates saved before it existed; the run start then uses the
   * default, never more than `playwrightTimeout` (see
   * `effectiveBrowserStepTimeoutMs`). The save refuses a value above
   * `playwrightTimeout` (`runTemplateRepository`). Null when a save
   * cleared it, which reads the same as absent. */
  browserStepTimeout?: number | null
  assertionTimeout?: number
  phases?: PipelinePhase[]
  captureTrace?: CaptureMode
  /** Same contract as on replay templates. */
  captureVideo?: CaptureMode
  logLevel?: LogLevel
  testDataMode?: TestDataMode
  /** When true, the planner derives each fill field's distinct
   * VALID input classes and provisioning seeds one Test Data row per class.
   * The discovery template's "Add input variations" toggle. Default false;
   * additive, no migration. */
  addInputVariations?: boolean
  /** The Create Tests template's "Automatically plan prerequisite tests"
   * checkbox (ADR 0041). On, the planner plans prerequisite tests and its
   * step limit doubles; off, each test sets up its own data and the limit
   * is per-test steps times tests asked for. Default true. Optional, so a
   * template saved before it reads as on, with no data update. Reads that
   * skip schema defaults treat absent as true. */
  planPrerequisiteTests?: boolean
  /** The Create Tests template's "Automatically replace weak checks". Off,
   * a weak check the person typed in the Agent Prompt is kept as written
   * and only scored; on, the planner may replace it. Default false;
   * additive, no migration. A template saved before it reads as off. */
  replaceWeakChecks?: boolean
  /** Feature-stability expectation. Biases healer
   * aggressiveness. Absent → treated as 'established'. */
  stabilityExpectation?: StabilityExpectation
  /** Run-health UI gates. Default true. */
  reportConsoleErrors?: boolean
  reportNetworkErrors?: boolean
}

// ── Resume kind ────────────────────────────────────────────────

/** A stored resume-incomplete-work configuration. Wires into
 * `checkpoint.getIncomplete(applicationId, variantId, phase)`.
 * Optional `phaseFilter` narrows which checkpointed phases to
 * resume. */
export interface IResumeRunTemplate extends IRunTemplate {
  kind: 'resume'
  aiInstructions?: string
  playwrightTimeout?: number
  /** The longest one browser action may take while this run plans or
   * writes tests, in ms: "Time limit per browser action". Absent on
   * templates saved before it existed; the run start then uses the
   * default, never more than `playwrightTimeout` (see
   * `effectiveBrowserStepTimeoutMs`). The save refuses a value above
   * `playwrightTimeout` (`runTemplateRepository`). Null when a save
   * cleared it, which reads the same as absent. */
  browserStepTimeout?: number | null
  assertionTimeout?: number
  captureTrace?: CaptureMode
  /** Same contract as on replay templates. */
  captureVideo?: CaptureMode
  logLevel?: LogLevel
  testDataMode?: TestDataMode
  /** Limit which checkpointed phases to resume. When absent, all
   * incomplete phases are resumed. */
  phaseFilter?: PipelinePhase[]
  /** How many incomplete test cases one resume pass generates, oldest
   * first. Resume is deliberately batched — a pass takes a slice and
   * logs how many remain — but until now the slice size was not
   * settable on a resume template, so it always fell through to the
   * request default of 1 and a multi-case plan needed one pass per
   * case. Mirrors the same field on the generation kind. */
  maxTestCases?: number
  /** Run-health UI gates. Default true. */
  reportConsoleErrors?: boolean
  reportNetworkErrors?: boolean
}

// ── Discriminated union ────────────────────────────────────────

/** Discriminated union returned by `findById`. Callers branch on
 * `template.kind` to access per-kind fields, or use the narrowed
 * helpers (`findReplayById`, etc.) when they know the expected kind. */
export type AnyRunTemplate =
  | IReplayRunTemplate
  | IGenerationRunTemplate
  | IResumeRunTemplate

// ── Base schema (shared fields) ────────────────────────────────

const RunTemplateBaseSchema = new Schema<IRunTemplate>(
  {
    _id: { type: String, default: () => randomUUID() },
    workspaceId: WORKSPACE_ID_FIELD,
    variantId: {
      type: String,
      default: null,
      index: true,
      // Conditional invariant: variantId is REQUIRED at creation time;
      // it may be null ONLY on rows that have been soft-orphaned by the
      // variant-deletion cascade (wasOrphaned: true). The orphan-cascade
      // write path goes through `findOneAndUpdate` (which does not run
      // validators by default), so this validator fires for normal
      // `save()` / `Model.create()` calls — the surface that would
      // otherwise let a caller create an invalid row that wouldn't
      // appear in variant-scoped lists.
      // Mongoose's validator-`this` is HydratedDocument | Query depending
      // on the entry point (save vs runValidators-on-update). Cast inside
      // so the schema's static type doesn't have to over-promise the shape;
      // the runtime read on `wasOrphaned` is the load-bearing thing.
      validate: {
        validator: function (value: string | null): boolean {
          const doc = this as { wasOrphaned?: boolean }
          return Boolean(doc.wasOrphaned) || Boolean(value)
        },
        message: 'variantId is required unless wasOrphaned is true',
      },
    },
    applicationId: { type: String, default: null, index: true },
    name: { type: String, required: true },
    description: String,
    wasOrphaned: { type: Boolean, default: false },
    isDefault: { type: Boolean, default: false },
    // Which way of starting a run owns this template. Defaults
    // to 'manual' so a create from the manual surfaces needs no extra
    // field; the scheduler and CI surfaces pass their pool explicitly.
    // Deliberately NOT indexed: three values is poor selectivity, and
    // every pool query also carries `variantId` or `workspaceId`, both
    // of which are indexed already.
    pool: {
      type: String,
      enum: RUN_TEMPLATE_POOLS,
      default: 'manual',
    },
    // Between-tests pause (ms). Default 0; existing rows read as
    // undefined and downstream coalesces to 0, so no migration is needed.
    interTestDelayMs: { type: Number, default: 0 },
    // Per-action slow-motion (ms). NO default on purpose:
    // an unset value must stay nullish so the resolve chain falls back to
    // the variant's stored value (`request ?? variant ?? env`).
    slowMotionMs: { type: Number },
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now },
  },
  {
    discriminatorKey: 'kind',
    collection: 'runtemplates',
  },
)

// ── Base model ─────────────────────────────────────────────────

/** The base RunTemplate model. Used directly only for cross-kind
 * queries (e.g. the soft-orphan cascade on variant delete). Callers
 * that know the expected kind should use the discriminator models
 * below.
 *
 * Guarded against test-environment re-registration: vitest reloads
 * modules between worker files, and any test path that lands here a
 * second time would otherwise throw `OverwriteModelError`. The
 * `mongoose.models.RunTemplate ?? ...` pattern returns the already-
 * compiled model when present, registers it the first time only. */
export const RunTemplate = (mongoose.models.RunTemplate as Model<IRunTemplate> | undefined)
  ?? mongoose.model<IRunTemplate>('RunTemplate', RunTemplateBaseSchema)

// ── Replay discriminator schema ────────────────────────────────

const ReplayRunTemplateSchema = new Schema<IReplayRunTemplate>({
  suiteId: String,
  testCaseIds: [String],
  testDataMode: {
    type: String,
    // `off` and `single-row` both mean one row; see `TestDataMode`.
    enum: ['off', 'single-row', 'all-rows'],
    default: 'off',
  },
  healOnFailure: { type: Boolean, default: false },
  playwrightTimeout: { type: Number, default: DEFAULT_PLAYWRIGHT_TIMEOUT_MS },
  // Per-assertion polling timeout. Default 5000 matches
  // Playwright's own built-in. Lean reads skip the schema default
  // (surface as undefined); downstream is undefined-tolerant.
  assertionTimeout: { type: Number, default: 5000 },
  captureTrace: {
    type: String,
    enum: ['off', 'on-failure', 'always'],
    default: 'on-failure',
  },
  // When a test's video is kept. A template saved before this field
  // reads as absent through lean reads; the run start treats that as
  // 'on-failure', today's behavior. Required so a save can't store null,
  // which the enum check lets through and a one-off run refuses; the
  // default still fills it on create.
  captureVideo: {
    type: String,
    enum: CAPTURE_MODES,
    default: 'on-failure',
    required: true,
  },
  captureScreenshot: {
    type: String,
    enum: ['off', 'on-failure', 'always'],
    default: 'on-failure',
  },
  logLevel: {
    type: String,
    enum: ['info', 'debug', 'trace'],
    default: 'info',
  },
  createIssueOnFailure: { type: Boolean, default: false },
  // Reporter flag for the GitHub Check Run stub.
  // Default false; only present on the 'replay' discriminator.
  postCheckRunOnFailure: { type: Boolean, default: false },
  browser: {
    type: String,
    enum: ['chromium', 'firefox', 'webkit'],
    default: 'chromium',
    required: true,
  },
  // Run-health UI gates. Default FALSE as of the capture-on-all-
  // tests rework: turning a flag on forces full Playwright traces for every
  // test in the run (so passing tests can be inspected too), which costs
  // storage — so it's opt-in per template, not on by default. Existing rows
  // keep whatever they had stored (no migration).
  reportConsoleErrors: { type: Boolean, default: false },
  reportNetworkErrors: { type: Boolean, default: false },
})

// Discriminator registration: same guard as the base model — Mongoose
// throws `OverwriteModelError` if the discriminator is registered twice
// in the same process. The discriminator map lives on the base model.
export const ReplayRunTemplate = (RunTemplate.discriminators?.replay as Model<IReplayRunTemplate> | undefined)
  ?? RunTemplate.discriminator<IReplayRunTemplate>('replay', ReplayRunTemplateSchema)

// ── Generation discriminator schema ───────────────────────────

const GenerationRunTemplateSchema = new Schema<IGenerationRunTemplate>({
  aiInstructions: String,
  // User-picked candidate ids, materialized into linked
  // TestCases at run time. `default: undefined` (not `[]`) so a lean
  // read of a no-pick template surfaces `undefined`, keeping "never
  // picked" distinct from "picked then cleared".
  pickedCandidateIds: { type: [String], default: undefined },
  // Picked Test Data Sets. `default: undefined` for the same reason as
  // the picks above: a template that never picked reads as absent.
  testDataSetIds: { type: [String], default: undefined },
  maxTestCases: { type: Number, default: 1 },
  playwrightTimeout: { type: Number, default: DEFAULT_PLAYWRIGHT_TIMEOUT_MS },
  // "Time limit per browser action", in ms. No schema default on purpose:
  // Mongoose would fill one into older rows when it loads them, and a
  // stored 120000 above a chosen per-test limit of 60000 would then read
  // as a choice nobody made. Absent means the default, never above the
  // per-test limit (`effectiveBrowserStepTimeoutMs`). The upper bound is
  // the per-test limit, which a field validator can't see on a partial
  // update, so the repository checks it.
  browserStepTimeout: { type: Number, min: MIN_BROWSER_STEP_TIMEOUT_MS },
  // Same contract as replay. Default 5000; lean reads surface
  // undefined; downstream omits the expect block → Playwright's 5000
  // built-in applies. Future arithmetic sites must coalesce (`?? 5000`).
  assertionTimeout: { type: Number, default: 5000 },
  phases: {
    type: [String],
    enum: ['plan', 'generate', 'execute', 'heal'],
    default: ['plan', 'generate', 'execute', 'heal'],
  },
  captureTrace: {
    type: String,
    enum: ['off', 'on-failure', 'always'],
    default: 'on-failure',
  },
  // When a test's video is kept. A template saved before this field
  // reads as absent through lean reads; the run start treats that as
  // 'on-failure', today's behavior. Required so a save can't store null,
  // which the enum check lets through and a one-off run refuses; the
  // default still fills it on create.
  captureVideo: {
    type: String,
    enum: CAPTURE_MODES,
    default: 'on-failure',
    required: true,
  },
  logLevel: {
    type: String,
    enum: ['info', 'debug', 'trace'],
    default: 'info',
  },
  testDataMode: {
    type: String,
    // `off` and `single-row` both mean one row; see `TestDataMode`.
    enum: ['off', 'single-row', 'all-rows'],
    default: 'off',
  },
  // The "Add input variations" toggle. Default false; additive.
  addInputVariations: { type: Boolean, default: false },
  // "Automatically plan prerequisite tests". Default true; additive.
  planPrerequisiteTests: { type: Boolean, default: true },
  // "Automatically replace weak checks". Default false; additive.
  replaceWeakChecks: { type: Boolean, default: false },
  // Drives healer aggressiveness. No default: missing means
  // 'established' at read time; no migration needed.
  stabilityExpectation: {
    type: String,
    enum: ['established', 'volatile'],
  },
  // Run-health UI gates. Default FALSE (opt-in) — turning either on
  // forces full traces for every test in the run; storage cost is per-template.
  reportConsoleErrors: { type: Boolean, default: false },
  reportNetworkErrors: { type: Boolean, default: false },
})

export const GenerationRunTemplate = (RunTemplate.discriminators?.generation as Model<IGenerationRunTemplate> | undefined)
  ?? RunTemplate.discriminator<IGenerationRunTemplate>('generation', GenerationRunTemplateSchema)

// ── Resume discriminator schema ────────────────────────────────

const ResumeRunTemplateSchema = new Schema<IResumeRunTemplate>({
  aiInstructions: String,
  playwrightTimeout: { type: Number, default: DEFAULT_PLAYWRIGHT_TIMEOUT_MS },
  // Same contract as on generation templates above.
  browserStepTimeout: { type: Number, min: MIN_BROWSER_STEP_TIMEOUT_MS },
  assertionTimeout: { type: Number, default: 5000 },
  captureTrace: {
    type: String,
    enum: ['off', 'on-failure', 'always'],
    default: 'on-failure',
  },
  // When a test's video is kept. A template saved before this field
  // reads as absent through lean reads; the run start treats that as
  // 'on-failure', today's behavior. Required so a save can't store null,
  // which the enum check lets through and a one-off run refuses; the
  // default still fills it on create.
  captureVideo: {
    type: String,
    enum: CAPTURE_MODES,
    default: 'on-failure',
    required: true,
  },
  logLevel: {
    type: String,
    enum: ['info', 'debug', 'trace'],
    default: 'info',
  },
  testDataMode: {
    type: String,
    // `off` and `single-row` both mean one row; see `TestDataMode`.
    enum: ['off', 'single-row', 'all-rows'],
    default: 'off',
  },
  phaseFilter: {
    type: [String],
    enum: ['plan', 'generate', 'execute', 'heal'],
  },
  // Default 1 preserves the previous behavior exactly: existing resume
  // templates fell through to the request-level `?? 1`, so nothing changes
  // for them until an operator raises it.
  maxTestCases: { type: Number, default: 1 },
  // Run-health UI gates. Default FALSE (opt-in) — turning either on
  // forces full traces for every test in the run; storage cost is per-template.
  reportConsoleErrors: { type: Boolean, default: false },
  reportNetworkErrors: { type: Boolean, default: false },
})

export const ResumeRunTemplate = (RunTemplate.discriminators?.resume as Model<IResumeRunTemplate> | undefined)
  ?? RunTemplate.discriminator<IResumeRunTemplate>('resume', ResumeRunTemplateSchema)
