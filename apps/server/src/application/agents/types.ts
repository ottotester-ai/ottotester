/**
 * Shared types for agent context — used by pipeline and all agents.
 */
import type { TokenTracker } from './tokenTracker.js'
import type { TestRunRequest, TestRunProgress, LogAgent } from '@server/types/index.js'
import type { RunLogWords } from '@ottotester/shared-types'
import type { BrowserConfig } from '@server/infrastructure/playwright/index.js'
import type { RunUserLease } from '@server/infrastructure/playwright/testUser.js'
import type { Span as OtelSpan } from '@opentelemetry/api'
import type { HintRuntimeTracker } from '@server/domain/hints/runtimeTracker.js'
import type { IAgentModelDefaults } from '@server/db/models/AppSettings.js'
import type { RunChains } from '@server/application/pipeline/runArtifacts.js'

/**
 * Activity-log callback shared across the pipeline. The optional
 * third `details` argument carries an expand-on-demand
 * "thinking" payload — the model's reasoning narration plus its
 * per-iteration action list. The optional fourth `agent` argument
 * is an explicit agent-tag override for log lines emitted by
 * an agent that runs *inside* another phase — the `auditor` and `rag`
 * hint retrieval — which the coarse `progress.phase` cannot express.
 * Omitted by every ordinary call site; the orchestrator's `log()`
 * then falls back to `phaseToAgent(progress.phase)`. Additive: two-
 * and three-arg call sites and implementations remain assignable.
 */
export type LogFn = (
  level: 'info' | 'warn' | 'error' | 'debug',
  message: string,
  details?: string,
  agent?: LogAgent,
  /** Optional `provider:model` spec the row pertains to. Stamped on
   * the per-agent "Using <model>" announcement each runner emits at
   * start so the activity-log row carries the model as a structured
   * field (not just text). Field name mirrors `TokenTracker.modelSpec`
   * and matches the persisted column on `TestRunLog`. Omitted by
   * non-LLM-call log lines (which is most of them). Additive — every
   * existing call site (2-, 3-, or 4-arg) remains assignable. */
  modelSpec?: string,
  /** The line's stage and result words as data, when `logRunLine` built
   * it. Saved on the row beside the text, for the run log's filters. A
   * forwarder that drops it leaves the line with no words, never wrong
   * ones. Additive, like the fields before it. */
  words?: RunLogWords,
) => void

export interface AgentContext {
  runId: string
  runDir: string
  /** The run's own system user, reserved at run start. Every launch in
   * the run starts as it. */
  runUser: RunUserLease
  workspaceId: string
  /** Org owning this run's workspace. Required so per-phase iteration
   * budgets can be resolved against `OrganizationSettings.runBudgets`.
   * Populated by the orchestrator from the workspace
   * doc's orgId before any agent runs. */
  orgId: string
  /** Effective per-agent model selection for the run's org.
   * Resolved ONCE at run start via the entitlement port's
   * `allowedModelsForWorkspace` / `allowedModelsForOrg` — empty for a
   * self-hosted org (engine-default models) — and threaded to every in-run
   * `resolveAgentConfig(agent, request,
   * orgAgentModels)` call as the `'org'` resolution tier.
   * Sits between per-run `request.agentConfig` and the global
   * AppSettings tier in precedence. Empty object `{}` when the org/plan
   * sets no per-agent model — the chain then behaves exactly as before
   * (AppSettings → env → hardcoded). Scanner/proposer are out of scope
   * (their own deferred slice) and don't read this. */
  orgAgentModels?: IAgentModelDefaults
  request: TestRunRequest
  browserConfig: BrowserConfig
  progress: TestRunProgress
  tokenTracker: TokenTracker
  isCancelled: () => boolean
  onProgress: (progress: TestRunProgress) => void
  log: LogFn
  /** The values no agent may see, read fresh each time: the run's sign-in
   * passwords and tokens, and its picked Test Data Sets' secret values. The
   * run log and the traces scrub the same list. Agents that drive a browser
   * or read a failure's output pass it to their `AgentRunner`. Absent in
   * tests that build a context by hand. */
  hiddenValues?: () => ReadonlyArray<string>
  /** Add values to that list. `fill_from_test_data` adds the exact value it
   * types, which differs from the stored one for a column that gets a new
   * value each run, and the generator adds the secret values of the Set its
   * test is linked to. */
  hideValues?: (values: readonly string[]) => void
  /** Active `phase:*` OTel span the orchestrator opened for this
   * pipeline stage. Agent files don't read this directly to
   * wire parentage — the orchestrator wraps each phase body in
   * `context.with(phaseCtx, ...)`, so `agent:*` spans created inside
   * the callback inherit `phaseSpan` as their OTel parent
   * automatically via context propagation. The field is retained on
   * the context as a hint for callers that still want an explicit
   * handle (e.g., for span attributes, or for a future
   * non-context-propagating consumer). Null/absent when observability
   * is disabled. */
  phaseSpan?: OtelSpan | null
  /** Application summary resolved at run start from the parent
   * Application doc (canonical, user-editable). Variant.scan.* is the
   * per-scan audit-trail source, not the agent input. Threaded into
   * the planner's system prompt only (other agents over-anchor on
   * "test every feature listed"). Absent => planner falls back to
   * no-summary opener. */
  applicationSummary?: string
  /** Application domain label resolved at run start from the parent
   * Application doc (canonical, user-editable). Variant.scan.* is the
   * per-scan audit-trail source, not the agent input. Threaded into
   * every agent's system prompt as application context. Absent =>
   * agents use their generic openers. */
  applicationDomain?: string
  /** Application usage-context prose resolved at run start from the
   * parent Application doc (canonical, user-editable). Variant.scan.*
   * is the per-scan audit-trail source, not the agent input. 200-500
   * char free-form description of users, stakes, and default test
   * posture. Absent => agents use their generic openers. */
  applicationUsageContext?: string
  /** Human-readable application name (e.g., "Trademark Search").
   * Threaded into agent prompts as `appName` so the LLM sees a real
   * grounding label instead of the applicationId UUID. Absent => agents
   * fall back to applicationId. */
  applicationName?: string
  /** Pre-computed planner-prompt augmentation from reference docs.
   * Resolved at run start by
   * `buildCandidateAugmentation`; carries the discriminated outcome
   * for the prompt builder to branch on:
   *
   *   - `'rag'`         — retrieved candidates + background context
   *                       (the default).
   *   - `'legacy-raw'`  — kill-switch off; the reference documents
   *                       go in raw, under `## REFERENCE DOCUMENTS`.
   *   - `'none'`        — no docs uploaded, OR augmentation produced
   *                       nothing usable (no above-threshold matches
   *                       AND no background context).
   *
   * Absent => the orchestrator skipped augmentation entirely (e.g.,
   * non-planner agent paths that don't need it). Prompt builders
   * default to `none`-equivalent rendering when this is omitted. */
  augmentation?:
    | {
        kind: 'rag'
        suggestedCandidates: ReadonlyArray<{
          id: string
          name: string
          description: string
          // Three kinds (validation/error-handling was folded into
          // negative). Mirrors CandidateTestIntent; kept inline here.
          intent?:
            | 'happy-path'
            | 'negative'
            | 'edge-case'
          preconditions?: string[]
          steps?: Array<{
            perform?: string
            expect: Array<{ kind: 'freeform'; description: string }>
          }>
          tags?: string[]
        }>
        backgroundContexts: ReadonlyArray<{
          filename: string
          backgroundContext: string
          truncated: boolean
        }>
      }
    | {
        kind: 'legacy-raw'
        referenceDocs: ReadonlyArray<{ filename: string; text: string }>
      }
    | { kind: 'none' }
  /** User-authored Agent Prompt for the variant. The text the
   * user types into the Templates page's Agent Prompt textarea,
   * persisted as `Variant.aiInstructions`. Threaded into healer +
   * analyzer system prompts so those agents can suppress
   * heals/hints that would contradict stated user intent. Absent or
   * empty => the wrapper block + suppression directive are omitted
   * (same behavior as before this field existed). */
  agentPromptText?: string
  /** Per-run hint extraction tracker (ADR-0007). Generator,
   * executor, and healer call `hintTracker.recordFailure(...)` on
   * hard failures; the orchestrator calls `drainPending()` once at
   * end of pipeline and feeds the queue to `extractFromFailures`.
   * Constructed by the orchestrator at run start — required, not
   * optional, so phases never have to null-check before recording. */
  hintTracker: HintRuntimeTracker
  /** Credential env vars (AUTH_<ROLE>_<FIELD>) for every credentialed
   * role on the variant — composed once at run start via
   * `composeCredentialEnv(credentials)`. Propagated into the agent-
   * phase MCP subprocess so fixture specs run as seedFiles can call
   * `assertCredentialEnv` and read `process.env.AUTH_*`.
   * Before this, only the execute phase received these — the
   * generator's `generator_setup_page` ran the fixture against a
   * subprocess with empty AUTH env, surfacing the misleading
   * "Visible AUTH_* keys in subprocess: (none)" error. Execute phase
   * extends this with OTTOTESTER_* metadata via spread; it does NOT
   * re-compose. Empty object when the variant has no credentials. */
  authEnv: Record<string, string>
  /** What the generator needs to run a test's prerequisites before it
   * explores it (ADR 0041). Built once per run by the orchestrator. Absent
   * on paths that set nothing up, which explore as before. */
  exploreSetup?: ExploreSetupServices
}

/** The run-wide pieces the generator's exploration setup reads. */
export interface ExploreSetupServices {
  /** The run's data environment, as the run step gets it: run id, token,
   * server address and sign-in settings. Built for each setup, from the
   * same builder as the run step's. */
  dataEnv: () => Promise<Record<string, string>>
  /** The run's one record of roles whose sign-in was locked out, shared
   * with the heal loop. A setup checks it first and adds to it. */
  lockedOutRoles: Set<string>
  /** The next setup's pass name, `explore-<n>`, counted across every test
   * and attempt in the run, so no two setups share values. */
  nextPass: () => string
  /** The run groups the run's Playwright config was last written from, with
   * the sign-in steps they need and each chain test's name by its file. A
   * setup runs under one of that config's projects, so it must use these
   * groups, not a read of its own: a test with its own copy is only in its
   * copy's project. Asked again before each setup: the config is written
   * again first when a script written since opens another saved session.
   * Rejects when the config hasn't been written, which blocks every test
   * that needs a setup. */
  runChains: () => Promise<RunChains>
}
