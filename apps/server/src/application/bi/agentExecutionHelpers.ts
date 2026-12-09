/**
 * Helpers for writing `AgentExecution` rows — hash composition
 * for the context-provenance fields + a small adapter that captures
 * the boilerplate every agent runner would otherwise re-implement.
 *
 * Why hashes for the provenance fields: BI's purpose for these fields
 * is change-detection ("did the planner output drift when the
 * application context changed?"), not forensic replay (which is what
 * the originals on the TestRun + variant docs are for). Hashing keeps
 * AgentExecution rows small + fixed-size while preserving the
 * change-detection signal. SHA-256 truncated to 16 hex chars: short
 * enough to fit cleanly in compound indexes, collision-resistant
 * enough for the tens-of-thousands-of-rows scale this collection
 * will reach.
 */
import { createHash } from 'node:crypto'
import type { Span } from '@opentelemetry/api'
import { getMetricsRepository, type AgentExecutionInput } from '@server/infrastructure/bi/index.js'
import type { AgentName, AuditorStage, IAgentExecution } from '@server/db/biModels/AgentExecution.js'
import type { RunType } from '@server/db/models/TestExecution.js'

/** Schema version of the AgentExecution collection. Bumped in
 * lockstep with the model file's schema. */
export const AGENT_EXECUTION_SCHEMA_VERSION = 1

/** Read the installed `@playwright/mcp` package version at module
 * load. Used as the `mcpServerVersion` component of the tool-catalog
 * hash so the hash actually reflects MCP server upgrades — not just
 * allowlist changes (callers once weren't passing this, so the hash
 * semantics had silently degraded to allowlist-only). On read failure
 * (package not installed locally, which shouldn't happen in this
 * codebase but defends test envs) the
 * version is `'unknown'` — a stable sentinel so hashes still match
 * across runs in that degenerate case.
 *
 * `require` over `import ... with { type: 'json' }` because the
 * `.json` import attribute is still subject to bundler/runtime
 * quirks across our esbuild / tsx / vitest stack; `createRequire`
 * is the lowest-friction path and the module is loaded once. */
import { createRequire } from 'node:module'
import { logRunLine, type RunLog, type RunLogParts, type RunLogStage } from '@server/application/pipeline/runLogLines.js'
const requireFromHere = createRequire(import.meta.url)
function readPlaywrightMcpVersion(): string {
  try {
    const pkg = requireFromHere('@playwright/mcp/package.json') as { version?: string }
    return pkg.version ?? 'unknown'
  } catch {
    return 'unknown'
  }
}
export const PLAYWRIGHT_MCP_VERSION = readPlaywrightMcpVersion()

/** Payload an agent runner returns to the caller (orchestrator,
 * healRunner, etc.) so the caller can write its AgentExecution row
 * without the agent runner itself having to know about BI persistence.
 *
 * Agent runners produce this; callers pass it to `recordAgentExecution`
 * along with the run-level context they already have (runId, scope,
 * runType/isResume, span, timing brackets).
 *
 * `applicationContext` is the raw inputs the agent received — the
 * helper hashes them via `hashApplicationContext` so the agent runner
 * doesn't have to import the hash function. Same idea for `allowlist`
 * which gets piped through `hashToolCatalog`. */
export interface AgentExecutionPayload {
  agentModel: string
  temperature: number | null
  promptName: string
  promptVersion: number
  promptVersionId: string | null
  maxIterations: number | null
  iterationsConsumed: number | null
  applicationContext?: {
    applicationSummary?: string
    applicationDomain?: string
    applicationUsageContext?: string
  }
  /** MCP tool allowlist the agent used; the helper hashes it together
   * with mcpServerVersion. Undefined when the agent doesn't use MCP
   * (auditor stages don't). */
  toolAllowlist?: readonly string[]
  /** Span id of the agent's OWN `agent:<name>` span (the one the
   * agent runner opens internally via `startAgentSpan`), captured for
   * the AgentExecution row's `phoenixSpanId` field. Lets BI deep-link
   * into Phoenix at the EXACT agent's span — not the surrounding
   * `phase:*` span the orchestrator might have access to. When
   * supplied here, the helper uses it; when absent, it falls back to
   * `ctx.span?.spanContext().spanId` for callers that don't have an
   * internal span (the auditor stages). */
  agentSpanId?: string
  /** Reasoning string the agent emitted via its `reasoning`-bearing
   * tool. Persisted on the AgentExecution row's `reasoning`
   * field. Optional: agents not yet rolled out to reasoning-first
   * (planner, generator, healer, scanner pending PRs) and the
   * auditor (per-dimension rationale carries the equivalent signal)
   * omit it; old runs persist with null. The hard length cap is
   * enforced by the zod schema on the agent's tool input, not here. */
  reasoning?: string
}

/** Stable 16-char hex hash of the supplied object's JSON
 * serialization. Keys are sorted before hashing so two inputs that
 * differ only in property declaration order still hash identically.
 * Returns undefined when every field of the object is null/undefined/
 * empty-string — the row gets no hash rather than a hash of "nothing." */
export function hashContext(input: Record<string, string | number | boolean | null | undefined>): string | undefined {
  // Sort keys + filter out trivially-empty values. The "trivially-
  // empty" filter matches the spirit of "no context = no hash"; an
  // explicit zero or `false` is still a value worth capturing.
  const entries = Object.entries(input)
    .filter(([, v]) => v !== null && v !== undefined && v !== '')
    .sort(([a], [b]) => a.localeCompare(b))
  if (entries.length === 0) return undefined
  const json = JSON.stringify(Object.fromEntries(entries))
  return createHash('sha256').update(json).digest('hex').slice(0, 16)
}

/** Hash the application-context fields the agent saw. Matches the
 * shape of `ApplicationContextInputs` in `agents/prompts/applicationContext.ts`.
 * Returns undefined when all three are empty (no application context
 * was actually rendered). */
export function hashApplicationContext(input: {
  applicationSummary?: string
  applicationDomain?: string
  applicationUsageContext?: string
}): string | undefined {
  return hashContext({
    summary: input.applicationSummary,
    domain: input.applicationDomain,
    usageContext: input.applicationUsageContext,
  })
}

/** Hash the per-run free-text inputs that shift agent output —
 * `aiInstructions` + `additionalInstructions`. Returns undefined when
 * both are empty (no instructions were supplied). */
export function hashRequestInputs(input: {
  aiInstructions?: string
  additionalInstructions?: string
}): string | undefined {
  return hashContext({
    ai: input.aiInstructions,
    additional: input.additionalInstructions,
  })
}

/** Hash the MCP tool surface the agent ran with — composition of
 * MCP server version + the per-agent allowlist (sorted for stability).
 * Returns undefined when the caller provides no allowlist (the
 * auditor doesn't use MCP). */
export function hashToolCatalog(input: {
  mcpServerVersion?: string
  allowlist?: readonly string[]
}): string | undefined {
  if (!input.allowlist) return undefined
  const sorted = [...input.allowlist].sort()
  return hashContext({
    mcpServer: input.mcpServerVersion ?? '',
    allowlist: sorted.join(','),
  })
}

/** Run-level + scope context the caller (orchestrator / healRunner /
 * scanner route) supplies to `recordAgentExecution`. Mirrors what the
 * agent runners already receive on their context — the AgentExecution
 * row's denormalized scope fields come from here. */
export interface AgentExecutionWriteContext {
  runId: string
  workspaceId: string
  applicationId?: string
  variantId?: string
  runType: RunType
  isResume: boolean
  /** Free-text per-run inputs the agent saw (`aiInstructions`,
   * `additionalInstructions`). Hashed for the row; originals stay on
   * the TestRun document. */
  request?: {
    aiInstructions?: string
    additionalInstructions?: string
  }
  /** OTel span the agent ran inside, captured for the BI row's
   * `phoenixSpanId` field so dashboards can deep-link into Phoenix at
   * the exact agent's span. Undefined skips the field. */
  span?: Span | null
  startedAt: Date
  endedAt: Date
}

/**
 * Write one AgentExecution row capturing the agent's execution context.
 * Best-effort: a Mongo failure logs at warn and returns null rather
 * than throwing — same posture as the audit-write paths (BI is
 * observability, not a pipeline gate). The returned row's `_id` is
 * what audit rows stamp as `auditorExecutionId` when an auditor
 * writes its execution row.
 *
 * `agent === 'auditor'` requires a `stage` (one of the four downstream
 * agent names). Other agents must omit it. The repo's
 * `writeAgentExecution` enforces this invariant; here we forward what
 * the caller supplies.
 */
export async function recordAgentExecution(args: {
  ctx: AgentExecutionWriteContext
  agent: AgentName
  stage?: AuditorStage
  payload: AgentExecutionPayload
  /** Optional MCP server version stamp — composed into the tool
   * catalog hash alongside the allowlist. Omit for the auditor (no
   * MCP). When omitted, the hash uses an empty mcpServerVersion. */
  mcpServerVersion?: string
  log?: RunLog
}): Promise<IAgentExecution | null> {
  const { ctx, agent, stage, payload, mcpServerVersion, log } = args
  const input: AgentExecutionInput = {
    runId: ctx.runId,
    workspaceId: ctx.workspaceId,
    ...(ctx.applicationId !== undefined ? { applicationId: ctx.applicationId } : {}),
    ...(ctx.variantId !== undefined ? { variantId: ctx.variantId } : {}),
    agent,
    ...(stage !== undefined ? { stage } : {}),
    runType: ctx.runType,
    isResume: ctx.isResume,
    agentModel: payload.agentModel,
    temperature: payload.temperature,
    promptName: payload.promptName,
    promptVersion: payload.promptVersion,
    promptVersionId: payload.promptVersionId,
    maxIterations: payload.maxIterations,
    iterationsConsumed: payload.iterationsConsumed,
    startedAt: ctx.startedAt,
    endedAt: ctx.endedAt,
    schemaVersion: AGENT_EXECUTION_SCHEMA_VERSION,
  }
  if (payload.applicationContext) {
    const hash = hashApplicationContext(payload.applicationContext)
    if (hash) input.applicationContextHash = hash
  }
  if (ctx.request) {
    const hash = hashRequestInputs(ctx.request)
    if (hash) input.requestInputsHash = hash
  }
  if (payload.toolAllowlist) {
    // Default to the installed @playwright/mcp version so MCP server
    // upgrades produce a new hash even when callers don't supply
    // `mcpServerVersion` explicitly.
    const hash = hashToolCatalog({
      mcpServerVersion: mcpServerVersion ?? PLAYWRIGHT_MCP_VERSION,
      allowlist: payload.toolAllowlist,
    })
    if (hash) input.toolCatalogHash = hash
  }
  // Prefer the agent's own `agent:<name>` span id (set by the agent
  // runner that has access to its own internal span) over the
  // caller-supplied surrounding span. Falls back to the
  // ctx.span-derived id only when the payload doesn't supply one —
  // covers the auditor case (no internal agent span; the active
  // span IS the agent:auditor span the orchestrator opened).
  if (payload.agentSpanId) {
    input.phoenixSpanId = payload.agentSpanId
  } else if (ctx.span) {
    const spanId = ctx.span.spanContext().spanId
    if (spanId) input.phoenixSpanId = spanId
  }
  // Reasoning-first capture — pass through verbatim when
  // present. The repo's $set/$unset pattern clears the field on
  // re-writes that omit it.
  if (payload.reasoning !== undefined) input.reasoning = payload.reasoning
  try {
    return await getMetricsRepository().writeAgentExecution(input)
  } catch (err) {
    // The tester reads a fixed line; the database's own words go to the
    // run's server-only debug file, as a debug row's details always do.
    if (log) {
      log('debug', `[agentExecution] write failed for ${agent}${stage ? `:${stage}` : ''}`, err instanceof Error ? err.message : String(err))
      logRunLine(log, 'warn', executionNotSavedParts(agent))
    }
    return null
  }
}

/** The stage an agent's work is in, for the line saying its record
 * wasn't saved. */
const STAGE_OF_AGENT: Partial<Record<AgentName, RunLogStage>> = { planner: 'plan', generator: 'write', healer: 'repair', auditor: 'review' }

/** The line for an agent's record that couldn't be saved: the run's
 * results are unchanged, but Reports won't count this work. */
export function executionNotSavedParts(agent: AgentName): RunLogParts {
  return {
    stage: STAGE_OF_AGENT[agent] ?? 'finish', result: 'error',
    said: [`the record of this run's ${agent} work couldn't be saved, so Reports won't count its cost or steps`, "the run's results are unchanged"],
  }
}
