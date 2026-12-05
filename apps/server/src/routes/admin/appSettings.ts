/**
 * /api/admin/appSettings — superadmin-only runtime config.
 *
 * Two endpoints:
 *
 *   - `GET  /api/admin/appSettings` — returns the current singleton
 *     doc PLUS a `resolved` block that mirrors the cascade resolution
 *     (`doc > env > built-in default`) per field. The resolved block
 *     is what the UI binds to so the form can show "what's actually
 *     in effect" with provenance — letting the operator see, say,
 *     that `planner.model` is currently coming from the env var even
 *     though the doc is empty.
 *
 *     It also carries `release`, the new-release check's state for the
 *     Global Admin version panel. Read-only: only the check writes it.
 *
 *   - `PUT  /api/admin/appSettings` — partial update. Body is a
 *     `Partial<IAppSettings>`-shaped object (the same four field
 *     groups the schema declares); only the field groups present in
 *     the body are overwritten, the rest are left untouched. Wrapped
 *     in `auditedAction` against `appSettings.updated` so success
 *     and failure both leave audit trails. After a successful write
 *     the in-process cache is refreshed so the synchronous consumers
 *     (`resolveAgentConfig`, the budget
 *     resolver, the email subject/sender wiring) pick the new values
 *     up without a server restart.
 *
 * Both endpoints sit behind `requireSession` + `requireSuperadmin`,
 * which together enforce: signed-in caller + `isSuperadmin: true` on
 * the user doc + `x-superadmin-mode: on` header. The middleware
 * combination is the actual data-protection boundary; the frontend's
 * RequireSuperadmin route wrapper is UX defense-in-depth.
 *
 * Validation philosophy: shape-only, no "is this a valid model id /
 * positive integer / etc." beyond the trivial type checks. The cascade
 * resolvers are tolerant of empty strings and missing fields by
 * design — a malformed value in AppSettings degrades to the env tier
 * rather than crashing the pipeline. We strip empty strings to
 * `undefined` before persisting so a half-filled form doesn't shadow
 * an env value with `''`.
 */
import { Router } from 'express'
import {
  requireSession,
  requireSuperadmin,
} from '@server/infrastructure/auth/middleware.js'
import {
  APP_SETTINGS_SINGLETON_ID,
  getAppSettings,
  updateAppSettings,
    resolveAgentModelDefault,
  resolveAgentTemperatureDefault,
  resolveDefaultRunBudgets,
  resolveAgentRuntimeCaps,
  resolveTestSimilarity,
  resolveEmailTemplateOverrides,
  resolveInputClassesCap,
  resolveReferenceDocLinkSettings,
  INPUT_CLASSES_CAP_MAX,
  type AdminAgentName,
  type IAppSettings,
  type IAgentModelDefaults,
  type IDefaultRunBudgets,
  type IAgentRuntimeCaps,
  type ITestSimilarity,
  type IEmailTemplateOverrides,
  type IPlannerRagConfig,
  type IInputVariationsSettings,
  type IReferenceDocLinkSettings,
  type ResolvedAgentModelDefault,
  type ResolvedRunBudgets,
  type ResolvedAgentRuntimeCaps,
  type ResolvedTestSimilarity,
  type ResolvedEmailTemplateOverrides,
  type ResolvedInputClassesCap,
  type ResolvedReferenceDocLinkSettings,
} from '@server/db/models/AppSettings.js'
import { checkSiteList, type SiteListProblem } from '@server/infrastructure/urlFetch/index.js'
import { modelAvailability, type UnavailableReason } from '@server/application/modelVerification/index.js'
import {
  resolveAgentModelEffective,
  resolveAgentTemperatureEffective,
  resolveAgentLlmCallSeconds,
  AGENT_RUNTIME_CAP_MIN,
  AGENT_RUNTIME_CAP_MAX,
  type ResolvedAgentLlmCallSeconds,
} from '@server/application/agents/resolveAgentConfig.js'
import {
  resolveOrgDefaultRunBudgetSources,
  type OrgDefaultRunBudget,
} from '@server/application/budgets/index.js'
import { ADMIN_TO_RUNTIME, validateAgentModelsInput } from './agentModelsAdmin.js'
import {
  resolvePlannerRagAugmentationEnabled,
  resolvePlannerRagSimilarityThreshold,
  resolvePlannerRagHardKCap,
  resolvePlannerRagBackgroundTotalCapChars,
  PLANNER_RAG_DEFAULTS,
} from '@server/application/pipeline/plannerRagConfig.js'
import {
  auditedAction,
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
} from '@server/infrastructure/audit/index.js'
import { AGENT_CAPABILITY_REQUIREMENTS } from '@server/application/agents/agentCapabilityRequirements.js'
import { isOriginPolicyActive } from '@server/infrastructure/bi/originPolicyConfig.js'
import { describeReleaseStatus } from '@server/application/scheduling/releaseCheck.js'
const router = Router()

router.use(requireSession, requireSuperadmin)

/** Per-agent resolved entry. Top-level `spec` + `source` describe the
 * AppSettings-doc tier ONLY (unchanged from the original shape — the
 * existing UI binds to this). The `model` sub-block surfaces the full
 * resolver chain's result so the operator sees the actually-running
 * model even when the doc tier is unset; `temperature` does the same
 * for sampling temperature, which used to be invisible in the admin UI
 * before this surface widened. */
export interface ResolvedAgentEntry extends ResolvedAgentModelDefault {
  /** Full resolver-chain result for the model — what `resolveAgentConfig`
   * would return at the call site. Differs from the top-level
   * `{spec,source}` (which only reports the AppSettings tier) in that
   * `model.spec` always resolves to a string (the chain falls through
   * to env / hardcoded floor) and `model.source` names whichever tier
   * actually produced the value. The UI pre-fills the dropdown from
   * this when the doc tier is unset. */
  model: {
    spec: string
    source: import('@server/application/agents/resolveAgentConfig.js').ResolvedAgentModelSource
    /** Set when this install cannot use the model. */
    unavailableReason?: UnavailableReason
  }
  /** Full resolver-chain result for temperature. `value` is `null` when
   * the chain bottoms out at `'unset'` (AI SDK uses provider default).
   * `source` names the tier — `'app-settings'` when pinned in this
   * doc, otherwise the env tier or `'unset'`. */
  temperature: {
    value: number | null
    source: import('@server/application/agents/resolveAgentConfig.js').ResolvedAgentTemperatureSource
  }
}

/** Shape of the `resolved` block returned by GET. Each field surfaces
 * BOTH the resolved value AND the source tier it came from (`doc` /
 * `env` / `builtIn` / `unset`) so the admin UI can render provenance.
 * `agentModels` covers every agent the Models page surfaces — the
 * canonical list is `ADMIN_AGENT_NAMES` in `db/models/AppSettings.ts`,
 * so the count stays accurate as agents are added or removed. */
export interface ResolvedAppSettings {
  agentModels: {
    planner: ResolvedAgentEntry
    generator: ResolvedAgentEntry
    healer: ResolvedAgentEntry
    analyzer: ResolvedAgentEntry
    auditor: ResolvedAgentEntry
    scanner: ResolvedAgentEntry
    proposer: ResolvedAgentEntry
    refiner: ResolvedAgentEntry
    dedupJudge: ResolvedAgentEntry
  }
  defaultRunBudgets: ResolvedRunBudgets
  /** What runs use for an org with no budget of its own, where it comes
   * from, and what an empty box here falls back to. `defaultRunBudgets`
   * above stays the saved value alone. */
  orgDefaultRunBudgets: Record<keyof ResolvedRunBudgets, OrgDefaultRunBudget>
  /** The three context and retry caps report their saved value only. The
   * time limit reports the value in effect and its tier, because its env
   * var is commonly pinned by deploy settings and the page must show it. */
  agentRuntimeCaps: Omit<ResolvedAgentRuntimeCaps, 'llmCallSeconds'> & {
    llmCallSeconds: ResolvedAgentLlmCallSeconds
  }
  testSimilarity: ResolvedTestSimilarity
  emailTemplates: ResolvedEmailTemplateOverrides
  /** Planner RAG-augmentation knobs. Each value
   * here is the resolved cascade result — what the next planner
   * kickoff would observe. The UI binds form inputs to the doc-tier
   * value (from `doc.plannerRag`) and shows these resolved values
   * as placeholders for unset fields so the operator sees built-in
   * vs. env defaults explicitly. */
  plannerRag: {
    augmentationEnabled: boolean
    similarityThreshold: number
    hardKCap: number
    backgroundTotalCapChars: number
    /** The built-in defaults the resolvers would fall back to when
     * neither doc-tier nor env-tier is set. Surfaced so the UI can
     * render a "default: 0.55" hint next to each input without
     * hardcoding the numbers in two places. */
    defaults: {
      augmentationEnabled: boolean
      similarityThreshold: number
      hardKCap: number
      backgroundTotalCapChars: number
    }
  }
  /** Resolved per-field input-class cap (AppSettings → env → built-in 6). */
  inputVariations: ResolvedInputClassesCap
  /** Which sites reference-doc links can reach: the choice with its
   * source, what "Reset to default settings" fills in, and the lists. */
  referenceDocLinks: ResolvedReferenceDocLinkSettings
}

/** Build the resolved agent entry by walking BOTH the AppSettings-only
 * tier (top-level `spec`+`source` so existing UI keeps working) AND
 * the full resolver chain (so the UI can pre-fill what's actually
 * running). The `request: {}` arg drops the per-run override tier —
 * the GET handler isn't a runtime call site so per-run wouldn't make
 * sense here anyway. */
function buildResolvedAgentEntry(adminKey: AdminAgentName): ResolvedAgentEntry {
  const docOnlyModel = resolveAgentModelDefault(adminKey)
  const runtime = ADMIN_TO_RUNTIME[adminKey]
  // The effective chain, not `resolveAgentConfig`: that one refuses a model
  // this install cannot use (and one the origin policy excludes), and this
  // read is what the Models screen needs to SHOW such a model so it can be
  // replaced. It also skips the resolver's pricing-discovery write, which a
  // read has no business making.
  const model = resolveAgentModelEffective(runtime)
  const temperature = resolveAgentTemperatureEffective(runtime)
  // Said here as well as on catalog rows: a saved model the catalog retired
  // has no row to carry it, and the screen still has to mark it.
  const availability = modelAvailability(model.model)
  return {
    spec: docOnlyModel.spec,
    source: docOnlyModel.source,
    model: {
      spec: model.model,
      source: model.modelSource,
      ...(availability.available ? {} : { unavailableReason: availability.reason }),
    },
    temperature: {
      value: temperature.temperature ?? null,
      source: temperature.temperatureSource,
    },
  }
}

// ── GET ────────────────────────────────────────────────────────────────

router.get('/', async (_req, res) => {
  try {
    const doc = await getAppSettings()
    const resolved: ResolvedAppSettings = {
      agentModels: {
        planner: buildResolvedAgentEntry('planner'),
        generator: buildResolvedAgentEntry('generator'),
        healer: buildResolvedAgentEntry('healer'),
        analyzer: buildResolvedAgentEntry('analyzer'),
        auditor: buildResolvedAgentEntry('auditor'),
        scanner: buildResolvedAgentEntry('scanner'),
        proposer: buildResolvedAgentEntry('proposer'),
        refiner: buildResolvedAgentEntry('refiner'),
        dedupJudge: buildResolvedAgentEntry('dedupJudge'),
      },
      defaultRunBudgets: resolveDefaultRunBudgets(),
      orgDefaultRunBudgets: resolveOrgDefaultRunBudgetSources(),
      agentRuntimeCaps: { ...resolveAgentRuntimeCaps(), llmCallSeconds: resolveAgentLlmCallSeconds() },
      testSimilarity: resolveTestSimilarity(),
      emailTemplates: resolveEmailTemplateOverrides(),
      plannerRag: {
        augmentationEnabled: resolvePlannerRagAugmentationEnabled(),
        similarityThreshold: resolvePlannerRagSimilarityThreshold(),
        hardKCap: resolvePlannerRagHardKCap(),
        backgroundTotalCapChars: resolvePlannerRagBackgroundTotalCapChars(),
        defaults: { ...PLANNER_RAG_DEFAULTS },
      },
      inputVariations: resolveInputClassesCap(),
      // Resolved from the doc just read, not the cached snapshot — the
      // same source the link routes use.
      referenceDocLinks: resolveReferenceDocLinkSettings(doc.referenceDocLinks),
    }
    res.json({
      _id: doc._id,
      agentModels: doc.agentModels,
      defaultRunBudgets: doc.defaultRunBudgets,
      agentRuntimeCaps: doc.agentRuntimeCaps,
      testSimilarity: doc.testSimilarity,
      emailTemplates: doc.emailTemplates,
      plannerRag: doc.plannerRag,
      inputVariations: doc.inputVariations,
      referenceDocLinks: doc.referenceDocLinks,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
      resolved,
      // The per-agent capability requirements the model picker filters
      // and warns on. SERVED, never mirrored in the frontend: this rule decides
      // whether a run may spend money, and hand-copying a correctness rule into
      // a second place is exactly the kind of drift that took real work to
      // remove from the agent prompts. It rides on this response because the page
      // already fetches it, so no new endpoint and no extra round trip. Each
      // entry also carries the agent's advisory `bar` (context size and the
      // capabilities it should have), which drives the "Fits the <Agent>" chip
      // and the assign-time warning. It is a fixed table, so reading it never
      // touches the agent's model chain.
      agentCapabilityRequirements: AGENT_CAPABILITY_REQUIREMENTS,
      // When the origin policy is on, excluded models are not in the
      // catalog at all, so the assignment picker must stop offering an
      // off-catalog model it would normally keep visible. Rides on this
      // response for the same reason the line above does.
      originPolicyActive: isOriginPolicyActive(),
      // The Global Admin version panel's release line: whether a newer
      // release is out, when the check last ran, and whether checking is
      // on. Computed on the server so the panel never compares versions.
      release: describeReleaseStatus(doc.releaseCheck),
    })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to read app settings',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// ── PUT ────────────────────────────────────────────────────────────────

interface ValidatedUpdate {
  agentModels?: IAgentModelDefaults
  defaultRunBudgets?: IDefaultRunBudgets
  agentRuntimeCaps?: IAgentRuntimeCaps
  testSimilarity?: ITestSimilarity
  emailTemplates?: IEmailTemplateOverrides
  plannerRag?: IPlannerRagConfig
  inputVariations?: IInputVariationsSettings
  referenceDocLinks?: IReferenceDocLinkSettings
}

/** Validate the PUT body and produce a sanitized $set payload. Returns
 * either the cleaned object or a 400-ready error message naming the
 * offending field.
 *
 * Each field group is validated independently — an omitted group is
 * not touched; a present group fully replaces the prior value. Empty
 * strings on string fields are stripped to `undefined` (a half-filled
 * form should fall through to env/built-in, not shadow it with `''`). */
function validateBody(input: unknown): { ok: true; value: ValidatedUpdate } | { ok: false; error: string } {
  if (!input || typeof input !== 'object') {
    return { ok: false, error: 'Body must be an object' }
  }
  const body = input as Record<string, unknown>
  const out: ValidatedUpdate = {}

  if ('agentModels' in body) {
    const r = validateAgentModelsInput(body.agentModels)
    if (!r.ok) return r
    out.agentModels = r.value
  }
  if ('defaultRunBudgets' in body) {
    const r = validateDefaultRunBudgets(body.defaultRunBudgets)
    if (!r.ok) return r
    out.defaultRunBudgets = r.value
  }
  if ('agentRuntimeCaps' in body) {
    const r = validateAgentRuntimeCaps(body.agentRuntimeCaps)
    if (!r.ok) return r
    out.agentRuntimeCaps = r.value
  }
  if ('testSimilarity' in body) {
    const r = validateTestSimilarity(body.testSimilarity)
    if (!r.ok) return r
    out.testSimilarity = r.value
  }
  if ('emailTemplates' in body) {
    const r = validateEmailTemplates(body.emailTemplates)
    if (!r.ok) return r
    out.emailTemplates = r.value
  }
  if ('plannerRag' in body) {
    const r = validatePlannerRag(body.plannerRag)
    if (!r.ok) return r
    out.plannerRag = r.value
  }
  if ('inputVariations' in body) {
    const r = validateInputVariations(body.inputVariations)
    if (!r.ok) return r
    out.inputVariations = r.value
  }
  if ('referenceDocLinks' in body) {
    const r = validateReferenceDocLinks(body.referenceDocLinks)
    if (!r.ok) return r
    out.referenceDocLinks = r.value
  }
  return { ok: true, value: out }
}

/** Most sites one list may hold. Far more than any install needs, and
 * enough to keep one Save from holding thousands of patterns that every
 * link would then check. */
const MAX_SITES_PER_LIST = 500

/** Validate the "Links OttoTester can read" card. The whole group is
 * replaced on Save: `internalAddresses` absent or null clears the saved
 * choice so the install's own setting applies again ("Reset to default
 * settings"), and each list is checked line by line. Messages are
 * written for the admin who typed the list, since the card shows them
 * as they are. */
function validateReferenceDocLinks(
  input: unknown,
): { ok: true; value: IReferenceDocLinkSettings } | { ok: false; error: string } {
  if (input == null) return { ok: true, value: {} }
  if (typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'referenceDocLinks must be an object' }
  }
  const src = input as Record<string, unknown>
  const out: IReferenceDocLinkSettings = {}
  const choice = src.internalAddresses
  if (choice !== undefined && choice !== null) {
    if (choice !== 'blocked' && choice !== 'allowed') {
      return { ok: false, error: 'Pick which sites links can reach.' }
    }
    out.internalAddresses = choice
  }
  const lists = [
    ['alwaysAllow', 'Always allow'],
    ['neverRead', 'Never read'],
  ] as const
  for (const [key, label] of lists) {
    const value = src[key]
    if (value === undefined || value === null) continue
    if (!Array.isArray(value) || value.some(line => typeof line !== 'string')) {
      return { ok: false, error: `referenceDocLinks.${key} must be a list of lines` }
    }
    const checked = checkSiteList(value as string[])
    if (!checked.ok) return { ok: false, error: siteListError(label, checked.problem) }
    if (checked.sites.length > MAX_SITES_PER_LIST) {
      return { ok: false, error: `${label} can hold up to ${MAX_SITES_PER_LIST} sites.` }
    }
    if (checked.sites.length > 0) out[key] = checked.sites
  }
  return { ok: true, value: out }
}

/** "Always allow, line 3, isn't a site: "https://docs.corp.local/x".
 * Write just the name, like docs.corp.local." — the wording on the
 * approved mockup. */
function siteListError(label: string, problem: SiteListProblem): string {
  const fix = problem.suggestedName
    ? `Write just the name, like ${problem.suggestedName}.`
    : 'Write a name like wiki.corp.local, a name with * in it, or an address range like 10.20.0.0/16.'
  return `${label}, line ${problem.line}, isn't a site: "${problem.shown}". ${fix}`
}

/** Validate the input-variations field group. `maxClassesPerField`
 * is an integer in [1, INPUT_CLASSES_CAP_MAX]. An omitted/empty field stays
 * unset and the resolver falls through to the `MAX_INPUT_CLASSES_PER_FIELD`
 * env var, then the built-in 6. Mirrors `validateAgentRuntimeCaps`'s
 * bounded-positive-integer shape. */
function validateInputVariations(input: unknown): { ok: true; value: IInputVariationsSettings } | { ok: false; error: string } {
  if (input == null) return { ok: true, value: {} }
  if (typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'inputVariations must be an object' }
  }
  const src = input as Record<string, unknown>
  const out: IInputVariationsSettings = {}
  if ('maxClassesPerField' in src) {
    const v = src.maxClassesPerField
    if (v !== undefined && v !== null) {
      if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v) || v < 1 || v > INPUT_CLASSES_CAP_MAX) {
        return { ok: false, error: `inputVariations.maxClassesPerField must be a whole number in [1, ${INPUT_CLASSES_CAP_MAX}]` }
      }
      out.maxClassesPerField = v
    }
  }
  return { ok: true, value: out }
}

/** Validate the `plannerRag` field group. Each
 * field is optional; an absent field means "no doc-tier override
 * — fall through to env." Out-of-range values are rejected at the
 * 400 here rather than silently swallowed by the resolver — the
 * admin UI should never persist a malformed knob. */
function validatePlannerRag(input: unknown): { ok: true; value: IPlannerRagConfig } | { ok: false; error: string } {
  if (input == null) return { ok: true, value: {} }
  // `typeof [] === 'object'` is true; without an explicit
  // Array.isArray guard a malformed payload like `plannerRag: []`
  // would slip through as `{}`.
  if (typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'plannerRag must be an object' }
  }
  const src = input as Record<string, unknown>
  const out: IPlannerRagConfig = {}

  if ('augmentationEnabled' in src && src.augmentationEnabled !== undefined && src.augmentationEnabled !== null) {
    if (typeof src.augmentationEnabled !== 'boolean') {
      return { ok: false, error: 'plannerRag.augmentationEnabled must be a boolean' }
    }
    out.augmentationEnabled = src.augmentationEnabled
  }

  if ('similarityThreshold' in src && src.similarityThreshold !== undefined && src.similarityThreshold !== null) {
    const v = src.similarityThreshold
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      return { ok: false, error: 'plannerRag.similarityThreshold must be a finite number in [0, 1]' }
    }
    if (v < 0 || v > 1) {
      return { ok: false, error: `plannerRag.similarityThreshold must be in [0, 1] (got ${v})` }
    }
    out.similarityThreshold = v
  }

  if ('hardKCap' in src && src.hardKCap !== undefined && src.hardKCap !== null) {
    const v = src.hardKCap
    if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v) || v <= 0) {
      return { ok: false, error: 'plannerRag.hardKCap must be a positive integer' }
    }
    out.hardKCap = v
  }

  if ('backgroundTotalCapChars' in src && src.backgroundTotalCapChars !== undefined && src.backgroundTotalCapChars !== null) {
    const v = src.backgroundTotalCapChars
    if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v) || v <= 0) {
      return { ok: false, error: 'plannerRag.backgroundTotalCapChars must be a positive integer' }
    }
    out.backgroundTotalCapChars = v
  }

  return { ok: true, value: out }
}


function validateDefaultRunBudgets(input: unknown): { ok: true; value: IDefaultRunBudgets } | { ok: false; error: string } {
  if (input == null) return { ok: true, value: {} }
  if (typeof input !== 'object') return { ok: false, error: 'defaultRunBudgets must be an object' }
  const src = input as Record<string, unknown>
  const out: IDefaultRunBudgets = {}
  for (const f of ['iterationsPerTestCase', 'iterationsPerScript', 'iterationsPerHeal'] as const) {
    if (!(f in src)) continue
    const v = src[f]
    if (v === undefined || v === null) continue
    if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v) || v <= 0) {
      return { ok: false, error: `defaultRunBudgets.${f} must be a positive integer` }
    }
    out[f] = v
  }
  return { ok: true, value: out }
}

/** Validate the agent-runtime caps field group. Positive
 * integers with per-field floors so a fat-fingered tiny value can't
 * wedge a run: the snapshot window and retry budget must be ≥1, and the
 * soft-trim threshold ≥1000 chars (anything smaller would trim on the
 * first tool result). An omitted/empty field stays unset and falls
 * through to env/built-in. The floors are shared with the runtime
 * resolvers (`AGENT_RUNTIME_CAP_MIN`) so the UI, env tier, and doc tier
 * all enforce the same minimum. The time limit also has a ceiling
 * (`AGENT_RUNTIME_CAP_MAX`): 30–600 seconds. */
function validateAgentRuntimeCaps(input: unknown): { ok: true; value: IAgentRuntimeCaps } | { ok: false; error: string } {
  if (input == null) return { ok: true, value: {} }
  if (typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'agentRuntimeCaps must be an object' }
  }
  const src = input as Record<string, unknown>
  const out: IAgentRuntimeCaps = {}
  for (const f of ['snapshotWindow', 'contextSoftTrimChars', 'generatorRetryBudget', 'llmCallSeconds'] as const) {
    if (!(f in src)) continue
    const v = src[f]
    if (v === undefined || v === null) continue
    const min = AGENT_RUNTIME_CAP_MIN[f]
    const max = f === 'llmCallSeconds' ? AGENT_RUNTIME_CAP_MAX.llmCallSeconds : undefined
    if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v) || v < min || (max !== undefined && v > max)) {
      const range = max !== undefined ? `from ${min} to ${max}` : `≥ ${min}`
      return { ok: false, error: `agentRuntimeCaps.${f} must be an integer ${range}` }
    }
    out[f] = v
  }
  return { ok: true, value: out }
}

/** Validate the test-similarity field group. `duplicateThreshold`
 * is a cosine — a finite float in [0, 1]. An omitted/empty field stays
 * unset and falls through to env/built-in. */
function validateTestSimilarity(input: unknown): { ok: true; value: ITestSimilarity } | { ok: false; error: string } {
  if (input == null) return { ok: true, value: {} }
  if (typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'testSimilarity must be an object' }
  }
  const src = input as Record<string, unknown>
  const out: ITestSimilarity = {}
  if ('duplicateThreshold' in src) {
    const v = src.duplicateThreshold
    if (v !== undefined && v !== null) {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) {
        return { ok: false, error: 'testSimilarity.duplicateThreshold must be a number between 0 and 1' }
      }
      out.duplicateThreshold = v
    }
  }
  // Dedup judge on/off.
  if ('judgeEnabled' in src) {
    const v = src.judgeEnabled
    if (v !== undefined && v !== null) {
      if (typeof v !== 'boolean') {
        return { ok: false, error: 'testSimilarity.judgeEnabled must be a boolean' }
      }
      out.judgeEnabled = v
    }
  }
  return { ok: true, value: out }
}

/** Header-injection guard for the email-template surface.
 * `senderName` flows into the raw `From:` header as
 * `"${senderName}" <email>`, and `subjectPrefix` flows into the
 * `Subject:` header. Either CR/LF or unescaped quotes/backslash in
 * those values can break the MIME header or inject sibling headers
 * (CRLF injection: classic header-smuggling). The full character set
 * we reject covers C0 controls (\x00-\x1f) and DEL (\x7f); we also
 * reject the encapsulating double-quote and the escape backslash
 * since they'd break the quoted-string form `"${name}"` the message
 * builder uses. */
const HEADER_INJECTION_PATTERN = /[\x00-\x1f\x7f"\\]/

function validateEmailTemplates(input: unknown): { ok: true; value: IEmailTemplateOverrides } | { ok: false; error: string } {
  if (input == null) return { ok: true, value: {} }
  if (typeof input !== 'object') return { ok: false, error: 'emailTemplates must be an object' }
  const src = input as Record<string, unknown>
  const out: IEmailTemplateOverrides = {}
  for (const f of ['subjectPrefix', 'senderName'] as const) {
    if (!(f in src)) continue
    const v = src[f]
    if (v === undefined || v === null) continue
    if (typeof v !== 'string') return { ok: false, error: `emailTemplates.${f} must be a string` }
    const trimmed = v.trim()
    if (trimmed) {
      if (HEADER_INJECTION_PATTERN.test(trimmed)) {
        return {
          ok: false,
          error: `emailTemplates.${f}: contains control characters, quotes, or backslashes that would break the email MIME headers — strip these before saving`,
        }
      }
      out[f] = trimmed
    }
  }
  return { ok: true, value: out }
}

router.put('/', async (req, res) => {
  const validation = validateBody(req.body)
  if (!validation.ok) {
    return res.status(400).json({ error: validation.error })
  }
  const update = validation.value
  const touchedGroups = Object.keys(update)

  try {
    const updated = await auditedAction<IAppSettings>(
      {
        action: AUDIT_ACTIONS.appSettings.updated,
        actorUserId: req.user!.id,
        targetType: AUDIT_TARGET_TYPES.app_settings,
        targetId: APP_SETTINGS_SINGLETON_ID,
        meta: { fieldGroups: touchedGroups, via: req.originalUrl },
      },
      async () => {
        // Build a $set object that only touches the field groups the
        // caller actually sent. The `agentModels` group needs special
        // handling: it has per-agent sub-keys (planner / generator /
        // healer / analyzer / auditor / scanner / proposer) that are
        // independently editable from the admin Models page, and the
        // UI only sends the agents the operator actually edited (see
        // `apps/frontend/.../Admin/Agents/Models/index.tsx` —
        // "only persist when the operator actually edited the row").
        // A naive `$set: { agentModels: <partial> }` would REPLACE the
        // entire `agentModels` subdocument with the partial, wiping
        // every agent the operator didn't edit this session. The
        // user-visible symptom of that bug was "changes to one agent
        // don't survive a save of another agent" — and on a restart,
        // the affected agents show their env-fallback values because
        // their doc-tier override was silently dropped on a prior
        // save. Defense-in-depth fix: use dot-path `$set` per agent so
        // only the edited agents' subdocs are touched.
        //
        // The other field groups (defaultRunBudgets,
        // emailTemplates, plannerRag, tierLimitsOverride) DO follow
        // the wholesale-replace contract — each is one form section
        // that sends every sub-field on every save, so the previous
        // semantics are correct for them and we keep the original
        // group-level `$set`.
        const $set: Record<string, unknown> = {}
        for (const k of touchedGroups) {
          if (k === 'agentModels') {
            const am = (update.agentModels ?? {}) as Record<string, unknown>
            for (const agent of Object.keys(am)) {
              $set[`agentModels.${agent}`] = am[agent]
            }
            // When the body's `agentModels: {}` is empty (operator
            // saved without dirty rows) we add no entries — leaves
            // every existing override intact, same shape as the
            // group being omitted from the body entirely.
            continue
          }
          $set[k] = (update as Record<string, unknown>)[k]
        }
        // `updateAppSettings` refreshes the in-process cache on
        // success — that's the whole reason the write goes through
        // the helper rather than directly through the model.
        return updateAppSettings($set)
      },
      (doc) => ({
        agentModels: doc.agentModels,
          defaultRunBudgets: doc.defaultRunBudgets,
        agentRuntimeCaps: doc.agentRuntimeCaps,
        testSimilarity: doc.testSimilarity,
        emailTemplates: doc.emailTemplates,
        // Include plannerRag so updates to the
        // RAG-augmentation knobs are captured in the audit `after`
        // snapshot, mirroring the other field groups.
        plannerRag: doc.plannerRag,
        inputVariations: doc.inputVariations,
        // Which sites links can reach, so the audit entry records the
        // lists an admin saved, not just that the group changed.
        referenceDocLinks: doc.referenceDocLinks,
      }),
    )

    res.json({
      _id: updated._id,
      agentModels: updated.agentModels,
      defaultRunBudgets: updated.defaultRunBudgets,
      agentRuntimeCaps: updated.agentRuntimeCaps,
      testSimilarity: updated.testSimilarity,
      emailTemplates: updated.emailTemplates,
      // Same Slice 3B addition: surface plannerRag in the PUT
      // response shape so it matches AppSettingsDoc on the wire.
      plannerRag: updated.plannerRag,
      inputVariations: updated.inputVariations,
      referenceDocLinks: updated.referenceDocLinks,
      createdAt: updated.createdAt,
      updatedAt: updated.updatedAt,
    })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to update app settings',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

export default router
