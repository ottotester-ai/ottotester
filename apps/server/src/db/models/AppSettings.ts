/**
 * AppSettings — app-global singleton sidecar for operator/runtime config.
 *
 * Parallel in shape to `OrganizationSettings` but scoped to the app as
 * a whole rather than per-org. Holds operator-tunable config keys that
 * apply across every org/workspace (per-agent model defaults, runtime
 * feature flags, pricing overrides etc.). There is exactly one row in
 * this collection, pinned by a hardcoded `_id = 'app'` sentinel so the
 * singleton invariant can't be violated even under concurrent first-
 * read upserts.
 *
 * ## Layering deviation (documented, intentional)
 *
 * `OrganizationSettings`'s parallel surface is split across three
 * files: model in `db/models/`, repository in `domain/orgs/settings/`,
 * resolver in `application/budgets/`. Track C's brief was "ONE new file"
 * — so the model, lazy accessor, resolver helper, AND sync cache are all
 * co-located here. The shape kept here is *minimally* compatible with a
 * future split — `getAppSettings()` is the get-or-create primitive,
 * `getAppSetting`/`getCachedAppSettings` are the cascade helpers, and
 * consumers should treat them as the public API regardless of which
 * layer they end up in.
 *
 * ## Singleton invariant
 *
 * The `_id` sentinel is the bottom line of defense — even if a caller
 * bypasses `getAppSettings()` and writes directly with no `_id`, MongoDB
 * would generate an ObjectId and (in the absence of a unique index)
 * happily store a second row. The lazy accessor below always passes
 * `_id: SINGLETON_ID`, and the upsert filter is keyed on that id, so
 * two concurrent first-time readers atomically converge on the same row.
 *
 * ## Sync cache
 *
 * Three readers (`resolveAgentConfig`, the
 * default-run-budgets path in the budgets resolver, and the email
 * subject/sender resolution) need to consult AppSettings synchronously
 * — they're called from hot paths where awaiting a Mongo round-trip on
 * every call would be unacceptable, and several are themselves sync
 * functions whose signatures we don't want to upend. So AppSettings
 * runs a single in-process snapshot:
 *
 *   - `loadAppSettingsCache()` reads the singleton doc once and stores
 *     a POJO snapshot. Called from `index.ts` boot after the Mongo
 *     connection is up, and again from the `PUT /api/admin/appSettings`
 *     handler after a successful write so live mutations propagate
 *     without a server restart.
 *   - `getCachedAppSettings()` returns the snapshot synchronously, or
 *     `null` if the cache hasn't been populated yet. Consumers must
 *     tolerate `null` (and fall through to env / built-in) so the
 *     pre-boot window can't crash the pipeline.
 *
 * This is a deliberate simplicity choice — no TTL, no per-key
 * subscriptions, no cross-process invalidation. The only writer is
 * the admin PUT route which calls `loadAppSettingsCache()` inline; in
 * a multi-replica deploy, peer replicas pick up the new value at most
 * one restart later (acceptable for operator-tunable knobs that change
 * minutes-to-days apart, not seconds).
 */
import mongoose, { Schema, Document } from 'mongoose'
import { AgentModelDefaultsSchema } from './agentModelSchemas.js'
import {
  ORG_TIERS,
  type OrgTier,
  type IOrgLimitOverride,
} from '@server/db/models/OrganizationSettings.js'
import { DEFAULT_MAX_INPUT_CLASSES_PER_FIELD } from './plannedDataField.js'
import { encryptSecret, decryptSecret } from '@server/infrastructure/crypto/secretField.js'

/** Sentinel `_id` for the singleton row. Exported so tests can assert
 * the lazy accessor uses it. Constant rather than computed so a typo
 * (e.g. `'App'` vs `'app'`) is a compile error, not a runtime
 * duplicate row. */
export const APP_SETTINGS_SINGLETON_ID = 'app'

/** Per-agent provider+model+temperature triple. All fields optional so
 * an operator can pin just one agent's model and leave the rest on
 * env/default, and can pin temperature without pinning model (or vice
 * versa). Empty strings are treated as unset by the resolver — a
 * half-filled admin form shouldn't override env with `''`. */
export interface IAgentModelOverride {
  /** SDK provider id — `openai`, `anthropic`, `google`, etc. Joined
   * with `model` as `provider:model` to form the model spec the agent
   * resolver expects. */
  provider?: string
  /** Model id within the provider — `gpt-5.4-mini`, `claude-3-5-sonnet`,
   * etc. */
  model?: string
  /** Sampling temperature. Sits between the per-run override and the
   * `<AGENT>_TEMPERATURE` env var in `resolveAgentConfig`'s temperature
   * chain. `undefined` means the doc tier doesn't pin a value and the
   * cascade falls through to env. */
  temperature?: number
}

/** Per-agent model defaults. Keyed by agent name; every agent the
 * admin UI surfaces is listed here (planner, generator, healer,
 * analyzer, auditor, scanner, proposer). Two legacy env-var names
 * carry forward unchanged for back-compat — see
 * `resolveAgentConfig.ts`'s `AGENT_ENV_PREFIX` for the mapping:
 *
 *   - `analyzer` → `EXTRACTOR_MODEL` / `EXTRACTOR_TEMPERATURE`
 *   - `proposer` → `CANDIDATE_PROPOSER_MODEL` /
 *                  `CANDIDATE_PROPOSER_TEMPERATURE`
 *
 * The proposer is the first non-agent-loop entry here (it's a
 * one-shot `generateObject` extractor, not a multi-turn agent
 * loop) — the model-resolution surface is uniform across both
 * operational shapes. */
export interface IAgentModelDefaults {
  planner?: IAgentModelOverride
  generator?: IAgentModelOverride
  healer?: IAgentModelOverride
  analyzer?: IAgentModelOverride
  auditor?: IAgentModelOverride
  scanner?: IAgentModelOverride
  proposer?: IAgentModelOverride
  refiner?: IAgentModelOverride
  dedupJudge?: IAgentModelOverride
}

/** Planner RAG-augmentation knobs.
 *
 * Every field optional so an operator can pin one and leave the
 * rest on env / built-in. Lives as a separate field group rather
 * than inside `features` because it carries numeric tuning knobs
 * (similarity threshold, K cap, char cap) alongside the boolean
 * kill switch — bundling all four under the same UI section keeps
 * the admin surface coherent.
 *
 * Cascade: `AppSettings.plannerRag.*` (this) > env var > built-in.
 * Each resolver in `application/pipeline/plannerRagConfig.ts`
 * walks the chain at call time so admin edits take effect on the
 * next planner kickoff without a server restart. */
export interface IPlannerRagConfig {
  /** Kill switch. When `false`, the planner reverts to Slice 2's
   * raw `## REFERENCE DOCUMENTS` injection path; when `true`
   * (default), retrieval-driven candidates + background context
   * are injected. Operator-tunable for emergency rollback if 3B
   * regresses output quality. */
  augmentationEnabled?: boolean
  /** Cosine similarity threshold for "match." Top-K candidates
   * below this score are filtered out before injection. Range
   * [0, 1]; 0.55 is the conservative default. Tuned empirically
   * via the `candidateRetrievals` analytics log. */
  similarityThreshold?: number
  /** Hard cap on injected candidates per planner run. Final K is
   * `min(maxTestCases, hardKCap)` then threshold-filtered. 15 is
   * the default safety bound for rich-doc apps where retrieval
   * could otherwise surface 30+ matches. Must be > 0. */
  hardKCap?: number
  /** Character budget for the concatenated `backgroundContext`
   * block injected on every run. Truncate-longest-first when the
   * sum across all reference docs exceeds this. 5000 chars is the
   * default — ~1500 tokens, bounded against prompt bloat. */
  backgroundTotalCapChars?: number
}

/** App-level fallback for the per-org `runBudgets`. Mirrors the shape of
 * `IRunBudgets` (in OrganizationSettings) but lives one layer further
 * out: an org's explicit setting wins, then env-as-ceiling, then THIS
 * (the app-wide default the operator picked), then the hardcoded
 * `DEFAULT_RUN_BUDGETS` floor. Every field is optional so the operator
 * can override one budget without setting the others. */
export interface IDefaultRunBudgets {
  iterationsPerTestCase?: number
  iterationsPerScript?: number
  iterationsPerHeal?: number
}

/** App-level operator overrides for the agent-runtime context + retry
 * caps that drive resent-history token cost. Mirrors
 * `IDefaultRunBudgets`'s shape and cascade position: a superadmin value
 * here wins over the matching env var, which wins over the built-in
 * default. Every field optional so one cap can be tuned without the
 * others. Read at runtime via `resolveAgentRuntimeCaps()` (doc tier) +
 * the full-cascade helpers in `application/agents/resolveAgentConfig`. */
export interface IAgentRuntimeCaps {
  /** Recent browser snapshots kept un-stubbed in agent history (≥1).
   *  Built-in default 3. Lower = cheaper, fewer recent pages remembered. */
  snapshotWindow?: number
  /** Character size at which old non-snapshot tool results start getting
   *  trimmed (≥1000). Built-in default 70000; the 100K `MAX_CONTEXT_CHARS`
   *  hard cap remains the backstop ceiling. */
  contextSoftTrimChars?: number
  /** Generator silent-done / typecheck retry attempts per test case (≥1).
   *  Built-in default 3. Each attempt still bounded by the iteration budget. */
  generatorRetryBudget?: number
  /** Seconds the agent loop waits for one model call before aborting it
   *  (30–600). Built-in default 180. Unlike the caps above, its env var
   *  (`MAX_AGENT_LLM_CALL_SECONDS`) is a fallback with a looser floor, not
   *  the same rule: see `resolveAgentLlmCallSeconds`. */
  llmCallSeconds?: number
}

/** App-level override of the semantic test-similarity threshold.
 * One knob drives BOTH seams: the run-time dedup gate
 * (`resolveSemanticDedupThreshold`) and the candidate-picker coverage
 * badge. Cascade mirrors the others: this doc value wins over the
 * `TESTCASE_SEMANTIC_DEDUP_THRESHOLD` env var, which wins over the
 * built-in 0.88. */
export interface ITestSimilarity {
  /** Cosine (0–1) at/above which two tests count as the same scenario.
   *  Built-in default 0.88. Higher = stricter (fewer dups flagged). */
  duplicateThreshold?: number
  /** When true (default), a top-1 match at/above the threshold
   *  ESCALATES to the LLM dedup judge instead of auto-suppressing on the
   *  score alone; only a `same` verdict suppresses. `false` reproduces the
   *  older behavior byte-for-byte (auto-suppress at threshold, zero
   *  LLM calls). Absent = ON. */
  judgeEnabled?: boolean
}

/** Input-variations knobs. One knob today: the per-field cap on how
 * many VALID input classes the planner derives when "Add input variations"
 * is on. A quality/cost lever (each extra class = one more Test Data row =
 * one more Playwright iteration under All-rows), tuned WITHOUT a deploy —
 * hence AppSettings, not a code constant. Direct sibling of
 * `plannerRag.hardKCap` (a per-planner-run injection cap). Cascade:
 * this doc value → `MAX_INPUT_CLASSES_PER_FIELD` env → built-in
 * `DEFAULT_MAX_INPUT_CLASSES_PER_FIELD`. */
export interface IInputVariationsSettings {
  /** Max VALID input classes the planner emits per field. Range
   *  [1, INPUT_CLASSES_CAP_MAX]; built-in default 6. */
  maxClassesPerField?: number
}

/** Which sites a reference-doc link may reach, set on the Runtime Config
 * card "Links OttoTester can read". `internalAddresses` cascades this
 * doc value → `REFERENCE_DOC_LINK_INTERNAL_ADDRESSES` env → built-in
 * `blocked`; the two lists exist only here and are checked line by line
 * on Save. The link routes read this group straight from the database
 * for each link (`readReferenceDocLinkSettings`), never from the cached
 * snapshot: a failed cache load would leave the snapshot empty and
 * quietly drop the Never read list. The rules themselves live in
 * `infrastructure/urlFetch/addressPolicy.ts`. */
export interface IReferenceDocLinkSettings {
  /** Whether links may reach the internal network (private ranges). */
  internalAddresses?: InternalAddressesSetting
  /** Sites to read even inside the network: names, `*` patterns, ranges. */
  alwaysAllow?: string[]
  /** Sites never to read, public or internal. */
  neverRead?: string[]
}

export type InternalAddressesSetting = 'blocked' | 'allowed'

/** App-level operator override of the static `TIER_LIMITS` table.
 * Sits BETWEEN the per-org `limitOverride` and the code
 * `TIER_LIMITS` row in the resolver chain: a per-org override still
 * wins; absent that, this AppSettings tier-level value applies;
 * absent that, the code default in `TIER_LIMITS` applies.
 *
 * Shape: one optional row per `OrgTier`, each carrying a partial
 * `IOrgLimitOverride`. Per dimension the three-state semantics
 * mirror `IOrgLimitOverride`:
 *
 *   - dimension absent  → fall through to the code `TIER_LIMITS` row
 *   - dimension number  → that number applies (a tighter or looser
 *                          cap than the code default)
 *   - dimension `null`  → explicitly unbounded
 *
 * The tier set itself stays code-defined — adding / removing a tier
 * remains a code change, since `OrgTier` is exhaustively typechecked
 * across the codebase. This field lets a superadmin re-tune the
 * NUMBERS that each tier maps to without a deploy; it does not let
 * them invent new tiers.
 *
 * Re-uses the per-org `IOrgLimitOverride` shape rather than a parallel
 * type — the per-dimension semantics are identical (absent / number /
 * null), and the wire shape stays consistent with the existing
 * per-org override editor. */
export interface ITierLimitsOverride {
  free?: IOrgLimitOverride
  pro?: IOrgLimitOverride
  business?: IOrgLimitOverride
  unlimited?: IOrgLimitOverride
}

/** Email-template surface overrides. The operator can rebrand the
 * sender display name (the part before `<email@host>` in the From
 * header) and prepend a subject-line prefix to every outbound email,
 * WITHOUT editing the template bodies. Body customization is out of
 * scope — that would mean shipping a templating engine and a content
 * editor, which is a much larger surface than these overrides cover. */
export interface IEmailTemplateOverrides {
  /** Prefix prepended to every email subject line. Trimmed by the
   * resolver; a single trailing space is added when prepending so
   * `[Staging]` renders as `[Staging] Verify your OttoTester email`. */
  subjectPrefix?: string
  /** Display name used in the From header (e.g. `"Acme QA"
   * <noreply@acme.com>`). When set, overrides the display name parsed
   * out of `EMAIL_FROM`; the email portion of `EMAIL_FROM` is never
   * overridden (that's an SES-side trust boundary). */
  senderName?: string
}

/** Per-bucket retention configuration. Single knob
 * today (`maxAgeDays`); structured as an object so future retention
 * dimensions (e.g. per-class IA-transition days) slot in without a
 * second snapshot field. */
export interface IRunArtifactSettings {
  /** Days an artifact survives. Two layers honor this:
   *   1. The S3 lifecycle rule (deletes objects past the cutoff)
   *   2. The backend serving cap (refuses to serve > maxAgeDays - 7,
   *      a one-week safety margin against a buggy lifecycle config)
   * Range [7, 3650]; unset → 90-day code default. */
  maxAgeDays?: number
  /** Days a run's HEAVY Playwright trace files survive. The
   * trace-retention sweep deletes traces past this cutoff while keeping
   * the html-report, so an aged run still opens — only the deep
   * trace-viewer drill-down is gone. Distinct from (and usually shorter
   * than) `maxAgeDays`, which governs the whole run/report. Range
   * [1, 3650]; unset → 60-day code default. */
  traceRetentionDays?: number
}

/** What the daily new-release check last found, and who has been told.
 * Written only by the release check (`application/scheduling/releaseCheck`)
 * through the helpers below; read by the Global Admin version panel. Not
 * in the settings cache, because nothing reads it on a hot path. */
export interface IReleaseCheck {
  /** Newest published release found by the last check that reached
   * GitHub, exactly `vX.Y.Z`. Absent when that check found none. */
  latestVersion?: string
  /** When that release was published, if GitHub said. */
  latestPublishedAt?: Date
  /** When the check last ran, whether or not it reached GitHub. */
  checkedAt?: Date
  /** When a check last reached GitHub. */
  succeededAt?: Date
  /** Why the last check did not reach GitHub, in plain words. Absent
   * when it did. */
  error?: string
  /** The release whose notice is going out to the global admins. */
  announcedVersion?: string
  /** The admins already told about `announcedVersion`. Added to one at a
   * time, as each notice is queued, so a restart part-way through tells
   * only the ones left. */
  notifiedUserIds?: string[]
}

/** Tracing settings saved on Global Admin → Observability, laid over the
 * settings file by the tracing module. `tools` is keyed by adapter id
 * (`phoenix`, `langfuse`) and each tool's settings by their settings-file
 * name, so a new tracing tool needs no schema change. Stored as Mixed for
 * that reason; the route checks every value against the tool's settings
 * list before it is written.
 *
 * `secrets` hold `encryptSecret` envelopes. They are encrypted and
 * decrypted explicitly in `readTracingSettings` / `writeTracingSettings`,
 * not by schema getters: the settings cache reads with `toObject()`,
 * which skips getters, and this group stays out of that cache anyway. */
export interface ITracingSettings {
  /** `off` or an adapter id. Absent: `TRACING_TOOL` in the settings file
   * decides. */
  tool?: string
  tools?: Record<string, { values?: Record<string, string>; secrets?: Record<string, string> }>
}

/** App-global settings document. v1 of the populated body —
 * five nested optional field groups, each consumed by a sync resolver
 * via `getCachedAppSettings`. */
export interface IAppSettings extends Document<string> {
  _id: string
  agentModels?: IAgentModelDefaults
  defaultRunBudgets?: IDefaultRunBudgets
  agentRuntimeCaps?: IAgentRuntimeCaps
  testSimilarity?: ITestSimilarity
  emailTemplates?: IEmailTemplateOverrides
  tierLimitsOverride?: ITierLimitsOverride
  runArtifacts?: IRunArtifactSettings
  /** Planner RAG augmentation knobs. See
   * `IPlannerRagConfig`. */
  plannerRag?: IPlannerRagConfig
  /** Input-variations knobs. Today: the per-field class cap. */
  inputVariations?: IInputVariationsSettings
  /** Which sites reference-doc links may reach. See
   * `IReferenceDocLinkSettings`. */
  referenceDocLinks?: IReferenceDocLinkSettings
  /** The newest release confirmed to have run against this database,
   * exactly `vX.Y.Z`. An older release refuses to start (see
   * `db/versionGuard.ts`). Absent on a database no release has confirmed. */
  committedVersion?: string
  /** A newer release that has started but is not confirmed yet. It
   * becomes `committedVersion` when the update helper confirms it, or
   * after a while of uptime. Cleared when a different release starts. */
  pendingVersion?: string
  /** What the new-release check last found. See `IReleaseCheck`. */
  releaseCheck?: IReleaseCheck
  /** Where agent traces go. See `ITracingSettings`. */
  tracing?: ITracingSettings
  createdAt: Date
  updatedAt: Date
}

// The per-agent model sub-schemas (`AgentModelOverrideSchema`,
// `AgentModelDefaultsSchema`) live in the leaf `./agentModelSchemas.js`
// and are imported above, so `Plan` + `OrganizationSettings` can reuse
// the exact same shape without a model→model runtime import cycle.

const PlannerRagConfigSchema = new Schema<IPlannerRagConfig>({
  augmentationEnabled: { type: Boolean },
  similarityThreshold: { type: Number },
  hardKCap: { type: Number },
  backgroundTotalCapChars: { type: Number },
}, { _id: false })

const DefaultRunBudgetsSchema = new Schema<IDefaultRunBudgets>({
  iterationsPerTestCase: { type: Number },
  iterationsPerScript: { type: Number },
  iterationsPerHeal: { type: Number },
}, { _id: false })

const AgentRuntimeCapsSchema = new Schema<IAgentRuntimeCaps>({
  snapshotWindow: { type: Number },
  contextSoftTrimChars: { type: Number },
  generatorRetryBudget: { type: Number },
  llmCallSeconds: { type: Number },
}, { _id: false })

const TestSimilaritySchema = new Schema<ITestSimilarity>({
  duplicateThreshold: { type: Number },
  // Dedup judge on/off. Absent reads as ON via `resolveDedupJudgeEnabled`.
  judgeEnabled: { type: Boolean },
}, { _id: false })

// Input-variations knobs. `resolveInputClassesCap` validates
// [1, INPUT_CLASSES_CAP_MAX] and falls through to env / built-in on a bad value.
const InputVariationsSettingsSchema = new Schema<IInputVariationsSettings>({
  maxClassesPerField: { type: Number },
}, { _id: false })

// Lists default to undefined, not `[]`, so a group saved before either
// list existed reads back the same as one saved with both empty.
const ReferenceDocLinkSettingsSchema = new Schema<IReferenceDocLinkSettings>({
  internalAddresses: { type: String, enum: ['blocked', 'allowed'] },
  alwaysAllow: { type: [String], default: undefined },
  neverRead: { type: [String], default: undefined },
}, { _id: false })

const EmailTemplateOverridesSchema = new Schema<IEmailTemplateOverrides>({
  subjectPrefix: { type: String },
  senderName: { type: String },
}, { _id: false })

// Per-tier limit-override row. Each dimension defaults to undefined so
// the resolver can distinguish "operator pinned this number" from
// "no override — fall through to the code TIER_LIMITS row"; a value
// persisted as `null` means "explicitly unbounded" (a third, distinct
// state). Same per-dimension semantics — and same field names — as the
// per-org `OrgLimitOverrideSchema`.
const TierLimitsRowSchema = new Schema<IOrgLimitOverride>({
  maxTestScripts: { type: Number },
  maxMonthlyAgentCostCents: { type: Number },
  maxMonthlyRuns: { type: Number },
  maxApplications: { type: Number },
}, { _id: false })

const TierLimitsOverrideSchema = new Schema<ITierLimitsOverride>({
  free: { type: TierLimitsRowSchema },
  pro: { type: TierLimitsRowSchema },
  business: { type: TierLimitsRowSchema },
  unlimited: { type: TierLimitsRowSchema },
}, { _id: false })

const RunArtifactSettingsSchema = new Schema<IRunArtifactSettings>({
  maxAgeDays: { type: Number },
  traceRetentionDays: { type: Number },
}, { _id: false })

const ReleaseCheckSchema = new Schema<IReleaseCheck>({
  latestVersion: { type: String },
  latestPublishedAt: { type: Date },
  checkedAt: { type: Date },
  succeededAt: { type: Date },
  error: { type: String },
  announcedVersion: { type: String },
  notifiedUserIds: { type: [String], default: undefined },
}, { _id: false })

const TracingSettingsSchema = new Schema<ITracingSettings>({
  tool: { type: String },
  tools: { type: Schema.Types.Mixed },
}, { _id: false })

const AppSettingsSchema = new Schema<IAppSettings>({
  _id: { type: String, required: true, default: APP_SETTINGS_SINGLETON_ID },
  agentModels: { type: AgentModelDefaultsSchema },
  defaultRunBudgets: { type: DefaultRunBudgetsSchema },
  agentRuntimeCaps: { type: AgentRuntimeCapsSchema },
  testSimilarity: { type: TestSimilaritySchema },
  emailTemplates: { type: EmailTemplateOverridesSchema },
  tierLimitsOverride: { type: TierLimitsOverrideSchema },
  runArtifacts: { type: RunArtifactSettingsSchema },
  plannerRag: { type: PlannerRagConfigSchema },
  inputVariations: { type: InputVariationsSettingsSchema },
  referenceDocLinks: { type: ReferenceDocLinkSettingsSchema },
  committedVersion: { type: String },
  pendingVersion: { type: String },
  releaseCheck: { type: ReleaseCheckSchema },
  tracing: { type: TracingSettingsSchema },
}, { timestamps: true, _id: false })

export const AppSettings = mongoose.model<IAppSettings>(
  'AppSettings',
  AppSettingsSchema,
)

// ── Reads / upserts ────────────────────────────────────────────────────

/** Atomic upsert returning the live singleton document. Two concurrent
 * first-time readers both observe the same row — the upsert filter is
 * keyed on the singleton `_id`, so MongoDB serializes them at the
 * unique-key level rather than racing into a duplicate-key error.
 *
 * Same shape as `OrganizationSettings`'s `getOrCreateByOrgId` — `$setOnInsert`
 * pins the sentinel `_id` on first write only; subsequent calls return
 * the existing row untouched. Fresh deploys need no migration to start
 * working with built-in defaults via `getAppSetting`. */
export async function getAppSettings(): Promise<IAppSettings> {
  return AppSettings.findOneAndUpdate(
    { _id: APP_SETTINGS_SINGLETON_ID },
    { $setOnInsert: { _id: APP_SETTINGS_SINGLETON_ID } },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  ) as unknown as Promise<IAppSettings>
}

/** Atomic upsert that applies `$set: set` to the singleton document
 * and returns the updated row. Pairs with `getAppSettings()` —
 * `getAppSettings` is the get-or-create primitive (read path),
 * `updateAppSettings` is the write helper that every mutator MUST go
 * through.
 *
 * Refreshes the in-process cache (`loadAppSettingsCache`) on success
 * so the sync resolvers (`resolveAgentModelDefault`,
 * `resolveDefaultRunBudgets`,
 * `resolveEmailTemplateOverrides`) pick up the new values without a
 * server restart. The whole reason this helper exists rather than
 * letting callers reach for `AppSettings.findOneAndUpdate` directly:
 * the cache refresh is not optional, and a future writer that forgets
 * it would silently leave consumers reading the prior value until
 * the next boot. Centralizing the refresh in the helper makes the
 * mistake impossible. */
export async function updateAppSettings(set: Record<string, unknown>): Promise<IAppSettings> {
  const doc = (await AppSettings.findOneAndUpdate(
    { _id: APP_SETTINGS_SINGLETON_ID },
    {
      $setOnInsert: { _id: APP_SETTINGS_SINGLETON_ID },
      $set: set,
    },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  )) as unknown as IAppSettings
  // Refresh the cache so the sync resolvers observe the new values.
  // `loadAppSettingsCache` is best-effort — it swallows errors and
  // logs, so a transient refresh failure leaves the prior snapshot
  // in place rather than failing the write.
  await loadAppSettingsCache()
  return doc
}

// ── Tracing settings ───────────────────────────────────────────────────

/** A tool's saved settings, secrets decrypted. Never leaves the server. */
export interface SavedTracingTool {
  values: Record<string, string>
  secrets: Record<string, string>
}

/** The saved tracing group, secrets decrypted. */
export interface SavedTracingGroup {
  tool?: string
  tools: Record<string, SavedTracingTool>
}

/** Only string entries with a value; Mixed can hold anything. */
function cleanStrings(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!raw || typeof raw !== 'object') return out
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string' && v !== '') out[k] = v
  }
  return out
}

function fromStored(stored: ITracingSettings | undefined): SavedTracingGroup {
  const tools: Record<string, SavedTracingTool> = {}
  for (const [id, entry] of Object.entries(stored?.tools ?? {})) {
    const secrets: Record<string, string> = {}
    for (const [name, envelope] of Object.entries(cleanStrings(entry?.secrets))) {
      try {
        const plain = decryptSecret(envelope)
        if (plain) secrets[name] = plain
      } catch (err) {
        // A secret that will not decrypt (the master key changed) is
        // treated as not saved, so the settings file's value applies.
        console.warn(`[AppSettings] A saved tracing secret (${id} ${name}) could not be decrypted, so it is not used: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    tools[id] = { values: cleanStrings(entry?.values), secrets }
  }
  return { ...(stored?.tool ? { tool: stored.tool } : {}), tools }
}

/** The group as the tracing module takes it: each tool's values and
 * secrets in one map, setting name to value. */
export function flattenTracingGroup(group: SavedTracingGroup): { tool?: string; tools: Record<string, Record<string, string>> } {
  const tools: Record<string, Record<string, string>> = {}
  for (const [id, entry] of Object.entries(group.tools)) tools[id] = { ...entry.values, ...entry.secrets }
  return { ...(group.tool ? { tool: group.tool } : {}), tools }
}

/** The saved tracing settings, secrets decrypted. Read at start and by
 * the Observability page. Not part of the settings cache, so decrypted
 * secrets never sit in the snapshot every resolver reads. */
export async function readTracingSettings(): Promise<SavedTracingGroup> {
  const doc = await getAppSettings()
  const obj = (doc as unknown as { toObject: () => { tracing?: ITracingSettings } }).toObject()
  return fromStored(obj.tracing)
}

/** Replace the saved tracing group with `next`, encrypting its secrets,
 * and return what was written, decrypted. The caller decides what `next`
 * holds (it merges kept secrets in); this writes it whole. */
export async function writeTracingSettings(next: SavedTracingGroup): Promise<SavedTracingGroup> {
  const tools: NonNullable<ITracingSettings['tools']> = {}
  for (const [id, entry] of Object.entries(next.tools)) {
    const secrets: Record<string, string> = {}
    for (const [name, plain] of Object.entries(entry.secrets)) {
      const envelope = encryptSecret(plain)
      if (envelope) secrets[name] = envelope
    }
    const values = cleanStrings(entry.values)
    if (Object.keys(values).length === 0 && Object.keys(secrets).length === 0) continue
    tools[id] = {
      ...(Object.keys(values).length > 0 ? { values } : {}),
      ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
    }
  }
  const tracing: ITracingSettings = {
    ...(next.tool ? { tool: next.tool } : {}),
    ...(Object.keys(tools).length > 0 ? { tools } : {}),
  }
  const doc = await updateAppSettings({ tracing })
  const obj = (doc as unknown as { toObject: () => { tracing?: ITracingSettings } }).toObject()
  return fromStored(obj.tracing)
}

// ── Release version record ─────────────────────────────────────────────
//
// The two writes the version check needs. They are conditional, which
// `updateAppSettings` cannot express, and neither field is in the
// settings cache, so they skip its refresh. Kept here so the singleton's
// writes stay in the module that owns it. The rules they serve live in
// `db/versionGuard.ts`.

/** Marks `version` as pending, replacing any other pending version.
 * Leaves `committedVersion` alone. */
export async function markPendingVersion(version: string): Promise<void> {
  await AppSettings.updateOne(
    { _id: APP_SETTINGS_SINGLETON_ID },
    { $setOnInsert: { _id: APP_SETTINGS_SINGLETON_ID }, $set: { pendingVersion: version } },
    { upsert: true },
  )
}

/** Clears the pending mark, but only while it still names `version`, so
 * a mark another process has just written is never wiped. */
export async function clearPendingVersion(version: string): Promise<void> {
  await AppSettings.updateOne(
    { _id: APP_SETTINGS_SINGLETON_ID, pendingVersion: version },
    { $unset: { pendingVersion: 1 } },
  )
}

/** Promotes the pending version to committed, only while the pending mark
 * still names `version`. Returns whether it did. */
export async function commitPendingVersionRecord(version: string): Promise<boolean> {
  const res = await AppSettings.updateOne(
    { _id: APP_SETTINGS_SINGLETON_ID, pendingVersion: version },
    { $set: { committedVersion: version }, $unset: { pendingVersion: 1 } },
  )
  return res.modifiedCount === 1
}

// ── New-release check record ───────────────────────────────────────────
//
// The writes the daily new-release check needs. Like the version record
// above, they are field-level and some are conditional, which
// `updateAppSettings` cannot express, and none of these fields is in the
// settings cache.

/** Records a check that reached GitHub. `latest` is the newest published
 * release it found, or null when there was none. Clears any earlier
 * error. */
export async function recordReleaseCheckSuccess(
  at: Date,
  latest: { version: string; publishedAt: Date | null } | null,
): Promise<void> {
  const set: Record<string, unknown> = {
    'releaseCheck.checkedAt': at,
    'releaseCheck.succeededAt': at,
  }
  const unset: Record<string, 1> = { 'releaseCheck.error': 1 }
  if (latest) {
    set['releaseCheck.latestVersion'] = latest.version
    if (latest.publishedAt) set['releaseCheck.latestPublishedAt'] = latest.publishedAt
    else unset['releaseCheck.latestPublishedAt'] = 1
  } else {
    unset['releaseCheck.latestVersion'] = 1
    unset['releaseCheck.latestPublishedAt'] = 1
  }
  await AppSettings.updateOne(
    { _id: APP_SETTINGS_SINGLETON_ID },
    { $setOnInsert: { _id: APP_SETTINGS_SINGLETON_ID }, $set: set, $unset: unset },
    { upsert: true },
  )
}

/** Records a check that did not reach GitHub. Keeps what the last good
 * check found, so a bad day does not hide a newer release. */
export async function recordReleaseCheckFailure(at: Date, reason: string): Promise<void> {
  await AppSettings.updateOne(
    { _id: APP_SETTINGS_SINGLETON_ID },
    {
      $setOnInsert: { _id: APP_SETTINGS_SINGLETON_ID },
      $set: { 'releaseCheck.checkedAt': at, 'releaseCheck.error': reason },
    },
    { upsert: true },
  )
}

/** Makes `version` the release being announced, with nobody told yet.
 * Does nothing when it already is, so the admins told so far stay told. */
export async function beginReleaseAnnouncement(version: string): Promise<void> {
  await AppSettings.updateOne(
    { _id: APP_SETTINGS_SINGLETON_ID, 'releaseCheck.announcedVersion': { $ne: version } },
    {
      $set: {
        'releaseCheck.announcedVersion': version,
        'releaseCheck.notifiedUserIds': [],
      },
    },
  )
}

/** Records that `userId` has been told about `version`, but only while
 * `version` is still the one being announced. */
export async function markAdminToldOfRelease(version: string, userId: string): Promise<void> {
  await AppSettings.updateOne(
    { _id: APP_SETTINGS_SINGLETON_ID, 'releaseCheck.announcedVersion': version },
    { $addToSet: { 'releaseCheck.notifiedUserIds': userId } },
  )
}

// ── Resolver helper ────────────────────────────────────────────────────

/** Cascade: doc[key] > process.env[envName] > fallback. Mirrors the
 * pattern in `application/budgets/resolver.ts` (org > env > built-in
 * default), narrowed to a single key.
 *
 * `envName` is supplied explicitly rather than derived (e.g. uppercase
 * of the key) so callers can use the env var name the operator already
 * recognizes — same shape as `MAX_PLANNER_PER_TEST_ITERATIONS` etc. in the
 * budgets resolver, where the env name is hand-picked rather than
 * `iterationsPerTestCase.toUpperCase()`. Pass `null` for `envName` to
 * skip the env tier (doc > fallback only).
 *
 * Returns the doc value if set, otherwise the env value (parsed by
 * `parseEnv` if supplied — env vars are always strings, so callers
 * with non-string types must provide a parser), otherwise the fallback. */
export async function getAppSetting<T>(
  key: keyof IAppSettings,
  envName: string | null,
  fallback: T,
  parseEnv?: (raw: string) => T | null,
): Promise<T> {
  const doc = await getAppSettings()
  const docValue = (doc as unknown as Record<string, unknown>)[key as string]
  if (docValue !== undefined && docValue !== null) return docValue as T

  if (envName !== null) {
    const raw = process.env[envName]
    if (raw !== undefined && raw !== '') {
      const parsed = parseEnv ? parseEnv(raw) : (raw as unknown as T)
      if (parsed !== null) return parsed
    }
  }

  return fallback
}

// ── Sync cache ─────────────────────────────────────────────────────────

/** Plain-object snapshot of the AppSettings singleton. Same field
 * shape as `IAppSettings` minus Mongoose plumbing — the cache stores
 * POJOs (via `.toObject()`) so consumers never accidentally call
 * Mongoose Document methods on a value that may have been refreshed
 * out from under them. */
export interface AppSettingsSnapshot {
  agentModels?: IAgentModelDefaults
  defaultRunBudgets?: IDefaultRunBudgets
  agentRuntimeCaps?: IAgentRuntimeCaps
  testSimilarity?: ITestSimilarity
  emailTemplates?: IEmailTemplateOverrides
  tierLimitsOverride?: ITierLimitsOverride
  runArtifacts?: IRunArtifactSettings
  plannerRag?: IPlannerRagConfig
  inputVariations?: IInputVariationsSettings
  /** Carried for completeness; the link routes don't read it from here
   * (see `IReferenceDocLinkSettings`). */
  referenceDocLinks?: IReferenceDocLinkSettings
}

/** Module-private cache. `null` until the first `loadAppSettingsCache`
 * succeeds; sync consumers MUST treat `null` as "fall through to env /
 * built-in" so the pre-boot window doesn't crash the pipeline. */
let cachedSnapshot: AppSettingsSnapshot | null = null

/** Sync accessor for the AppSettings snapshot. Returns the last value
 * loaded via `loadAppSettingsCache()`, or `null` if the cache hasn't
 * been populated yet (booting, Mongo down, etc.). Consumers must
 * cascade `cache > env > built-in` so a missing cache degrades
 * cleanly. */
export function getCachedAppSettings(): AppSettingsSnapshot | null {
  return cachedSnapshot
}

/** Load (or refresh) the AppSettings cache from Mongo. Called from
 * `index.ts` boot after the Mongo connection is up, and from
 * `PUT /api/admin/appSettings` after a successful write so live
 * mutations propagate without a server restart.
 *
 * Logs and swallows errors — a failed cache refresh leaves the
 * previous snapshot in place (or `null` if this was the first load),
 * and consumers cascade to env. Losing a cache refresh is better than
 * crashing the route handler / boot. */
export async function loadAppSettingsCache(): Promise<void> {
  try {
    const doc = await getAppSettings()
    // toObject() returns a POJO; we cherry-pick the known field groups
    // so cache writes can't accidentally serialize internal Mongoose
    // state (e.g. _bsontype handles on subdoc Maps) into the snapshot.
    const obj = (doc as unknown as { toObject: () => Record<string, unknown> }).toObject()
    cachedSnapshot = {
      agentModels: obj.agentModels as IAgentModelDefaults | undefined,
      defaultRunBudgets: obj.defaultRunBudgets as IDefaultRunBudgets | undefined,
      agentRuntimeCaps: obj.agentRuntimeCaps as IAgentRuntimeCaps | undefined,
      testSimilarity: obj.testSimilarity as ITestSimilarity | undefined,
      emailTemplates: obj.emailTemplates as IEmailTemplateOverrides | undefined,
      tierLimitsOverride: obj.tierLimitsOverride as ITierLimitsOverride | undefined,
      runArtifacts: obj.runArtifacts as IRunArtifactSettings | undefined,
      plannerRag: obj.plannerRag as IPlannerRagConfig | undefined,
      inputVariations: obj.inputVariations as IInputVariationsSettings | undefined,
      referenceDocLinks: obj.referenceDocLinks as IReferenceDocLinkSettings | undefined,
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.warn(`[AppSettings] cache load failed; consumers will cascade to env: ${msg}`)
  }
}

/** Test-only setter so unit tests can pin a cache snapshot without
 * going through Mongo. Production code MUST NOT call this — use
 * `loadAppSettingsCache()` so the cache reflects the persisted doc. */
export function _setCachedAppSettingsForTests(snapshot: AppSettingsSnapshot | null): void {
  cachedSnapshot = snapshot
}

// ── Sync resolvers (cache > env > built-in) ────────────────────────────
//
// The resolvers below back the readers that previously consulted
// env vars + built-in defaults only:
//
//   - `resolveAgentModelDefault()` ← per-agent `<AGENT>_MODEL` env path
//   - `resolveDefaultRunBudgets()` ← `DEFAULT_RUN_BUDGETS` constant
//   - `resolveEmailTemplateOverrides()` ← email subject/sender wiring
//
// All are SYNC so the existing hot-path callers don't have to
// become async. They read `getCachedAppSettings()` first; when the
// cache is unpopulated they fall through to the original env / built-in
// behavior. The cache cascade is therefore strictly additive — if the
// cache is empty or the field is unset, the caller observes the same
// value it would without the cache.

export interface ResolvedAgentModelDefault {
  /** `'provider:model'` if both doc fields are populated; just the
   * model id otherwise (caller may apply a global provider prefix).
   * `null` when the AppSettings doc doesn't pin a value for this agent
   * — the agent's resolver should fall through to its existing env
   * chain in that case. */
  spec: string | null
  source: 'doc' | 'unset'
}

/** Every agent the admin UI surfaces in `/admin/agents/models`. The
 * planner / generator / healer / auditor have always been here;
 * analyzer (legacy env-var name `EXTRACTOR_*`) and scanner were added
 * in the second pass of Track D when the admin surface widened to
 * cover every agent. The proposer (legacy env-var name
 * `CANDIDATE_PROPOSER_*`) was added when the candidate-extraction
 * proposer started participating in the same per-agent cascade
 * instead of reading env vars directly. */
export type AdminAgentName =
  | 'planner'
  | 'generator'
  | 'healer'
  | 'analyzer'
  | 'auditor'
  | 'scanner'
  | 'proposer'
  | 'refiner'
  | 'dedupJudge'

/** Canonical ordering of the admin-visible agents. Co-located with
 * `AdminAgentName` so any new agent added to the union has exactly one
 * other place to update. Callers that enumerate agents (admin PUT
 * validator, pricing-coverage union, etc.) should import this rather
 * than re-listing the names. */
export const ADMIN_AGENT_NAMES: readonly AdminAgentName[] = [
  'planner', 'generator', 'healer', 'analyzer', 'auditor', 'scanner', 'proposer', 'refiner', 'dedupJudge',
]

/** AppSettings-level per-agent model spec. Sync — consults only the
 * cached snapshot. Returns `{ spec: null, source: 'unset' }` when the
 * agent isn't pinned in the doc, signaling the caller to walk its
 * existing env chain. Used by `resolveAgentConfig` as the top-priority
 * tier in front of the per-agent env var. */
export function resolveAgentModelDefault(agent: AdminAgentName): ResolvedAgentModelDefault {
  const cache = getCachedAppSettings()
  const override = cache?.agentModels?.[agent]
  if (override) {
    // Prefer the `provider:model` form if both are set; either field
    // alone yields the bare value (`provider:` on its own would
    // produce an invalid spec, so we require the model id to be
    // present for the doc tier to claim a value).
    if (override.model) {
      const spec = override.provider ? `${override.provider}:${override.model}` : override.model
      return { spec, source: 'doc' }
    }
  }
  return { spec: null, source: 'unset' }
}

export interface ResolvedAgentTemperatureDefault {
  /** Temperature pinned in the AppSettings doc for this agent, or `null`
   * when the doc tier doesn't pin a value. Must be a finite number in
   * [0, 2]; out-of-range values are treated as unset by the resolver
   * (defense-in-depth — the PUT validator should already have rejected
   * them, but a manual mongosh write could still create them). */
  value: number | null
  source: 'doc' | 'unset'
}

/** AppSettings-level per-agent temperature. Sync — consults only the
 * cached snapshot. Returns `{ value: null, source: 'unset' }` when the
 * agent isn't pinned in the doc, signaling the caller to walk the env
 * chain. Used by `resolveAgentConfig` as the top-priority tier in
 * front of the per-agent `<AGENT>_TEMPERATURE` env var. */
export function resolveAgentTemperatureDefault(agent: AdminAgentName): ResolvedAgentTemperatureDefault {
  const cache = getCachedAppSettings()
  const override = cache?.agentModels?.[agent]
  if (override && typeof override.temperature === 'number' && Number.isFinite(override.temperature)
      && override.temperature >= 0 && override.temperature <= 2) {
    return { value: override.temperature, source: 'doc' }
  }
  return { value: null, source: 'unset' }
}

export interface ResolvedRunBudgetField {
  value: number | null
  source: 'doc' | 'unset'
}

export interface ResolvedRunBudgets {
  iterationsPerTestCase: ResolvedRunBudgetField
  iterationsPerScript: ResolvedRunBudgetField
  iterationsPerHeal: ResolvedRunBudgetField
}

/** AppSettings-level default run budgets. Sync — consults only the
 * cached snapshot. Each field returns `value: null` when the doc
 * doesn't pin it, signaling the budget resolver to fall through to
 * env-as-ceiling / built-in `DEFAULT_RUN_BUDGETS`. */
export function resolveDefaultRunBudgets(): ResolvedRunBudgets {
  const cache = getCachedAppSettings()
  const b = cache?.defaultRunBudgets
  function one(v: number | undefined): ResolvedRunBudgetField {
    if (typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && v > 0) {
      return { value: v, source: 'doc' }
    }
    return { value: null, source: 'unset' }
  }
  return {
    iterationsPerTestCase: one(b?.iterationsPerTestCase),
    iterationsPerScript: one(b?.iterationsPerScript),
    iterationsPerHeal: one(b?.iterationsPerHeal),
  }
}

export interface ResolvedAgentRuntimeCaps {
  snapshotWindow: ResolvedRunBudgetField
  contextSoftTrimChars: ResolvedRunBudgetField
  generatorRetryBudget: ResolvedRunBudgetField
  llmCallSeconds: ResolvedRunBudgetField
}

/** AppSettings-level agent runtime caps. Sync — consults only
 * the cached snapshot. Doc-tier only: each field returns `value: null`
 * when the doc doesn't pin it, signaling the full-cascade helpers in
 * `application/agents/resolveAgentConfig` to fall through to the matching
 * env var, then the built-in default. Reuses the budgets' positive-integer
 * `{value, source}` shape so the admin Provenance UI renders identically. */
export function resolveAgentRuntimeCaps(): ResolvedAgentRuntimeCaps {
  const cache = getCachedAppSettings()
  const c = cache?.agentRuntimeCaps
  function one(v: number | undefined): ResolvedRunBudgetField {
    if (typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && v > 0) {
      return { value: v, source: 'doc' }
    }
    return { value: null, source: 'unset' }
  }
  return {
    snapshotWindow: one(c?.snapshotWindow),
    contextSoftTrimChars: one(c?.contextSoftTrimChars),
    generatorRetryBudget: one(c?.generatorRetryBudget),
    llmCallSeconds: one(c?.llmCallSeconds),
  }
}

export interface ResolvedTestSimilarity {
  /** Doc-tier value (a valid cosine in [0, 1]), or null when the doc
   *  doesn't pin it — the cascade then falls through to env/built-in. */
  duplicateThreshold: { value: number | null; source: 'doc' | 'unset' }
}

/** AppSettings-level test-similarity threshold. Sync — consults
 * only the cached snapshot. Doc-tier only: returns `value: null` when the
 * doc doesn't pin a valid cosine, signaling `resolveSemanticDedupThreshold`
 * to fall through to the `TESTCASE_SEMANTIC_DEDUP_THRESHOLD` env var, then
 * the built-in 0.88. A doc value outside [0, 1] is treated as unset
 * (defense in depth; the PUT validator already rejects it). */
export function resolveTestSimilarity(): ResolvedTestSimilarity {
  const cache = getCachedAppSettings()
  const v = cache?.testSimilarity?.duplicateThreshold
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1) {
    return { duplicateThreshold: { value: v, source: 'doc' } }
  }
  return { duplicateThreshold: { value: null, source: 'unset' } }
}

/** Whether the dedup judge is enabled. Sync — consults only the
 * cached snapshot. Default ON (opt-out): an unset doc value returns true,
 * so a fresh deploy and any older AppSettings doc get the judge. Only
 * an explicit `false` disables it. There is no env tier — the judge is a
 * doc-or-default toggle, mirroring the on/off shape of a feature flag. */
export function resolveDedupJudgeEnabled(): boolean {
  const cache = getCachedAppSettings()
  const v = cache?.testSimilarity?.judgeEnabled
  // Only a genuine boolean is honored; unset (`undefined`), `null` (stale
  // data / a manual mongosh write), or any non-boolean garbage all fall to
  // the ON default — so "unset defaults ON" can't be contradicted by a
  // null. Only an explicit `false` disables.
  return typeof v === 'boolean' ? v : true
}

export interface ResolvedEmailTemplateOverrides {
  subjectPrefix: { value: string | null; source: 'doc' | 'unset' }
  senderName: { value: string | null; source: 'doc' | 'unset' }
}

/** AppSettings-level email template overrides. Sync — consults only
 * the cached snapshot. The sesClient / email helpers prepend
 * `subjectPrefix` to subject lines and substitute `senderName` into
 * the From header when the values are non-null; otherwise the
 * default behavior (subject as-is, displayName from EMAIL_FROM) is
 * preserved. */
export function resolveEmailTemplateOverrides(): ResolvedEmailTemplateOverrides {
  const cache = getCachedAppSettings()
  const e = cache?.emailTemplates
  function one(v: string | undefined): { value: string | null; source: 'doc' | 'unset' } {
    const trimmed = v?.trim()
    if (trimmed) return { value: trimmed, source: 'doc' }
    return { value: null, source: 'unset' }
  }
  return {
    subjectPrefix: one(e?.subjectPrefix),
    senderName: one(e?.senderName),
  }
}

/** AppSettings-level tier-limits override. Sync — consults only
 * the cached snapshot. Returns a partial map of `OrgTier` → partial
 * `IOrgLimitOverride`. An absent tier key, or an absent dimension
 * within a present tier, signals the billing resolver to fall through
 * to the next tier in the chain (the code `TIER_LIMITS` row).
 *
 * Defensive — any field that isn't a positive integer or `null` is
 * dropped (treated as unset). A doc value of `0` / NaN / Infinity /
 * negative number cannot be intentional on a billing dimension and
 * could silently break enforcement if it slipped through; the PUT
 * validator already rejects them, but a manual mongosh write could
 * still create them.
 *
 * Unknown tier keys read back from Mongo are also dropped — a tier
 * removed from the code enum in a later pricing revision must not
 * leave stale rows here that the resolver tries to apply. */
export function resolveTierLimitsOverride(): Partial<Record<OrgTier, IOrgLimitOverride>> {
  const cache = getCachedAppSettings()
  const raw = cache?.tierLimitsOverride
  if (!raw) return {}

  const out: Partial<Record<OrgTier, IOrgLimitOverride>> = {}
  for (const tier of ORG_TIERS) {
    const row = (raw as Record<string, IOrgLimitOverride | undefined>)[tier]
    if (!row) continue
    const cleaned: IOrgLimitOverride = {}
    for (const f of [
      'maxTestScripts',
      'maxMonthlyAgentCostCents',
      'maxMonthlyRuns',
      'maxApplications',
    ] as const) {
      const v = row[f]
      if (v === null) {
        cleaned[f] = null
        continue
      }
      if (
        typeof v === 'number' &&
        Number.isFinite(v) &&
        Number.isInteger(v) &&
        v > 0
      ) {
        cleaned[f] = v
      }
      // Any other value (undefined included) → don't set — fall through.
    }
    if (Object.keys(cleaned).length > 0) {
      out[tier] = cleaned
    }
  }
  return out
}

/** Code-bundled fallback for run-artifact retention.
 * Used when AppSettings has no `runArtifacts.maxAgeDays` pinned —
 * fresh deploys honor this until an operator sets a value. The
 * 90-day default matches the original Terraform lifecycle rule that
 * shipped in slice 1. */
export const DEFAULT_RUN_ARTIFACT_MAX_AGE_DAYS = 90

/** Inclusive validation range for `maxAgeDays`. The lower bound
 * (7) is generous enough to recover from a stale-by-a-week
 * verification, and matches the soft-cap margin. The upper bound
 * (3650, ten years) is "effectively unbounded" for any operational
 * purpose without inviting a fat-finger that disables retention
 * entirely. */
export const RUN_ARTIFACT_MAX_AGE_MIN = 7
export const RUN_ARTIFACT_MAX_AGE_MAX = 3650

/** Resolve the effective run-artifact retention in days. Cascade:
 * cache.runArtifacts.maxAgeDays → DEFAULT_RUN_ARTIFACT_MAX_AGE_DAYS.
 * Validates the cached value against the [7, 3650] range — a
 * corrupted doc value (e.g. a non-integer, NaN, negative number)
 * silently falls through to the default so retention is never
 * disabled by a bad write. */
export function resolveRunArtifactMaxAgeDays(): number {
  const cache = getCachedAppSettings()
  const v = cache?.runArtifacts?.maxAgeDays
  if (
    typeof v === 'number' &&
    Number.isFinite(v) &&
    Number.isInteger(v) &&
    v >= RUN_ARTIFACT_MAX_AGE_MIN &&
    v <= RUN_ARTIFACT_MAX_AGE_MAX
  ) {
    return v
  }
  return DEFAULT_RUN_ARTIFACT_MAX_AGE_DAYS
}

/** Code-bundled fallback for trace retention. Traces are the
 * heavy artifact, so they age out sooner than the whole run/report
 * (`maxAgeDays`, 90). 60 days keeps recent failures debuggable without
 * hoarding multi-MB traces indefinitely. */
export const DEFAULT_TRACE_RETENTION_DAYS = 60

/** Inclusive validation range for `traceRetentionDays`. Lower bound 1
 * (a deployment that wants traces gone fast); upper bound matches
 * `maxAgeDays` (3650). A value above `maxAgeDays` is harmless — the
 * whole-run retention deletes the trace first. */
export const TRACE_RETENTION_MIN = 1
export const TRACE_RETENTION_MAX = 3650

/** Resolve the effective trace-retention window in days. Cascade:
 * cache.runArtifacts.traceRetentionDays → env `TRACE_RETENTION_DAYS` →
 * DEFAULT_TRACE_RETENTION_DAYS. A corrupted cached value (non-integer,
 * NaN, out of range) falls through so retention is never disabled by a
 * bad write — same discipline as `resolveRunArtifactMaxAgeDays`. */
export function resolveTraceRetentionDays(): number {
  const cache = getCachedAppSettings()
  const v = cache?.runArtifacts?.traceRetentionDays
  if (
    typeof v === 'number' &&
    Number.isFinite(v) &&
    Number.isInteger(v) &&
    v >= TRACE_RETENTION_MIN &&
    v <= TRACE_RETENTION_MAX
  ) {
    return v
  }
  const envRaw = process.env.TRACE_RETENTION_DAYS?.trim()
  if (envRaw) {
    const env = Number(envRaw)
    if (Number.isInteger(env) && env >= TRACE_RETENTION_MIN && env <= TRACE_RETENTION_MAX) {
      return env
    }
  }
  return DEFAULT_TRACE_RETENTION_DAYS
}

/** Fat-finger ceiling for the per-field input-class cap. An admin
 * or env value above this is treated as invalid and falls through — 50
 * classes on one field is already far past any real testing intent. */
export const INPUT_CLASSES_CAP_MAX = 50

export interface ResolvedInputClassesCap {
  /** Effective per-field cap — always a concrete positive integer (the
   *  cascade bottoms out at the built-in default). */
  value: number
  /** Which tier produced the value, for the admin Provenance UI. */
  source: 'doc' | 'env' | 'builtIn'
}

/** Resolve the effective per-field input-class cap. Sync — consults
 * only the cached snapshot, so the planner reads it without a Mongo round
 * trip. Cascade: `cache.inputVariations.maxClassesPerField` (doc) →
 * `MAX_INPUT_CLASSES_PER_FIELD` env → built-in
 * `DEFAULT_MAX_INPUT_CLASSES_PER_FIELD`. Validated to an integer in
 * [1, INPUT_CLASSES_CAP_MAX] at every tier; a corrupted value falls through.
 * Mirrors `resolveTraceRetentionDays`'s doc → env → default shape. */
export function resolveInputClassesCap(): ResolvedInputClassesCap {
  const isValid = (v: number): boolean =>
    Number.isInteger(v) && v >= 1 && v <= INPUT_CLASSES_CAP_MAX
  const cache = getCachedAppSettings()
  const v = cache?.inputVariations?.maxClassesPerField
  if (typeof v === 'number' && isValid(v)) {
    return { value: v, source: 'doc' }
  }
  const envRaw = process.env.MAX_INPUT_CLASSES_PER_FIELD?.trim()
  if (envRaw) {
    const env = Number(envRaw)
    if (Number.isFinite(env) && isValid(env)) {
      return { value: env, source: 'env' }
    }
  }
  return { value: DEFAULT_MAX_INPUT_CLASSES_PER_FIELD, source: 'builtIn' }
}

// ── Reference-doc links ────────────────────────────────────────────────

/** The `.env` name for the starting value of "Sites links can reach". */
export const REFERENCE_DOC_LINK_INTERNAL_ADDRESSES_ENV = 'REFERENCE_DOC_LINK_INTERNAL_ADDRESSES'

/** Read `REFERENCE_DOC_LINK_INTERNAL_ADDRESSES`. Blank means unset.
 * Any other value throws, naming the setting. The server calls this at
 * startup so a typo stops it there, instead of leaving an install more
 * open, or more closed, than whoever set it meant. */
export function readInternalAddressesEnv(): InternalAddressesSetting | undefined {
  const raw = process.env[REFERENCE_DOC_LINK_INTERNAL_ADDRESSES_ENV]?.trim().toLowerCase()
  if (!raw) return undefined
  if (raw === 'blocked' || raw === 'allowed') return raw
  throw new Error(
    `${REFERENCE_DOC_LINK_INTERNAL_ADDRESSES_ENV} must be "blocked" or "allowed", or left blank. ` +
      `It is "${raw.slice(0, 40)}".`,
  )
}

export interface ResolvedReferenceDocLinkSettings {
  /** "Sites links can reach", and which tier set it. */
  internalAddresses: { value: InternalAddressesSetting; source: 'doc' | 'env' | 'builtIn' }
  /** What the choice would be without the saved card: the install's own
   * setting, else `blocked`. "Reset to default settings" fills this in. */
  defaultInternalAddresses: InternalAddressesSetting
  alwaysAllow: string[]
  neverRead: string[]
}

/** Resolve one saved `referenceDocLinks` group: doc → env → built-in for
 * the choice, and the two lists as saved. Pure apart from reading the
 * env setting, so the admin route can resolve the doc it already read. */
export function resolveReferenceDocLinkSettings(
  group: IReferenceDocLinkSettings | undefined,
): ResolvedReferenceDocLinkSettings {
  const env = readInternalAddressesEnv()
  const saved = group?.internalAddresses
  const internalAddresses: ResolvedReferenceDocLinkSettings['internalAddresses'] =
    saved === 'blocked' || saved === 'allowed'
      ? { value: saved, source: 'doc' }
      : env
        ? { value: env, source: 'env' }
        : { value: 'blocked', source: 'builtIn' }
  return {
    internalAddresses,
    defaultInternalAddresses: env ?? 'blocked',
    alwaysAllow: [...(group?.alwaysAllow ?? [])],
    neverRead: [...(group?.neverRead ?? [])],
  }
}

/** The link settings for one link, read fresh from the database — never
 * from the cached snapshot, which is empty after a failed load and would
 * quietly drop the Never read list. Links are rare, so the extra read
 * costs nothing. */
export async function readReferenceDocLinkSettings(): Promise<ResolvedReferenceDocLinkSettings> {
  const doc = await getAppSettings()
  return resolveReferenceDocLinkSettings(doc.referenceDocLinks)
}
