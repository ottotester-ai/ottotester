/**
 * LLM wrapper — single seam between agent code and the underlying SDK.
 * It locks the one call contract every agent path conforms to.
 *
 * Today this wraps Vercel AI SDK v5 (`ai` package) targeting three
 * providers — OpenAI, Anthropic, and Google — selected at call time via
 * a `provider:model` spec (e.g. `'openai:gpt-4o-mini'`,
 * `'anthropic:claude-3-5-haiku-20241022'`, `'google:gemini-2.0-flash'`).
 * A bare model id (no `provider:` prefix) is treated as OpenAI for
 * backwards compatibility, so existing call sites keep working
 * unchanged. The wrapper is the choke point that lets us add more
 * providers later without touching call sites.
 *
 * Why a wrapper at all instead of calling `generateText` directly:
 *
 *   1. **Uniform call shape.** Every agent path today builds a system
 *      prompt + user prompt + tool list + maybe a forced tool, then
 *      reads the first tool call's args. The wrapper hides AI SDK's
 *      richer (and shifting) surface and exposes only what the agents
 *      actually use — fewer experimental-flag knobs leaking into call
 *      sites.
 *
 *   2. **Single point for model resolution.** `DEFAULT_MODEL` env-var
 *      logic (with legacy `OPENAI_MODEL` fallback), `provider:model`
 *      parsing, per-stage model overrides — all live here, not
 *      duplicated across analyzers.
 *
 *   3. **Single point for observability.** OTel telemetry goes out
 *      through the SDK's `telemetry` and `runtimeContext` options, which
 *      are wired up here. Call sites stay ignorant of the trace shape.
 *
 *   4. **Stable seam for tests.** Agent tests can mock at this layer
 *      (one wrapper) instead of at AI SDK's surface (many functions).
 */
import { truncateString } from '@server/infrastructure/cutText.js'
import { maskActiveSecrets } from '@server/infrastructure/observability/redaction.js'
import { buildThinkingOptions, type ProviderOptions, type ThinkingLevel } from './thinkingBudget.js'
import { generateText, Output, APICallError, NoObjectGeneratedError, RetryError, type ToolSet, type LanguageModel, type ModelMessage, type FilePart, type SystemModelMessage } from 'ai'
import { toStrictOutputSchema } from './strictOutputSchema.js'
import { normalizeUsage, type NormalizedUsage } from './usage.js'
import type { LlmUsageSink } from './usageSink.js'
import { promptCacheBreakpointFor, isPromptCacheEnabled } from './promptCache.js'
import { parseModelSpec } from './modelSpec.js'
import {
  billsOurAccount,
  chatModel,
  lookUpSupplierCallCharge,
  lookUpSupplierCallCounts,
  type CallChargeAnswer,
  type CallCountsAnswer,
  type SupplierConfig,
  type SupplierId,
} from './modelClients.js'
import { CallIdScope, inCallIdScope } from './callIds.js'
import { errorCodeOf, inSupplierFixScope } from './supplierFixes.js'
import { apiKeyFor, baseUrlFor, readSetting, DEFAULT_MODEL_NAMES } from './supplierSettings.js'
import { getProvider } from '@server/infrastructure/observability/index.js'

/**
 * Where a supplier's key and address come from.
 *
 * Both answers live in `./supplierSettings.ts`, which derives the setting
 * names from the supplier's id and keeps the old names working. The
 * trimming, the empty-string trap and the one-supplier-gets-a-default rule
 * live there with their reasons; this is now a two-line adapter between
 * that and the client factory.
 *
 * **Read at call time, not at import.** The four provider singletons this
 * replaced read `process.env` when the module loaded, which is why every
 * test touching a model had to set its environment above the import line.
 * The factory keeps the built client, so reading per call costs an object
 * comparison, not a construction.
 */
function configFor(supplier: SupplierId, billing: CallBilling): SupplierConfig {
  // The organization is only carried when this install can actually sign for
  // it. Setting it otherwise would key the client cache per organization on
  // every install, including the many that will never sign anything, for no
  // behavior difference at all.
  //
  // Read with `?.` although the type says `billing` is always there. The type
  // is the first layer; a value that slips past it (a cast, a JavaScript
  // caller) must still reach the refusal behind it rather than crash here
  // with a message about `undefined` that says nothing about who pays.
  return {
    apiKey: apiKeyFor(supplier),
    baseURL: baseUrlFor(supplier),
    ...(billing?.orgId && signingIsConfigured() ? { orgId: billing.orgId } : {}),
    ...(billing?.billsInstall ? { billsInstall: true } : {}),
  }
}

/**
 * Who pays for one model call.
 *
 * Two shapes, and every caller must pick one: the type has no third. An
 * organization means a customer's work, billed to their account.
 * `billsInstall` means our own work, billed to us. Required on every entry
 * into the model layer (`callLlm`, `resolveModel`, `runJudge`), so a call
 * site that forgets who pays does not compile.
 *
 * It used to be two optional fields, and a call that set neither type-checked
 * fine. Several did, the auditor's grading and the hint extractor among them,
 * and on a hosted server those calls were charged to the server's own account.
 * The runtime refusal of a call that names neither still stands behind this
 * as the last layer.
 */
export type CallBilling =
  | { orgId: string; billsInstall?: never }
  | { billsInstall: true; orgId?: never }

/**
 * Who pays for work done for an organization that may not be known, as one
 * rule every such path shares.
 *
 * Out-of-run work (proposals, grading, a scan) looks the organization up from
 * the workspace, and the lookup can fail or find none. Then:
 *
 * - **On a server that signs notes, it throws.** Install billing here would
 *   charge us for a customer's work, which is the leak this type exists to
 *   stop. Callers that can retry check first and return a retryable failure.
 * - **On a server that signs no notes, it bills the install.** That server
 *   sends no organization anyway and pays every call with its own key, so
 *   this changes nothing about who pays. It is the one place install billing
 *   covers customer work, and it is harmless here for that reason.
 */
export function billingFor(orgId: string | null | undefined): CallBilling {
  if (orgId) return { orgId }
  if (signingIsConfigured()) {
    throw new Error(
      'Could not work out which organization this work belongs to, so its AI usage '
        + 'could not be charged to anyone. This will be retried.',
    )
  }
  return { billsInstall: true }
}

/**
 * Whether a call note could be signed at all, answered without doing any
 * work per call.
 *
 * `signNote` is async and reads a key, so asking it here would make the
 * synchronous model-resolution path async for a question whose answer only
 * changes when a setting changes. The setting's presence is the same switch
 * the signer uses, and the signer is still the thing that validates it.
 */
function signingIsConfigured(): boolean {
  return (process.env['CALL_NOTE_SIGNING_KEY'] ?? '').trim() !== ''
}

/** Fallback model id when nothing is configured. The canonical name, then
 * the legacy one with a warn-once, then a hardcoded floor. The name pair
 * and its warning belong to `./supplierSettings.js`. Before that, three
 * modules had each grown their own latch for this one variable.
 * Read at call time so tests can override per-suite via `process.env`. */
function defaultModelId(): string {
  return readSetting(DEFAULT_MODEL_NAMES) ?? 'gpt-5.4-mini'
}

/** Test-only reset, re-exported so the suites that call it keep their
 * import path. The latch itself lives in `./supplierSettings.js`. */
export { __resetSettingWarnings } from './supplierSettings.js'

// `parseModelSpec` + its types moved to `./modelSpec.js` to break
// an `index ↔ promptCache` import cycle (promptCache needs the parser; the
// gate now imports promptCache for the cache accessor). Re-exported here so
// existing importers (`tokenTracker`, `pricing`, `pricingCoverage`, model
// verification) keep importing it from the gate unchanged.
export { parseModelSpec } from './modelSpec.js'
export type { ParsedModelSpec, SupportedProvider } from './modelSpec.js'

/** Resolve a model spec into an AI SDK `LanguageModel`. Accepts either
 * a pre-resolved `LanguageModel` (test mocks pass these directly), a
 * bare model id (defaults to OpenAI), or a fully qualified
 * `provider:model` spec.
 *
 * Supported provider prefixes:
 *   - `openai:<model>` — e.g. `openai:gpt-4o-mini`.
 *   - `anthropic:<model>` — e.g. `anthropic:claude-3-5-haiku-20241022`.
 *   - `google:<model>` — e.g. `google:gemini-2.0-flash`.
 *   - `openrouter:<provider>/<model>` — e.g.
 *     `openrouter:anthropic/claude-3.5-sonnet`. The slash inside the
 *     model portion is preserved by `parseModelSpec` (first-colon-only
 *     split).
 *   - bare model id (no prefix) — backwards-compat alias for OpenAI.
 *
 * How each prefix's client is built, and which of them need
 * `.chat(...)` rather than a bare call, lives in the adapter table in
 * `./modelClients.ts`.
 *
 * **External callers should prefer `callLlm` for single-shot calls.**
 * `resolveModel` is exposed specifically for multi-turn agents that
 * build their own `generateText` invocation and need the
 * `LanguageModel` directly — `AgentRunner.runIteration` (the
 * per-iteration call inside `application/agents/agentRunner.ts`) is
 * the only intended external caller today. Single-shot consumers
 * should go through `callLlm`, which already routes through this
 * function and adds telemetry + token-shape normalization on top. */
export function resolveModel(
  modelOrSpec: string | LanguageModel | undefined,
  billing: CallBilling,
): LanguageModel {
  if (modelOrSpec && typeof modelOrSpec !== 'string') return modelOrSpec
  const spec = modelOrSpec ?? defaultModelId()
  const parsed = parseModelSpec(spec)
  // The four-case switch that used to be here picked a singleton AND knew
  // that two suppliers need `.chat(...)` while two are plain callables.
  // The first is a lookup; the second is supplier behavior and now lives
  // with the supplier, in the adapter table.
  return chatModel(parsed.provider, parsed.model, configFor(parsed.provider, billing))
}

/**
 * Ask the supplier behind `modelSpec` what one past call cost, with
 * the settings and credential a call to that supplier would use.
 *
 * `undefined` when that supplier cannot be asked. Throws on a failure the
 * caller should retry. See `lookUpSupplierCallCharge` in `./modelClients.ts`.
 */
export function lookUpCallCharge(
  modelSpec: string,
  callId: string,
  billing: CallBilling,
): Promise<CallChargeAnswer | undefined> {
  const { provider } = parseModelSpec(modelSpec)
  return lookUpSupplierCallCharge(provider, configFor(provider, billing), callId)
}
export type { CallChargeAnswer } from './modelClients.js'

/**
 * Ask the supplier behind `modelSpec` what it counted for one past call,
 * by whichever of the call's ids it keys its records on, with the settings
 * and credential a call to that supplier would use. For the token count
 * check.
 *
 * `undefined` when that supplier keeps no per-call record we can read back.
 * Throws on a failure the caller should retry, naming the supplier and the
 * status only. See `lookUpSupplierCallCounts` in `./modelClients.ts`.
 */
export function lookUpCallCounts(
  modelSpec: string,
  ids: { callId?: string; supplierCallId?: string },
  billing: CallBilling,
): Promise<CallCountsAnswer | undefined> {
  const { provider } = parseModelSpec(modelSpec)
  return lookUpSupplierCallCounts(provider, configFor(provider, billing), ids)
}
export type { CallCountsAnswer, SupplierCallCounts } from './modelClients.js'
/** A supplier's name as people know it, for messages. */
export { supplierDisplayName } from './modelClients.js'

export interface LlmCallOptions<TTools extends ToolSet> {
  /** Model spec — either a bare model id (e.g., `'gpt-4o'`, defaults
   * to OpenAI), a `provider:model` spec (e.g.,
   * `'anthropic:claude-3-5-haiku-20241022'`,
   * `'google:gemini-2.0-flash'`,
   * `'openrouter:anthropic/claude-3.5-sonnet'`), or a pre-resolved AI
   * SDK `LanguageModel` (test mocks pass these). When undefined, the
   * `DEFAULT_MODEL` env var (or legacy `OPENAI_MODEL` fallback) or
   * `'gpt-5.4-mini'` is used. */
  model?: string | LanguageModel
  /** System prompt — agent role + rubric + any threaded user-intent
   * blocks the caller has assembled. Optional: the multi-turn `messages`
   * mode (the agent loop) carries the system prompt as the first
   * message instead. Required in the single-shot prompt mode. */
  systemPrompt?: string
  /** User prompt — payload for this call (failures to analyze, heals
   * to summarize, etc.). Required in the single-shot prompt mode; omit
   * in `messages` mode. */
  userPrompt?: string
  /** Multi-turn conversation. When set, the gate
   * passes `messages` to the SDK instead of `instructions`+`prompt` —
   * this is how the `AgentRunner` loop delegates its per-iteration call to
   * the gate. Mutually exclusive with `systemPrompt`/`userPrompt` (carry
   * the system prompt as the first message; the gate sends leading system
   * messages as `instructions`, since AI SDK 7 refuses them in
   * `messages`). */
  messages?: ModelMessage[]
  /** Cancellation / timeout signal threaded into the SDK call.
   * The agent loop's `runLlmCallWithGuards` supplies this so a cancel or
   * wall-clock timeout interrupts the in-flight call. */
  abortSignal?: AbortSignal
  /** Per-call completion-token cap. The agent loop reads
   * `MAX_COMPLETION_TOKENS` and threads it here. */
  maxOutputTokens?: number
  /** Single-step / multi-step stop condition. The agent loop
   * passes `isStepCount(1)` to keep the SDK from running its own tool
   * loop. Forwarded verbatim to `generateText`. Ignored in structured
   * mode. */
  stopWhen?: Parameters<typeof generateText<TTools>>[0]['stopWhen']
  /** Structured-output schema (Zod or AI-SDK `Schema`). When
   * set, the gate asks `generateText` for `Output.object` and returns the parsed
   * `object` instead of tool calls. Typed loosely on purpose — the gate
   * forwards it to the SDK, which validates; callers narrow the returned
   * `object` against their own schema (same posture as
   * `toolCalls[].args: unknown`). */
  schema?: unknown
  /** Optional persistence sink. When present, the gate records
   * this call's normalized usage through it exactly once. In-run callers
   * inject the run's `TokenTracker`; out-of-run callers omit it (the
   * call is still normalized, just not persisted). See `usageSink.ts`. */
  usageSink?: LlmUsageSink
  /** Optional image attachments threaded into the user message as
   * additional file-part content. When non-empty the wrapper
   * sends the user prompt as a `ModelMessage[]` with a `TextPart`
   * (the `userPrompt` string) followed by one image file part per
   * attachment. When absent or empty the wrapper sends the bare
   * `userPrompt` string — preserves the call shape from before image
   * support for every existing caller.
   *
   * Multi-modal routing is the caller's responsibility. Today the
   * single multimodal caller is the analyzer's failure-extraction
   * path with a `FailureScreenshot` per failure. The wrapper
   * does NOT detect whether the resolved model is multimodal — it
   * passes the parts through and lets the provider accept or reject.
   * Models that don't accept images either silently drop them
   * (Google's text-only flash variants) or throw at provider
   * boundary (OpenAI's reasoning-only models); operators who want
   * to suppress the attempt entirely flip
   * `ANALYZER_SCREENSHOT_ENABLED=false` at the call site rather than
   * gating here.
   *
   * `mediaType` defaults to `image/png` when the part doesn't carry
   * one. `image` is the raw bytes (`Buffer`/`Uint8Array`) — base64
   * encoding happens inside the AI SDK at provider boundary, so
   * callers don't need to pre-encode. */
  userImageAttachments?: Array<{
    image: Buffer | Uint8Array
    mediaType?: string
  }>
  /** Tools the model may call. Caller supplies AI-SDK-shaped tools
   * via the `tool({ description, inputSchema, ... })` factory. Optional:
   * structured (`schema`) mode uses no tools, and a plain text call may
   * omit them. */
  tools?: TTools
  /** Force a specific tool call. Used for "extract structured output"
   * call shapes (analyzer's `done`, etc.). When omitted, the model
   * decides which tool (if any) to call. Sent as that tool alone with
   * the choice `required`, never as a named choice: see `forcedToolCall`. */
  toolChoice?: { toolName: keyof TTools & string }
  /** Optional temperature override. Falls back to `LLM_TEMPERATURE`
   * env var or AI SDK's default (the provider's default). */
  temperature?: number
  /** Call-site identifier used to tag the OTel span emitted by AI
   * SDK's `telemetry`. Becomes AI SDK's `functionId` and
   * surfaces in Langfuse as the span title for the underlying
   * generation, letting dashboard widgets group cost / latency / token
   * spend by call site.
   *
   * Convention is `agent[:kind]`:
   *   - `agent:planner` / `agent:generator` / `agent:healer` — top-level
   *     agent runners.
   *   - `agent:extractor:gen-hints` / `agent:extractor:residual-hints` —
   *     hint extractor, kind distinguishes mid-run vs end-of-pipeline.
   *   - `agent:auditor:gen-quality` — auditor stages, kind names the
   *     audited stage.
   *
   * Optional — when omitted, AI SDK falls back to its own default
   * label and the span just won't be group-able by call site.
   * Renamed from `phase`. */
  agent?: string
  /** Provider-specific options, merged into whatever the gate derives.
   * A caller's value wins on a key collision, because a caller
   * that named a key meant it. */
  providerOptions?: ProviderOptions
  /** How hard to think, for a caller that wants less than the default.
   * Opt-in: only the agents that loop pass it, because a judge
   * grades once with no loop to recover from a worse call. */
  thinkingLevel?: ThinkingLevel
  /** Somewhere to say what the gate did. The agent loop passes its run
   * log so the thinking line reaches the operator rather than only
   * telemetry; direct callers may pass their own or omit it. */
  log?: (message: string) => void
  /** The run this call belongs to (the run id). The gate records it on
   * the call's spans as the runtime-context key `ottotester.run.id`, which
   * the tracing tool shows as the span's metadata, so a run's calls can be
   * found by it. Callers omit it when the call is outside a pipeline run
   * (e.g., one-off scanner calls); the call is still traced, without the
   * run id.
   *
   * It does not set the parent: parentage within a trace comes from the
   * OTel `parentSpanId`, which the AI SDK reads off the active OTel
   * context when the call starts. Callers control nesting by opening the
   * appropriate `agent:*` or `phase:*` OTel span and running the call
   * inside its context — see `application/agents/generator.ts` for the
   * canonical shape. */
  traceId?: string
  /**
   * Who pays: the organization this call is for, or `billsInstall: true` for
   * the install's own work. Required, so a call site that forgets does not
   * compile (see {@link CallBilling}).
   *
   * Only a deployment that hosts customers and holds a signing key does
   * anything with the organization: the note on each gateway request names
   * it, and the account service resolves it to the account that gets
   * charged. Everywhere else it is ignored.
   *
   * Explicit rather than ambient, so who pays is visible at the call site.
   * For something that decides who pays, a value that quietly was not set is
   * the worst available failure.
   */
  billing: CallBilling
}

export interface LlmToolCall<TTools extends ToolSet> {
  toolName: keyof TTools & string
  /** SDK-assigned id for this tool call. The agent loop correlates its
   * tool-result message back to the assistant message by this id, so the
   * gate must surface it (the highest-risk parity field). */
  toolCallId: string
  /** Already JSON-parsed by AI SDK against the tool's `inputSchema`.
   * Type at this layer is `unknown` so call sites can narrow against
   * their own tool-shape types — preserves the option to migrate
   * tools one at a time. */
  args: unknown
}

export interface LlmCallResult<TTools extends ToolSet> {
  toolCalls: LlmToolCall<TTools>[]
  /** Free-text response. Empty string when the model only emitted
   * tool calls (or in structured mode). */
  text: string
  /** Why the model stopped (`'stop'` / `'tool-calls'` / `'length'` / …).
   * Surfaced so the agent loop can map it to a stop reason. */
  finishReason?: string
  /** The assistant message(s) the SDK produced, in `ModelMessage` shape,
   * each tool call carrying the `toolCallId` above. The agent loop
   * appends these to its running history for the next turn. */
  responseMessages: ModelMessage[]
  /** Parsed structured output — present only when the call was made with
   * `schema` (structured mode). Typed `unknown`; the caller narrows
   * against its own schema. */
  object?: unknown
  /** Normalized cross-provider usage. Carries the back-compat
   * `promptTokens`/`completionTokens`/`totalTokens` trio plus the
   * cache/input/output/reasoning breakdown. */
  usage: NormalizedUsage
  /** Our own id for the request that answered, for a supplier that takes
   * one (our gateway). What the token count check asks it by. */
  callId?: string
  /** The supplier's own id for the call, from its answer. What the token
   * count check asks a supplier by that keys its records that way
   * (OpenRouter's generation id). */
  supplierCallId?: string
}

/** The ids a later check of the call can be asked by: ours for the
 * request that answered, and the supplier's own from its answer. Absent
 * when there is none. */
function callIdsOf(
  finalStep: { response: { id?: string } },
  scope: CallIdScope,
): Pick<LlmCallResult<ToolSet>, 'callId' | 'supplierCallId'> {
  const callId = scope.answeredId()
  const supplierCallId = finalStep.response.id
  return {
    ...(callId ? { callId } : {}),
    ...(typeof supplierCallId === 'string' && supplierCallId ? { supplierCallId } : {}),
  }
}

/**
 * The tools and tool choice a call sends. A forced call goes out as the
 * named tool alone with the choice `required`, never as a named choice
 * (`{ type: 'tool', toolName }`). Some local model servers, LM Studio
 * among them, refuse a named choice with a 400 and accept only `none`,
 * `auto` or `required`. With one tool in the list, "must call a tool"
 * means "must call that one", so the model makes the same call it would
 * have under a named choice. `required` is the one form OpenAI,
 * Anthropic, Google, OpenRouter and those servers all accept.
 *
 * Callers keep naming the tool they force; only this turns it into the
 * SDK's options. An unforced call is sent exactly as given.
 */
function forcedToolCall<TTools extends ToolSet>(
  tools: TTools | undefined,
  toolChoice: { toolName: keyof TTools & string } | undefined,
): { tools: TTools | undefined; toolChoice: 'required' | undefined } {
  if (!toolChoice) return { tools, toolChoice: undefined }
  const only = tools ? ({ [toolChoice.toolName]: tools[toolChoice.toolName] } as TTools) : tools
  return { tools: only, toolChoice: 'required' }
}

/**
 * Make a single LLM call with the given system + user prompts and an
 * optional set of tools. When `toolChoice` is set, the model is
 * forced to call that tool (used for structured-output agents like
 * `analyzer`'s `done`). For multi-turn agents that may invoke tools
 * across multiple steps (planner, healer), use the higher-level
 * runner — this wrapper is intentionally single-shot.
 *
 * Returns parsed tool calls (args already JSON-decoded by AI SDK
 * against each tool's `inputSchema`) plus token usage and any
 * residual text response.
 */
/**
 * Thrown when the gate's own wall-clock budget elapses.
 *
 * Deliberately NOT `LlmCallTimeoutError`: that one lives in the agent
 * runner and its message names the agent and the iteration, neither of
 * which exists here — and `infrastructure/` cannot import `application/`
 * anyway. Two timeout errors for two layers, each saying what its layer
 * knows.
 *
 * The message names the limit and the knob and nothing else. It is read
 * off a stuck queue and out of logs, so it must never carry prompt text,
 * provider payloads, document contents, or URLs.
 */
export class LlmGateTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(
      `The LLM call exceeded the gate's ${Math.round(timeoutMs / 1000)}s wall-clock budget. ` +
        `The provider accepted the request but never finished responding. ` +
        `Raise MAX_LLM_CALL_SECONDS if this is a legitimately slow call.`,
    )
    this.name = 'LlmGateTimeoutError'
  }
}

/**
 * Thrown when the supplier that bills our own account refuses a call
 * because that account may not spend: no credit, a spending limit reached,
 * payment not set up, or an email not confirmed.
 *
 * Told apart from every other failed call because it is the one failure
 * that will repeat for every call after it, in this run and in any other,
 * until a person does something about the account. A caller running a loop
 * of calls should stop rather than keep asking.
 *
 * `reason` is the supplier's own code for why, passed through uninterpreted
 * so the application layer can pick the words. Undefined when the supplier
 * gave none. The message is the supplier's own sentence, which is what a
 * caller that does not care about the difference logged before.
 */
export class ModelSpendingRefusedError extends Error {
  /** Kept so a reader that only looks at the HTTP status still sees one. */
  readonly statusCode = 402
  readonly reason?: string
  constructor(message: string, reason?: string) {
    super(message)
    this.name = 'ModelSpendingRefusedError'
    this.reason = reason
  }
}

/**
 * The refusal, when this failed call is our own account refusing to spend.
 *
 * Only a 402 from a supplier that bills an account we hold counts. Another
 * supplier's 402 is about the install's own account with them, and calling
 * it ours would send the person to the wrong place to fix it.
 *
 * The reason code is read from the OpenAI-shaped error body,
 * `{ error: { code } }`. The SDK usually parses it into `data`; the raw body
 * is the fallback for when it did not.
 *
 * Exported for unit testing.
 */
export function spendingRefusalOf(err: unknown, modelSpec: unknown): ModelSpendingRefusedError | undefined {
  if (typeof modelSpec !== 'string') return undefined
  // The SDK retries a retryable error itself and, when a later attempt is
  // refused, throws a wrapper holding that last one. Judge the refusal.
  if (RetryError.isInstance(err)) return spendingRefusalOf(err.lastError, modelSpec)
  if (!APICallError.isInstance(err) || err.statusCode !== 402) return undefined
  let supplier: SupplierId
  try {
    supplier = parseModelSpec(modelSpec).provider
  } catch {
    return undefined
  }
  if (!billsOurAccount(supplier)) return undefined
  return new ModelSpendingRefusedError(err.message, errorCodeOf(err))
}

/**
 * Runs whose account has refused to spend, by trace id (the run id for an
 * in-run call), holding the refusal that was seen.
 *
 * Several in-run callers are best-effort and swallow their own errors: the
 * auditor's judge, the hint extractor. If the first refusal lands in one of
 * them, the run would carry on and keep asking. So the gate remembers it, and
 * every later call in the same run gets the same refusal without being sent.
 * The next agent call then stops the run, whoever saw the refusal first.
 *
 * Held here rather than threaded through each swallowing catch because those
 * catches are many and nested, and the next one added would forget.
 *
 * Bounded, oldest first. Run ids are never reused, so a held refusal never
 * stops a later run; the bound only keeps a long-lived process from growing.
 */
const refusedRuns = new Map<string, ModelSpendingRefusedError>()
const REFUSED_RUNS_HELD = 500

function rememberRefusal(traceId: string | undefined, refusal: ModelSpendingRefusedError): void {
  if (!traceId) return
  refusedRuns.set(traceId, refusal)
  if (refusedRuns.size > REFUSED_RUNS_HELD) {
    const oldest = refusedRuns.keys().next().value
    if (oldest !== undefined) refusedRuns.delete(oldest)
  }
}

/** Test seam: forget every held refusal. */
export function __resetRefusedRuns(): void {
  refusedRuns.clear()
}

/**
 * Whether a failed model call will fail the same way every time.
 *
 * True when the provider answered and the SDK marks the error not
 * retryable: a 400 for a request it refuses, a 401 or 403 for a key, a 404
 * for a model. Those come back identical on every retry, so a queue that
 * retries them only spends its attempts. Rate limits (429), server errors
 * (5xx), timeouts and anything that never reached the provider stay
 * retryable. The gate rethrows provider errors unchanged, so a caller can
 * ask this of whatever `callLlm` threw.
 */
export function isPermanentModelError(err: unknown): boolean {
  // A spending refusal was a non-retryable 402 before the gate named it, and
  // stays permanent: retrying spends the queue's attempts on the same answer.
  if (err instanceof ModelSpendingRefusedError) return true
  return APICallError.isInstance(err) && err.isRetryable === false
}

/** Why a model call failed, in the few kinds a person can act on.
 *
 *   - `no-response`: the model sent nothing usable back, or the gate's
 *     own time budget ran out waiting for it
 *   - `busy`: the provider is rate limiting or overloaded (429, 502, 503,
 *     504, 529)
 *   - `connection`: the request never completed (a dropped or timed-out
 *     connection)
 *   - `other`: anything else
 *
 * Lives here, at the SDK boundary, because telling these apart means
 * reading the SDK's own error classes, which nothing outside this module
 * imports. Callers word the kind for their own screen. */
export type ModelFailureKind = 'no-response' | 'busy' | 'connection' | 'other'

const BUSY_STATUS_CODES = new Set([429, 502, 503, 504, 529])

export function classifyModelFailure(err: unknown): ModelFailureKind {
  // The SDK retries a retryable provider error itself and, when those
  // retries run out, throws a wrapper holding the last one. Judge that
  // one: an exhausted rate limit is still a busy provider.
  if (RetryError.isInstance(err)) return classifyModelFailure(err.lastError)
  if (NoObjectGeneratedError.isInstance(err) || err instanceof LlmGateTimeoutError) return 'no-response'
  if (APICallError.isInstance(err)) {
    if (err.statusCode !== undefined && BUSY_STATUS_CODES.has(err.statusCode)) return 'busy'
    if (err.statusCode === undefined) return 'connection'
    return 'other'
  }
  if (err instanceof Error) {
    if (err.name === 'AbortError' || err.name === 'TimeoutError') return 'connection'
    if (/fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up|network/i.test(err.message)) return 'connection'
  }
  return 'other'
}

/** The longest supplier message kept. Far above any real one; it only
 * stops a reply that is a whole HTML page from flooding the log. */
const SUPPLIER_MESSAGE_MAX = 2_000

/**
 * What the supplier said when it refused a call, in its own words.
 *
 * The run log shows it as the supplier wrote it, since someone fixing a
 * refusal needs the supplier's actual wording, not ours. Two things are
 * done to it: the secrets of running runs are masked (`maskActiveSecrets`)
 * and then it is cut to `SUPPLIER_MESSAGE_MAX`, in that order, so a cut
 * never leaves part of a secret. The run log masks key shapes on top.
 *
 * The SDK copies the supplier's message into `err.message` for some replies
 * and leaves a bare status line for others, with the message in the
 * response body. So the body is read first, in the shapes suppliers use
 * (`{ error: { message } }`, `{ message }`). An aggregator that forwards a
 * maker's refusal says only "Provider returned error" and puts the maker's
 * own reply in `error.metadata.raw`; that reply's message is added, since
 * it is the part that says what went wrong. Nothing readable in the body
 * means `err.message`.
 */
export function supplierErrorText(err: unknown): string {
  if (RetryError.isInstance(err)) return supplierErrorText(err.lastError)
  const fromBody = APICallError.isInstance(err) ? messageFromBody(err.responseBody) : undefined
  const text = fromBody ?? (err instanceof Error ? err.message : String(err))
  // Masked before it is cut, so a cut never leaves part of a secret; cut
  // with the shared marker, so the run log can say it was cut.
  return truncateString(maskActiveSecrets(text), SUPPLIER_MESSAGE_MAX)
}

function messageFromBody(body: string | undefined): string | undefined {
  if (!body) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return undefined
  }
  const obj = parsed as { error?: { message?: unknown; metadata?: { raw?: unknown } } | string; message?: unknown } | null
  const error = obj?.error
  const outer =
    typeof error === 'object' && error && typeof error.message === 'string' ? error.message
    : typeof error === 'string' ? error
    : typeof obj?.message === 'string' ? obj.message
    : undefined
  const raw = typeof error === 'object' && error ? error.metadata?.raw : undefined
  const inner = typeof raw === 'string' ? (messageFromBody(raw) ?? raw) : undefined
  if (outer && inner && !outer.includes(inner)) return `${outer}: ${inner}`
  return outer ?? inner
}

/** Default gate budget in ms, for callers that pass no abort signal of
 * their own. The agent loop always passes one and enforces its own limit
 * (`MAX_AGENT_LLM_CALL_SECONDS`, or the Global Admin value; default 180s),
 * so the two defaults need not match: they bound separate callers (see
 * `.env.example`). */
const DEFAULT_GATE_TIMEOUT_MS = 300_000

/** The longest one model call may take, in ms (`MAX_LLM_CALL_SECONDS`,
 * default 300s), for a caller that passes no limit of its own. Exported so
 * a caller that bounds a sequence of calls, such as the scanner's worst
 * case, reads it rather than copying it. */
export function resolveGateTimeoutMs(): number {
  const raw = process.env.MAX_LLM_CALL_SECONDS
  if (!raw) return DEFAULT_GATE_TIMEOUT_MS
  const seconds = parseInt(raw, 10)
  // A non-numeric or non-positive value falls back rather than disabling
  // the budget — "0 means off" would make a typo silently reinstate the
  // unbounded hang this exists to prevent.
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : DEFAULT_GATE_TIMEOUT_MS
}

/** Default per-call output ceiling, in TOKENS.
 *
 * 32768 because the largest single completion observed across 18,097
 * recorded calls was 13,938 — and two models were billed ABOVE their
 * nominal cap (kimi-k2.5 produced 13,938 against a 4,096 request), so the
 * ceiling is not reliably enforced upstream and headroom has to absorb it.
 *
 * Generous on purpose. You are billed for what is generated, not for the
 * ceiling, and 88% of calls finish under 1,000 tokens. A ceiling set too
 * low is the expensive failure: reasoning is emitted BEFORE the tool call,
 * so a truncated call bills a full ceiling and returns no work at all,
 * then the retry pays again. */
const DEFAULT_MAX_OUTPUT_TOKENS = 32_768

/** The output ceiling for a call the caller did not cap itself.
 *
 * Mirrors `resolveGateTimeoutMs`: unset, empty, non-numeric, zero, negative
 * or fractional all fall back to the built-in default. Failing fast on a bad
 * value would turn an operator typo into an outage on every LLM call, which
 * is a worse failure than quietly using the default. */
/** Tokens held back for the answer, so thinking can never consume the
 * whole ceiling.
 *
 * A floor, not a fraction. Answer size is set by how long a tool call or
 * a generated spec is, and does not scale with the ceiling: across 897
 * generated spec files the median was ~330 tokens, the 99th percentile
 * ~910, and the largest ever written ~3,500. A percentage would hold
 * back progressively more for an answer whose size never changes.
 *
 * 8192 clears the largest observed script by more than double. It is a
 * cap on thinking rather than an allocation, so a healthy call — the
 * generator's median iteration is under 400 completion tokens — never
 * comes near it and behaves exactly as it does today.
 *
 * `off` disables the reserve entirely and restores the behavior without it.
 * Anything unparseable falls back to the default rather than throwing: a
 * bad value here should not stop a run, and the default is the safe
 * direction. */
const DEFAULT_ANSWER_RESERVE_TOKENS = 8192

export function resolveAnswerReserveTokens(): number {
  const raw = process.env.THINKING_ANSWER_RESERVE?.trim().toLowerCase()
  if (!raw) return DEFAULT_ANSWER_RESERVE_TOKENS
  if (raw === 'off') return 0
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 0) return DEFAULT_ANSWER_RESERVE_TOKENS
  return parsed
}

/**
 * Does this model reason?
 *
 * Answered by the model catalog, which lives in `application/`. This
 * layer must not import upward, so the resolver is injected at boot and
 * the gate holds only the port. Same shape `ssoEntitlementGate` uses for
 * its plan check.
 *
 * `undefined` means the catalog did not say, and the gate treats that as
 * a reason to reserve. The catalog is silent far more often than it is
 * wrong: 490 of 736 rows say yes on neither reasoning flag while
 * OpenRouter alone advertises reasoning for 285 of its 417 models, so a
 * design that only protects models the catalog vouches for leaves real
 * reasoning models exposed to the failure this exists to stop.
 */
export type ModelReasoningResolver = (modelSpec: string) => Promise<boolean | undefined>

/** Default: nothing is known, so the reserve applies. Deliberately safe
 * rather than absent — `callLlm` is imported directly by tests and by
 * callers like the scanner, not only after `index.ts` has run, and an
 * unset port must not silently disable the guard. */
let reasoningResolver: ModelReasoningResolver = async () => undefined

export function setModelReasoningResolver(resolver: ModelReasoningResolver): void {
  reasoningResolver = resolver
}

/** Restore the default. For tests, so one suite's stub cannot leak. */
export function resetModelReasoningResolver(): void {
  reasoningResolver = async () => undefined
}

export function resolveMaxOutputTokens(): number {
  const raw = process.env.MAX_COMPLETION_TOKENS
  if (!raw) return DEFAULT_MAX_OUTPUT_TOKENS
  const tokens = Number(raw)
  return Number.isInteger(tokens) && tokens > 0 ? tokens : DEFAULT_MAX_OUTPUT_TOKENS
}

/**
 * What to tell this call's provider about thinking.
 *
 * Skipped only when the catalog POSITIVELY says the model does not
 * reason. Silence is not a no: the catalog is silent far more often than
 * it is wrong, so a design that protects only models it vouches for
 * leaves real reasoning models exposed to the failure this exists to
 * stop. A thinking budget on a model that does not think never binds.
 *
 * Never throws. A capability lookup that fails must not fail the call —
 * the worst outcome is the call proceeding exactly as it does today.
 */
async function resolveThinkingOptions<TTools extends ToolSet>(
  opts: LlmCallOptions<TTools>,
  maxOutputTokens: number,
): Promise<ProviderOptions | undefined> {
  const reserve = resolveAnswerReserveTokens()
  // `off` is a true kill switch: it disables BOTH mechanisms, for every
  // provider, restoring the unreserved request byte for byte. Leaving the
  // effort dial alive would make "off" mean different things on
  // different providers, and the switch exists so an operator can take
  // the whole feature out of the path in one move.
  if (reserve <= 0) return undefined

  const spec = typeof opts.model === 'string' ? opts.model : undefined
  if (!spec) return undefined

  let provider: string
  try {
    ;({ provider } = parseModelSpec(spec))
  } catch {
    return undefined
  }

  try {
    const reasons = await reasoningResolver(spec)
    if (reasons === false) return undefined
  } catch {
    // Unknown, which means the reserve applies. Falling through is the
    // safe direction.
  }

  const options = buildThinkingOptions({
    provider,
    maxOutputTokens,
    answerReserveTokens: reserve,
    level: opts.thinkingLevel,
    // Tools ride only the text path (generateText); the schema path does not
    // forward them. An empty set is not tools. The OpenAI adapter uses this to
    // drop reasoning effort when a call carries tools.
    hasTools:
      opts.schema === undefined &&
      !!opts.tools &&
      Object.keys(opts.tools).length > 0,
  })
  if (options && opts.log) {
    // Say what was actually sent. Not every provider takes a budget —
    // OpenAI has only an effort dial — and claiming a reserve that was
    // never applied would make the run log lie to the operator.
    const budgetSent = JSON.stringify(options).includes('max_tokens')
      || JSON.stringify(options).includes('udget')
    opts.log(
      budgetSent
        ? `Thinking capped so at least ${reserve.toLocaleString()} tokens stay available to answer with`
        : `Thinking effort set to ${opts.thinkingLevel ?? 'default'}; this provider has no thinking budget, so no tokens are reserved`,
    )
  }
  return options
}

/**
 * A multi-turn conversation as AI SDK 7 takes it: leading system messages
 * as `instructions`, the rest as `messages`.
 *
 * The agent loop keeps its system prompt as the first message, so its
 * history stays one list that compaction walks. AI SDK 7 refuses a system
 * message inside `messages` by default; this moves the leading ones out,
 * each with its `providerOptions`, and leaves everything else in order. A
 * system message after the first other message stays where it is, and the
 * SDK then refuses it, which is the right answer for a history that should
 * not have one. Exported for tests.
 */
export function splitInstructions(messages: ModelMessage[]): { instructions?: SystemModelMessage[]; messages: ModelMessage[] } {
  let lead = 0
  while (lead < messages.length && messages[lead].role === 'system') lead++
  if (lead === 0) return { messages }
  const instructions = messages.slice(0, lead).filter((m): m is SystemModelMessage => m.role === 'system')
  return { instructions, messages: messages.slice(lead) }
}

/**
 * A result's normalized usage. `usage` totals every step in AI SDK 7, and
 * the reported charge is read off the final step's metadata and headers.
 * The gate's callers run one step per call (the agent loop owns its turns),
 * so the final step is the only one and the two agree.
 */
function usageOf(result: {
  usage: unknown
  finalStep: { providerMetadata?: unknown; response: { headers?: Record<string, string> } }
}): NormalizedUsage {
  return normalizeUsage(result.usage, result.finalStep.providerMetadata, result.finalStep.response.headers)
}

export async function callLlm<TTools extends ToolSet = ToolSet>(
  opts: LlmCallOptions<TTools>,
): Promise<LlmCallResult<TTools>> {
  // This run's account already refused to spend; see `refusedRuns`.
  const heldRefusal = opts.traceId ? refusedRuns.get(opts.traceId) : undefined
  if (heldRefusal) throw heldRefusal

  const temperature =
    opts.temperature ??
    (process.env.LLM_TEMPERATURE ? parseFloat(process.env.LLM_TEMPERATURE) : undefined)

  // Input-mode guard: a call supplies EITHER a multi-turn
  // `messages` array (the agent loop, which carries the system prompt as
  // its first message) OR `systemPrompt`+`userPrompt` (every other
  // caller) — never both, never neither. Fail loud on misuse so a
  // silently-ignored field can't hide a bug.
  if (opts.messages) {
    if (opts.systemPrompt !== undefined || opts.userPrompt !== undefined) {
      throw new Error('callLlm: provide either `messages` or `systemPrompt`/`userPrompt`, not both')
    }
  } else if (opts.userPrompt === undefined) {
    throw new Error('callLlm requires either `messages` or `userPrompt`')
  }

  // Build the user-prompt payload. With no image attachments we send
  // the bare string (preserves byte-for-byte the request shape from
  // before image support for every existing caller, including the analyzer's
  // text-only path when no failure had a screenshot). With at least
  // one image attachment we promote to a `ModelMessage[]` carrying
  // one text part + one image file part per attachment — the AI SDK 7
  // shape for multimodal user content.
  const promptPayload: string | Array<ModelMessage> =
    opts.userImageAttachments && opts.userImageAttachments.length > 0
      ? [
          {
            role: 'user',
            content: [
              { type: 'text', text: opts.userPrompt ?? '' },
              ...opts.userImageAttachments.map<FilePart>(att => ({
                type: 'file',
                data: att.image,
                mediaType: att.mediaType ?? 'image/png',
              })),
            ],
          },
        ]
      : (opts.userPrompt ?? '')

  // Prompt caching for single-shot callers. When the model's provider
  // needs an explicit breakpoint and caching is on, the system prompt goes
  // as a system MESSAGE carrying the breakpoint, so the provider caches the
  // stable system prompt — the same caching the agent loop gets, for the
  // auditor/hints/scanner/proposer. `messages`-mode callers (the loop) own
  // their own boundary and are untouched here. The gate emits the shape;
  // the provider does the caching. No provider name appears here — the
  // seam owns that. Sub-minimum prefixes simply aren't cached by the
  // provider; we never estimate size.
  // Guard on `opts.systemPrompt` too: `systemPrompt` is optional in
  // single-shot mode, and caching an EMPTY system message is pointless (and
  // an empty cached block is what some providers reject).
  const systemCacheOption =
    !opts.messages && isPromptCacheEnabled() && typeof opts.model === 'string' && opts.systemPrompt
      ? promptCacheBreakpointFor(opts.model)
      : undefined

  // AI SDK 7 takes the system prompt as `instructions`, which may be a
  // system message and so can carry `providerOptions`: the cache marker
  // rides on it directly, with the user prompt beside it unchanged. A
  // multi-turn caller carries its system prompt as its first message;
  // `splitInstructions` moves leading system messages to `instructions`,
  // because AI SDK 7 refuses system messages inside `messages`.
  const inputParams = opts.messages
    ? splitInstructions(opts.messages)
    : {
        ...(opts.systemPrompt !== undefined
          ? {
              instructions: systemCacheOption
                ? { role: 'system' as const, content: opts.systemPrompt, providerOptions: systemCacheOption }
                : opts.systemPrompt,
            }
          : {}),
        prompt: promptPayload,
      }

  // The gate's own wall-clock budget, for callers that bring no
  // signal of their own.
  //
  // Before this, the timeout lived only in the agent runner's private
  // guard, so every other caller (both proposer channels, the auditor
  // judge, the scanner) could hang indefinitely. Putting it here means a
  // call site added later is covered by construction: there is no longer
  // a way to opt out by forgetting, which a shared helper would have left
  // wide open.
  //
  // This is a TOTAL budget: the timer starts once and is never extended
  // by progress. That distinction is the whole point. Node's own fetch
  // already has an inactivity timeout, and it does not save us — measured
  // on Node 22.12, a provider that sends headers and then trickles a byte
  // every 30s never times out at all, because each chunk resets undici's
  // `bodyTimeout`. A slow reasoning model dribbling tokens is exactly that
  // shape. An inactivity-style timer here would reproduce that hole and
  // look fixed while leaving the realistic failure mode unprotected.
  //
  // When the caller supplies its own signal the gate stays out of the way
  // entirely, rather than racing a second timer against it. The agent loop
  // decides WHY a call aborted by checking its own timed-out/cancelled
  // flags; an abort it did not trigger would be misreported as a
  // cancellation, corrupting the failure reason on the one path that
  // currently gets it right.
  const gateTimeoutMs = resolveGateTimeoutMs()
  const gateController = opts.abortSignal ? null : new AbortController()
  let gateTimedOut = false
  const effectiveSignal = opts.abortSignal ?? gateController?.signal
  // The controller is created here because `shared` below needs its signal,
  // but the TIMER is not started until immediately before the SDK call.
  // Building `shared` resolves the model and the provider's telemetry
  // options, either of which can throw on a bad spec — and a throw there
  // skips `underGateBudget` entirely, which is the only thing that clears
  // the timer. Starting it early would leak a live handle per failing call
  // for the remainder of the budget.
  let gateTimer: NodeJS.Timeout | null = null
  const startGateBudget = (): void => {
    if (!gateController) return
    gateTimer = setTimeout(() => {
      gateTimedOut = true
      gateController.abort()
    }, gateTimeoutMs)
  }

  // The call's params. The provider owns how the call is traced; call
  // sites only declare `functionId` (`agent:*`) + `runId` to anchor the
  // generation under the run trace.
  // Resolved once so the reserve is derived from the SAME ceiling
  // the call is given, rather than two reads that could drift apart.
  const resolvedMaxOutputTokens = opts.maxOutputTokens ?? resolveMaxOutputTokens()
  const thinkingOptions = await resolveThinkingOptions(opts, resolvedMaxOutputTokens)

  const shared = {
    model: resolveModel(opts.model, opts.billing),
    ...inputParams,
    ...(temperature !== undefined ? { temperature } : {}),
    // Every call gets a ceiling. Applied here, in `shared`, so it
    // covers BOTH the text/tool path and the structured-output
    // path; before this it lived in the agent runner alone, leaving the
    // auditor judge, candidate proposer and dedup judge unbounded.
    // An explicit caller value always wins — the gate must not silently
    // override a caller that capped itself deliberately.
    maxOutputTokens: resolvedMaxOutputTokens,
    // Thinking can never consume the whole ceiling. Applied
    // here, in `shared`, for the same reason the ceiling itself is: it
    // covers every caller, so no agent is left unguarded by omission.
    // A caller's own `providerOptions` wins on a key collision, because
    // a caller that named a key meant it.
    ...(thinkingOptions || opts.providerOptions
      ? { providerOptions: { ...thinkingOptions, ...opts.providerOptions } }
      : {}),
    ...(effectiveSignal ? { abortSignal: effectiveSignal } : {}),
    // `telemetry` and, with a run, `runtimeContext` (see
    // `TelemetryOptions`).
    ...getProvider().buildTelemetryOptions({
      functionId: opts.agent,
      runId: opts.traceId,
    }),
  }

  // Our own id for every request this call sends, for a supplier that
  // charges a call we give up on and can be asked about it later. The
  // supplier's `fetch` mints them; this scope collects them for this call.
  const callIds = new CallIdScope()
  // When the call started, so a late charge lands in the month it began.
  const startedAt = new Date()
  const reportAbandoned = (): void => {
    const unanswered = callIds.unansweredIds()
    if (unanswered.length === 0) return
    try {
      opts.usageSink?.recordAbandoned?.({
        callIds: unanswered,
        agent: opts.agent,
        // The spec the call actually resolved, so the right supplier is
        // asked even when the caller relied on the default model.
        modelSpec: typeof opts.model === 'string' ? opts.model : opts.model === undefined ? defaultModelId() : undefined,
        startedAt,
        abandonedAt: new Date(),
      })
    } catch {
      // Swallow, as for `record` below: the sink's bug, not the call's.
    }
  }

  /** Record a step the supplier answered but whose answer didn't parse,
   * and take its request off the given-up list. Never throws: the
   * original error is what the caller sees. */
  const recordUnparsedAnswer = (step: { usage: unknown; providerMetadata?: unknown; response: { id?: string; headers?: Record<string, string> } }): void => {
    const callId = callIds.answeredId()
    if (callId) callIds.remove(callId)
    try {
      opts.usageSink?.record({
        usage: normalizeUsage(step.usage, step.providerMetadata, step.response.headers),
        agent: opts.agent,
        // As for a given-up call: the default model when none was named,
        // so the answer is priced under the model that actually ran.
        modelSpec: typeof opts.model === 'string' ? opts.model : opts.model === undefined ? defaultModelId() : undefined,
        ...(callId ? { callId } : {}),
        ...(typeof step.response.id === 'string' && step.response.id ? { supplierCallId: step.response.id } : {}),
      })
    } catch {
      // Swallow, as for `record` below: the sink's bug, not the call's.
    }
  }

  /**
   * Applies the gate's budget to whichever SDK primitive runs.
   *
   * Wraps the awaited promise rather than the whole branch so both paths
   * — structured output and tool calls — are covered by one piece of code. The structured path is the candidate
   * proposer's, which is the one that can wedge an outbox channel.
   *
   * Clearing the timer matters on the success path too: a fast call would
   * otherwise leave a live handle for the remainder of the budget.
   */
  const underGateBudget = async <T>(makeCall: () => Promise<T>): Promise<T> => {
    // Started here, not at controller-creation time, so nothing between
    // the two can throw past an armed timer. `makeCall` is a thunk for the
    // same reason: the SDK call must not begin before its budget does.
    startGateBudget()
    try {
      return await inCallIdScope(callIds, () => inSupplierFixScope({ log: opts.log }, makeCall))
    } catch (err) {
      // Whatever the reason (our timer, the caller's abort, a dropped
      // connection, a body the SDK could not read), any request that left
      // and got no error answer may have been charged. Noted before the
      // error is mapped, so every path out of here reports it.
      reportAbandoned()
      // Only OUR abort becomes a gate timeout. A caller-supplied signal
      // means `gateController` was never created, so this cannot fire and
      // the caller's own error mapping is left intact.
      if (gateTimedOut) throw new LlmGateTimeoutError(gateTimeoutMs)
      const refusal = spendingRefusalOf(err, opts.model)
      if (refusal) {
        rememberRefusal(opts.traceId, refusal)
        throw refusal
      }
      throw err
    } finally {
      if (gateTimer) clearTimeout(gateTimer)
    }
  }

  let out: LlmCallResult<TTools>

  if (opts.schema !== undefined) {
    // Structured-output mode: `generateText` with `Output.object` (no
    // tools/toolChoice), which replaced the deprecated `generateObject`. A
    // reply that does not parse throws `NoObjectGeneratedError`, as before.
    // Sent in strict form so a provider that demands every field be
    // required accepts it; read back so a null means "left out". See
    // `strictOutputSchema.ts`.
    // The step's metadata and headers, kept as it ends, which is before the
    // SDK parses the answer. An answer that doesn't parse throws
    // `NoObjectGeneratedError`, but the supplier answered and charged it.
    // Recorded here from those, as any answered call is, and its request
    // marked answered, so the late-charge lookup never adds it a second
    // time. Only the accounting data is kept, never the generated text.
    let lastStep: { usage: unknown; providerMetadata?: unknown; response: { id?: string; headers?: Record<string, string> } } | undefined
    const result = await underGateBudget(async () => {
      try {
        return await generateText({
          ...shared,
          output: Output.object({ schema: toStrictOutputSchema(opts.schema) }),
          onStepEnd: (step) => { lastStep = step },
        })
      } catch (err) {
        if (NoObjectGeneratedError.isInstance(err) && lastStep) recordUnparsedAnswer(lastStep)
        throw err
      }
    })
    out = {
      toolCalls: [],
      text: '',
      object: result.output,
      finishReason: result.finishReason,
      responseMessages: result.responseMessages,
      usage: usageOf(result),
      ...callIdsOf(result.finalStep, callIds),
    }
  } else {
    const { tools, toolChoice } = forcedToolCall(opts.tools, opts.toolChoice)
    const result = await underGateBudget(() => generateText({
      ...shared,
      tools,
      toolChoice,
      ...(opts.stopWhen !== undefined ? { stopWhen: opts.stopWhen } : {}),
    }))
    const toolCalls: LlmToolCall<TTools>[] = result.toolCalls.map((tc) => ({
      toolName: tc.toolName as keyof TTools & string,
      toolCallId: tc.toolCallId,
      args: tc.input,
    }))
    out = {
      toolCalls,
      text: result.text,
      finishReason: result.finishReason,
      responseMessages: result.responseMessages,
      usage: usageOf(result),
      ...callIdsOf(result.finalStep, callIds),
    }
  }

  // Persist once per usage-bearing response. A throw above
  // (network error, timeout, cancel) never reaches here, so a failed
  // call records no usage; at most `underGateBudget` noted it as given
  // up, for a later charge lookup. Wrapped in try/catch so a misbehaving sink can
  // never fail the LLM call — usage accounting is best-effort, and the
  // `LlmUsageSink` contract says `record()` must not throw; this enforces
  // it defensively rather than trusting every implementation.
  try {
    opts.usageSink?.record({
      usage: out.usage,
      agent: opts.agent,
      modelSpec: typeof opts.model === 'string' ? opts.model : undefined,
      ...(out.callId ? { callId: out.callId } : {}),
      ...(out.supplierCallId ? { supplierCallId: out.supplierCallId } : {}),
    })
  } catch {
    // Swallow — a sink that throws is the sink's bug, not the call's.
  }

  return out
}
