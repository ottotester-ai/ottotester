/**
 * The one place that builds a model client.
 *
 * **What it replaces.** Six places built one. Four provider singletons in
 * `./index.ts`, constructed when the module was imported; the embedding
 * singleton in `infrastructure/embed/`, also at import; and a sixth built
 * fresh on every embed call when embeddings go through the aggregator.
 * Each knew a supplier's name, so pointing the engine somewhere else meant
 * editing all six.
 *
 * **The shape.** One entry per supplier in {@link ADAPTERS}, saying how to
 * build its client, how to turn a model id into something the AI SDK can
 * call, and whether it serves embeddings at all. The supplier's name is a
 * key in that table. It is not a type, a function, a file, or a branch,
 * which is the rule `CLAUDE.md` principle 3 states and the reason it gives:
 * switching suppliers should cost a setting, not a rewrite.
 *
 * **What stays outside.** Which settings hold a key and a base URL is still
 * answered by the caller, because chat and embeddings deliberately read
 * different ones. This module takes a
 * resolved {@link SupplierConfig} and asks no questions about where it came
 * from.
 *
 * **Layer.** `infrastructure/`, beside the gate that already owns model
 * calls. `infrastructure/embed/` imports it the same way it already imports
 * `usageSink`, `usage` and `spanTiming` from here.
 *
 * This file is the ONLY one allowed to import a provider SDK.
 * `__tests__/providerImportGuard.test.ts` fails if a second one does,
 * tests included.
 */
// First, so a blank base address is gone before the supplier SDKs below
// load and build their default clients from it (see the module).
import './sdkEnvironment.js'
import { wrapLanguageModel, type LanguageModel, type LanguageModelMiddleware } from 'ai'

import { stampingCallIds } from './callIds.js'
import { errorCodeOf, forcingRefused } from './supplierFixes.js'
import { createOpenAI } from '@ai-sdk/openai'
import { signNote } from '@server/infrastructure/auth/deploymentNote.js'
import { createAnthropic } from '@ai-sdk/anthropic'
import { createGoogle } from '@ai-sdk/google'
import { createOpenRouter } from '@openrouter/ai-sdk-provider'
import type { SupportedProvider } from './modelSpec.js'

/** A supplier we can route calls to. The same set `parseModelSpec`
 * recognizes as spec prefixes, because a prefix says which catalog a model
 * name came from and every catalog we recognize is one we can call. */
export type SupplierId = SupportedProvider

/** What a client needs to reach its supplier. Both optional: every SDK has
 * a working default base URL, and a missing key surfaces at the first call
 * with the SDK's own "missing API key" message, which is clearer than
 * anything we would write. */
export interface SupplierConfig {
  apiKey?: string
  baseURL?: string
  /**
   * The organization this call is for, when one is known.
   *
   * Only the hosted gateway reads it, and only on a deployment that signs
   * notes: the note it puts on each request names this organization, and the
   * account service resolves it to the account that gets charged. Every other
   * supplier ignores it, and so does the gateway on an install that holds no
   * signing key, which authenticates with its own stored credential instead.
   *
   * Passed explicitly rather than read from ambient context on purpose. An
   * absent organization is then visible at the call site rather than being a
   * value that silently was not set, which for something that decides who
   * pays is the difference between a compile error and an invoice.
   */
  orgId?: string
  /**
   * Say, deliberately, that this call is the install's own work and should be
   * charged to the install rather than to a customer.
   *
   * It exists so that a forgotten organization and a deliberate one cannot
   * look the same. On a deployment that signs, a gateway call arrives with an
   * organization, or with this, or it fails. Without that a path nobody
   * remembered to wire would quietly charge us for a customer's work, which is
   * a money leak with no error and no log line.
   *
   * Today exactly one caller sets it: the model-verification sweep, which is a
   * scheduled health check and a superadmin button rather than anything a
   * customer asked for.
   */
  billsInstall?: boolean
}

/**
 * What {@link embeddingModel} hands to the AI SDK.
 *
 * Derived from the two constructors rather than imported, because the
 * interface it structurally is, `EmbeddingModelV2`, lives in a package we
 * depend on only transitively. Naming it here keeps the exported signature
 * portable without adding a dependency for one type. Moved from
 * `infrastructure/embed/`, along with the constructors it
 * is derived from.
 */
export type EmbeddingClient =
  | ReturnType<ReturnType<typeof createOpenAI>['embedding']>
  | ReturnType<ReturnType<typeof createOpenRouter>['textEmbeddingModel']>

/** A built client, in the two shapes the engine asks for. `embedding` is
 * absent on a supplier that does not serve them, which is what makes
 * {@link supplierCanEmbed} answerable from the table rather than from a
 * list somebody has to remember to update. */
interface SupplierClient {
  chat(modelId: string): LanguageModel
  embedding?(modelId: string): EmbeddingClient
}

/** A count a supplier reported, or undefined when it said nothing. Kept
 * narrow on purpose: absent and zero mean different things to the caller,
 * so a missing field must not collapse to 0 here. */
function asNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined
}

/**
 * What a supplier says about one past call.
 *
 * `charged` and `not_charged` are final. `pending` is not: the call is still
 * running, or the supplier has no record of the id yet, which can happen when
 * the question arrives before the call's first record is written. A caller
 * keeps asking about `pending` until its own deadline.
 *
 * `chargeCents` is the supplier's own figure and may carry fractions of a
 * cent. Rounding is the reader's job, the same as for a reported cost.
 */
export type CallChargeAnswer =
  | { state: 'charged'; chargeCents: number }
  | { state: 'not_charged' }
  | { state: 'pending' }

/** A supplier's own counts for one past call. Null where it gives none.
 * `input` is the whole input, cache reads and writes included; `output`
 * includes thinking. */
export interface SupplierCallCounts {
  input: number | null
  output: number | null
  cacheRead: number | null
  cacheWrite: number | null
  reasoning: number | null
}

/** What a supplier said when asked what it counted for one past call. */
export type CallCountsAnswer =
  /** Its counts. `estimated` when it worked them out rather than taking
   * them from the model's maker; the check never counts those as a match.
   * `chargeCents` when it said what it charged. */
  | { state: 'counted'; counts: SupplierCallCounts; estimated: boolean; chargeCents?: number }
  /** No record yet, or one not final: ask again. */
  | { state: 'pending' }
  /** It has no billed record of the call. */
  | { state: 'not_charged' }
  /** It answered without counts, as our gateway does before it gives them. */
  | { state: 'no_counts' }
  /** The call carries no id of the kind this supplier keys its records on,
   * so there is nothing to ask by. */
  | { state: 'no_id' }

interface SupplierAdapter {
  /**
   * The key this supplier's response metadata arrives under.
   *
   * The AI SDK namespaces `providerMetadata` by the provider that
   * answered, so at most one of these is present in a given response.
   * That is what lets the generic readers find the answering supplier
   * without being told which one it was, which matters because a caller
   * can hand `callLlm` a pre-resolved model with no spec to parse.
   */
  metadataKey: string
  /**
   * Read the cost this supplier charged, out of its own metadata
   * namespace, in whatever unit it publishes.
   *
   * Absent on a supplier that does not report one, which is most of them:
   * a direct provider bills an account, it does not tell a single response
   * what it cost. The caller reads absence as "work it out from the rate
   * card and mark it an estimate".
   */
  readReportedCost?(namespace: Record<string, unknown>): unknown
  /**
   * The response HEADER carrying the charge for this call, in integer
   * cents, for a supplier that reports its charge there rather than in the
   * body.
   *
   * Our gateway does, because the header is a figure it controls whichever
   * client reads the response, and the SDK passes headers through untouched.
   * The name lives here so the generic cost reader stays a lookup over the
   * table, not a supplier name in shared code. Cents, not dollars — unlike
   * the namespace figure, no conversion is applied.
   */
  reportedCostCentsHeader?: string
  /**
   * How to ask this supplier, after the fact, what a call cost, for a
   * supplier that charges calls the caller gave up on.
   *
   * `idHeader` carries our own id for each request, minted fresh for every
   * try (see `callIds.ts`). `path` is where the answer for one id lives,
   * relative to the supplier's base URL. `read` turns the body into a
   * {@link CallChargeAnswer}, or throws on a body it does not recognize, so a
   * changed reply is retried and noticed rather than read as "nothing
   * charged".
   *
   * Absent on every supplier that cannot be asked, which is all but our own
   * gateway: a direct provider does charge a call we gave up on, but keeps
   * no per-call figure we could read back.
   */
  callChargeLookup?: {
    idHeader: string
    path(callId: string): string
    read(body: unknown): CallChargeAnswer
  }
  /**
   * How to ask this supplier, after the fact, what it counted for a call,
   * for the token count check.
   *
   * `by` is the id it keys its records on: ours (`client`, the one
   * `callChargeLookup.idHeader` carries) or its own, from its answer
   * (`supplier`). `path` is where one call's record lives, relative to the
   * base URL. `notFoundIsPending` reads a 404 as "no record yet". `read`
   * turns the body into a {@link CallCountsAnswer}, or throws on a body it
   * does not recognize, with none of the body in the message.
   *
   * Absent on every supplier that keeps no per-call record we can read
   * back, which is the direct providers.
   */
  callCountsLookup?: {
    by: 'client' | 'supplier'
    path(id: string): string
    notFoundIsPending?: boolean
    /** Where to ask when no address is set: the same default the
     * supplier's chat client uses. */
    defaultBaseURL?: string
    read(body: unknown): CallCountsAnswer
  }
  /** Whether this supplier's calls are billed to an account WE hold, so the
   * organization has to travel with the call. True for our own gateway and
   * false for everybody else's API, where the install's own key pays and the
   * organization is none of their business. */
  readsBillingOrg?: boolean
  /**
   * Whether this supplier sells models it did not make.
   *
   * One property, three consequences, because they are all the same fact.
   * A reseller has to namespace models by maker to keep them apart, so:
   * its wire id carries a maker prefix, a model's maker is read out of the
   * id rather than taken from the supplier, and its rows are skipped when
   * picking a per-maker flagship because the maker's own row already
   * carries it.
   */
  resellsOtherMakers: boolean
  /**
   * Turn a stored model label into the id THIS supplier accepts on the
   * wire.
   *
   * On the adapter rather than derived from `resellsOtherMakers`, because
   * how a reseller names a model is its own convention and not a property
   * of reselling: today's prefixes a bare label with the maker it assumes,
   * and the next one may want something else entirely. Absent means the
   * label goes through unchanged, which is every direct supplier.
   */
  wireModelId?(label: string): string
  /**
   * Whether this supplier reports cache-WRITE tokens at all.
   *
   * Static, per supplier, and separate from what a single response
   * happened to contain. A zero from a supplier that reports the metric
   * means no cache was written; a zero from one that does not report it
   * means nobody measured. The cost path treats both as zero on purpose,
   * so this is what lets a display layer tell them apart.
   */
  reportsCacheWriteMetric: boolean
  /**
   * Whether a model this supplier serves needs an explicit cache
   * breakpoint, or caches on its own.
   *
   * A reseller does not answer for itself: the requirement belongs to the
   * MAKER of the model being called, so `providerNeedsExplicitCache` asks
   * the maker's entry instead. Kept false on a reseller so a lookup that
   * skips that step cannot accidentally claim one.
   */
  needsExplicitCacheBreakpoint: boolean
  /**
   * The message option that marks a cacheable prefix for this supplier,
   * when it needs one.
   *
   * Sits beside `needsExplicitCacheBreakpoint`: that says whether, this
   * says what. Absent on a supplier that caches on its own. A reseller has
   * none of its own either, because the option it passes through is the
   * MAKER's, and the maker's entry is what gets asked.
   */
  cacheBreakpointOption?: Record<string, unknown>
  /**
   * Whether an embedding call to this supplier reads an address setting at
   * all.
   *
   * False for a supplier whose embedding endpoint has no setting: its own
   * default is the only address we have ever used. Gating the WHOLE chain
   * rather than just the supplier fall-back, because generalizing the
   * embedding config otherwise starts reading the embedding address on a
   * lane that never read one, which is a behavior change dressed up as a
   * refactor.
   */
  embeddingReadsBaseUrl: boolean
  /** What an operator reads when a message names this supplier. Text, so
   * the capitalization is the supplier's own. */
  displayName: string
  /** The host this supplier answers on when no address is configured.
   * Used in a network-error message so an operator sees which host could
   * not be reached rather than only "the provider". */
  defaultHostname: string
  /**
   * The provider options that ask this supplier to think, or undefined
   * when there is nothing to say.
   *
   * Every supplier takes a different shape and one takes no budget at all,
   * which is why this is a function rather than a field. `scaledBudget` is
   * already reduced for the requested level, because turning a level into
   * a share of a budget is arithmetic and not a supplier's business.
   * Absent means we have no shape for this supplier: it gets nothing,
   * because guessing at a key it may reject is worse than an uncapped call.
   */
  thinkingOptions?(o: { scaledBudget?: number; level?: string; hasTools?: boolean }): Record<string, unknown> | undefined
  /** Whether this supplier serves embeddings through us.
   *
   * Stated rather than discovered. Asking the question by building a
   * client and looking for an `embedding` method would construct a
   * throwaway client, with empty settings, at boot, which is exactly the
   * eager construction this module avoids (caught in review). Capability
   * does not depend on settings, so it is data.
   *
   * `modelClients.test.ts` asserts this agrees with what `build` actually
   * returns for every supplier, so the two cannot drift. */
  canEmbed: boolean
  /**
   * How to ask this supplier which models this install's key can reach.
   *
   * Absent on a supplier whose list is read by its price catalog instead,
   * because that catalog already fetches the same list each day and a
   * second fetch would only disagree with it. Every supplier pages, names
   * and authenticates its list differently, which is why each one says so
   * here rather than the fetcher branching on who it is talking to.
   */
  modelList?: SupplierModelList
  /**
   * The ways this supplier treats a request differently from the others,
   * each handled by one named fix (ADR 0047, `supplierFixes.ts`). Every chat
   * model {@link chatModel} hands out is wrapped with them, outermost, so a
   * fix that resends goes through anything `build` already wrapped. Absent
   * on a supplier with no known differences.
   */
  fixes?: LanguageModelMiddleware[]
  build(config: SupplierConfig): SupplierClient
}

/** One supplier's model-list endpoint: where it is, how to authenticate,
 * and how to read a page of it. */
export interface SupplierModelList {
  /** The first page's address, from the configured address when set. */
  url(baseUrl: string | undefined): string
  /** The request headers, credential included. Never logged. */
  headers(apiKey: string): Record<string, string>
  /**
   * The model ids on one page, as the supplier's chat calls accept them,
   * and the next page's address when there is one. Throws on a body it
   * cannot read, so a changed format fails the listing instead of reading
   * as an empty one.
   *
   * `noFixedPrice` names listed ids that have no fixed price, such as a
   * router that picks a model per request. They are still listed, but they
   * never get a placeholder price row. Only a list that carries prices can
   * say this.
   */
  readPage(body: unknown, url: string): { ids: string[]; noFixedPrice?: string[]; next?: string }
}

/** The `data` array of a list response, or a throw when there is none. */
function dataArray(body: unknown): Array<Record<string, unknown>> {
  const data = (body as { data?: unknown } | null)?.data
  if (!Array.isArray(data)) throw new Error('the model list has no data array')
  return data.filter((e): e is Record<string, unknown> => typeof e === 'object' && e !== null)
}

/** Whether a price string is the "no fixed rate" mark a model list uses
 * for a router, as opposed to a price that is missing or malformed. Parsed
 * rather than compared to `"-1"` so any negative encoding counts. Shared by
 * the price converter and the model-list reader, so the two always agree
 * on which models are routers. */
export function isNegativePrice(price: unknown): boolean {
  if (typeof price !== 'string' || price.trim() === '') return false
  const n = Number(price)
  return Number.isFinite(n) && n < 0
}

/** A page address with one query parameter set. */
function withParam(url: string, name: string, value: string): string {
  const u = new URL(url)
  u.searchParams.set(name, value)
  return u.toString()
}

/** OpenAI's default. Passed explicitly rather than left to the SDK because
 * of a trap this codebase has hit: `createOpenAI` reads
 * `process.env.OPENAI_BASE_URL` when `baseURL` is undefined, and an
 * environment that sets it to `""` gets no fallback (AI SDK 5 sent requests
 * to a relative URL; AI SDK 7 refuses it). Callers treat whitespace-only as
 * unset; this is the value they fall back to. A blank value in the
 * environment itself is removed before the SDK loads (`sdkEnvironment.ts`). */
export const OPENAI_DEFAULT_BASE_URL = 'https://api.openai.com/v1'

/** The aggregator's default, kept here for the same reason. */
export const AGGREGATOR_DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1'

/**
 * The thinking budget as the aggregator's client sends it, for the two
 * suppliers called through that client: the aggregator itself, and our
 * gateway, which takes the same request.
 *
 * `max_tokens` OR `effort`, never both: the provider's type is a union
 * of the two, and the budget wins. An earlier version preferred the
 * effort word whenever a caller asked to think less, which quietly
 * removed the hard reserve for the three agents that set that flag,
 * and those were the ones observed spending a whole ceiling on
 * thinking. An effort dial is a request; a budget is a guarantee.
 */
function aggregatorWireThinking({ scaledBudget }: { scaledBudget?: number }): Record<string, unknown> | undefined {
  return scaledBudget === undefined
    ? undefined
    : { openrouter: { reasoning: { max_tokens: scaledBudget } } }
}

/**
 * Moves a response's top-level metadata from one key to another.
 *
 * Our gateway is called through the aggregator's client, so its responses
 * arrive under the aggregator's key. Read that way, a gateway response would
 * pass for the aggregator's, and a cost in its body would beat the charge
 * the gateway puts on its header, which is the one we are billed. Only the
 * top level moves. The metadata on each part of the answer is what carries a
 * turn's reasoning into the next call, and the client looks for it under its
 * own key, so that stays where it is.
 */
function metadataMovedTo(from: string, to: string): LanguageModelMiddleware {
  const move = <T>(metadata: T): T => {
    if (!metadata || typeof metadata !== 'object' || !(from in metadata)) return metadata
    const { [from]: namespace, ...rest } = metadata as Record<string, unknown>
    return { ...rest, [to]: namespace } as T
  }
  return {
    wrapGenerate: async ({ doGenerate }) => {
      const result = await doGenerate()
      return { ...result, providerMetadata: move(result.providerMetadata) }
    },
    // The engine does not stream today, but a streamed answer reports its
    // metadata on the closing part, and it must not read as the aggregator's
    // the day something does.
    wrapStream: async ({ doStream }) => {
      const { stream, ...rest } = await doStream()
      return {
        ...rest,
        stream: stream.pipeThrough(
          new TransformStream({
            transform(part, controller) {
              controller.enqueue(
                part.type === 'finish' ? { ...part, providerMetadata: move(part.providerMetadata) } : part,
              )
            },
          }),
        ),
      }
    },
  }
}

/**
 * How our gateway is asked what a past call cost. Named outside the table
 * because the gateway's client stamps the same header on every request it
 * sends, and both must use one spelling. `unknown` means no record yet, or
 * one that belongs to another account, and the gateway does not promise it
 * is final, so it reads as "ask again".
 */
const GATEWAY_CALL_CHARGES: NonNullable<SupplierAdapter['callChargeLookup']> = {
  idHeader: 'X-OttoCloud-Client-Call-Id',
  path: (callId) => `/calls/${encodeURIComponent(callId)}`,
  read: readGatewayCallCharge,
}

/** The same lookup, read for the counts the gateway adds to its answer. */
const GATEWAY_CALL_COUNTS: NonNullable<SupplierAdapter['callCountsLookup']> = {
  by: 'client',
  path: GATEWAY_CALL_CHARGES.path,
  read: readGatewayCallCounts,
}

/** OpenRouter's record of one generation, by the id in its answer. A
 * record can lag the answer, so a 404 means "ask again". */
const OPENROUTER_CALL_COUNTS: NonNullable<SupplierAdapter['callCountsLookup']> = {
  by: 'supplier',
  path: (id) => `/generation?id=${encodeURIComponent(id)}`,
  notFoundIsPending: true,
  // Its chat client falls back to this when no address is set, so the
  // lookup must too, or every call on the default would go unanswered.
  defaultBaseURL: AGGREGATOR_DEFAULT_BASE_URL,
  read: readOpenRouterGeneration,
}

/**
 * One entry per supplier. Adding a supplier is adding an entry.
 *
 * **Why `.chat(...)` for two and a bare call for the other two.** In
 * `@ai-sdk/openai@^2` the bare callable defaults to the Responses API
 * (`/responses`), which we do not want: our prompts are chat-shaped, and
 * many proxies and custom model names only speak Chat Completions. The
 * concrete failure was `DEFAULT_MODEL=gpt-5.4-mini` producing "Failed to
 * parse URL from /responses" inside the planner. The aggregator is called
 * the same way for the same reason. Anthropic and Google have no such
 * split and are plain callables per their packages' conventions.
 *
 * That difference used to live in a four-case switch in `resolveModel`.
 * It is supplier behavior, so it lives with the supplier.
 */
const ADAPTERS: Record<SupplierId, SupplierAdapter> = {
  openai: {
    metadataKey: 'openai',
    // One unpaged list of every model the key can call.
    modelList: {
      url: (baseUrl) => `${(baseUrl ?? OPENAI_DEFAULT_BASE_URL).replace(/\/+$/, '')}/models`,
      headers: (apiKey) => ({ Authorization: `Bearer ${apiKey}` }),
      readPage: (body) => ({
        ids: dataArray(body).map(e => e.id).filter((id): id is string => typeof id === 'string'),
      }),
    },
    // Effort only, and deliberately no budget: the ceiling IS the token
    // cap here, so lowering it to make room would truncate more often
    // rather than less, which is the failure this exists to fix.
    //
    // Never alongside tools. Some OpenAI reasoning models refuse a
    // reasoning-effort request combined with function tools on the Chat
    // Completions API this adapter pins, demanding the Responses API or
    // effort 'none'. Dropping the advisory effort for a tool call keeps the
    // call working; effort is a hint, not a guarantee, so losing it there
    // costs nothing the run depends on.
    thinkingOptions: ({ level, hasTools }) =>
      level && !hasTools ? { openai: { reasoningEffort: level } } : undefined,

    displayName: 'OpenAI',
    defaultHostname: 'api.openai.com',
    needsExplicitCacheBreakpoint: false,
    embeddingReadsBaseUrl: true,
    reportsCacheWriteMetric: false,
    resellsOtherMakers: false,
    canEmbed: true,
    build: (config) => {
      const provider = createOpenAI({
        apiKey: config.apiKey,
        baseURL: config.baseURL || OPENAI_DEFAULT_BASE_URL,
      })
      return {
        chat: (modelId) => provider.chat(modelId),
        embedding: (modelId) => provider.embedding(modelId),
      }
    },
  },
  anthropic: {
    metadataKey: 'anthropic',
    // Paged by the last id seen. The list names dated models only
    // (`claude-haiku-4-5-20251001`), but chat calls also accept the undated
    // name, and the price catalog stores both, so each dated id also lists
    // its undated name. Without that every undated row would read as gone.
    modelList: {
      url: (baseUrl) =>
        `${(baseUrl ?? 'https://api.anthropic.com/v1').replace(/\/+$/, '')}/models?limit=1000`,
      headers: (apiKey) => ({ 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }),
      readPage: (body, url) => {
        const ids = dataArray(body).map(e => e.id).filter((id): id is string => typeof id === 'string')
        const undated = ids.map(id => id.match(/^(.+)-\d{8}$/)?.[1]).filter((id): id is string => !!id)
        const page = body as { has_more?: unknown; last_id?: unknown }
        // More pages but no cursor would end the walk early and pass half
        // the list off as all of it, so it fails instead.
        if (page.has_more === true && (typeof page.last_id !== 'string' || !page.last_id)) {
          throw new Error('the model list says there is more but gives no cursor')
        }
        const next = page.has_more === true ? withParam(url, 'after_id', page.last_id as string) : undefined
        return { ids: [...ids, ...undated], ...(next ? { next } : {}) }
      },
    },
    // `{ type: 'ephemeral' }` is the short-lived (~5 min) cache TTL, which
    // is the right grain for an agent loop resending its prefix across
    // iterations seconds apart. The reseller's provider package reads the
    // same key, so one shape serves both paths.
    cacheBreakpointOption: { anthropic: { cacheControl: { type: 'ephemeral' } } },
    // No effort dial. The budget is the only lever, so a caller asking to
    // think less gets a smaller budget rather than a word.
    thinkingOptions: ({ scaledBudget }) =>
      scaledBudget === undefined
        ? undefined
        : { anthropic: { thinking: { type: 'enabled', budgetTokens: scaledBudget } } },

    displayName: 'Anthropic',
    defaultHostname: 'api.anthropic.com',
    needsExplicitCacheBreakpoint: true,
    embeddingReadsBaseUrl: false,
    reportsCacheWriteMetric: true,
    resellsOtherMakers: false,
    canEmbed: false,
    build: (config) => {
      // Pass `baseURL` only when set. Unlike OpenAI's, this package
      // consults the option only when explicitly given, so omitting it
      // lets the SDK use its own production default.
      const provider = createAnthropic({
        apiKey: config.apiKey,
        ...(config.baseURL ? { baseURL: config.baseURL } : {}),
      })
      return { chat: (modelId) => provider(modelId) }
    },
  },
  google: {
    metadataKey: 'google',
    // Paged by token. Names arrive as `models/gemini-2.5-flash`, and chat
    // calls take the part after the slash.
    modelList: {
      url: (baseUrl) =>
        `${(baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '')}/models?pageSize=1000`,
      headers: (apiKey) => ({ 'x-goog-api-key': apiKey }),
      readPage: (body, url) => {
        const models = (body as { models?: unknown } | null)?.models
        if (!Array.isArray(models)) throw new Error('the model list has no models array')
        const ids = models
          .map(m => (m as { name?: unknown } | null)?.name)
          .filter((n): n is string => typeof n === 'string')
          .map(n => n.replace(/^models\//, ''))
        const token = (body as { nextPageToken?: unknown }).nextPageToken
        const next = typeof token === 'string' && token ? withParam(url, 'pageToken', token) : undefined
        return { ids, ...(next ? { next } : {}) }
      },
    },
    thinkingOptions: ({ scaledBudget }) =>
      scaledBudget === undefined
        ? undefined
        : { google: { thinkingConfig: { thinkingBudget: scaledBudget } } },

    displayName: 'Google',
    defaultHostname: 'generativelanguage.googleapis.com',
    needsExplicitCacheBreakpoint: false,
    embeddingReadsBaseUrl: false,
    reportsCacheWriteMetric: false,
    resellsOtherMakers: false,
    canEmbed: false,
    build: (config) => {
      const provider = createGoogle({
        apiKey: config.apiKey,
        ...(config.baseURL ? { baseURL: config.baseURL } : {}),
      })
      return { chat: (modelId) => provider(modelId) }
    },
  },
  openrouter: {
    metadataKey: 'openrouter',
    callCountsLookup: OPENROUTER_CALL_COUNTS,
    thinkingOptions: aggregatorWireThinking,

    // The account's own list, which leaves out what this key's routing,
    // privacy and guardrail settings block, so two accounts can differ. Its
    // prices still come from the public catalog. `output_modalities=all`
    // because the default leaves out embedding models, and the run check
    // would then refuse the ones we use. One unpaged list.
    modelList: {
      url: (baseUrl) => withParam(
        `${(baseUrl ?? AGGREGATOR_DEFAULT_BASE_URL).replace(/\/+$/, '')}/models/user`,
        'output_modalities',
        'all',
      ),
      headers: (apiKey) => ({ Authorization: `Bearer ${apiKey}` }),
      readPage: (body) => {
        const entries = dataArray(body).filter((e): e is Record<string, unknown> & { id: string } => typeof e.id === 'string')
        return {
          ids: entries.map(e => e.id),
          noFixedPrice: entries
            .filter(e => {
              const pricing = e.pricing as { prompt?: unknown; completion?: unknown } | undefined
              return isNegativePrice(pricing?.prompt) || isNegativePrice(pricing?.completion)
            })
            .map(e => e.id),
        }
      },
    },
    displayName: 'OpenRouter',
    defaultHostname: 'openrouter.ai',
    needsExplicitCacheBreakpoint: false,
    embeddingReadsBaseUrl: false,
    reportsCacheWriteMetric: false,
    // Namespaces everything `<maker>/<model>`. A label with no maker gets
    // the one this engine's default embedding model comes from, which is
    // the only bare label it is ever handed.
    wireModelId: (label) => (label.includes('/') ? label : `openai/${label}`),

    // An aggregator: one key reaches models from many makers, namespaced
    // `<maker>/<model>`.
    resellsOtherMakers: true,
    // The seller bills us, so it is the one supplier that knows what a
    // single response cost. Denominated in credits, one credit being one
    // US dollar; the conversion is the caller's, not the adapter's.
    readReportedCost: (ns) => ((ns.usage ?? {}) as Record<string, unknown>).cost,
    canEmbed: true,
    // Refuses a forced tool call for some models (Claude Sonnet 5.5) with a
    // bare 400. Its `code` is the number 400, so the maker's text it passes
    // on, which names the `tool_choice` field, is the only sign.
    fixes: [forcingRefused({
      supplier: 'OpenRouter',
      refused: (err) => (err.responseBody ?? '').includes('tool_choice'),
    })],
    build: (config) => {
      const provider = createOpenRouter({
        apiKey: config.apiKey,
        baseURL: config.baseURL || AGGREGATOR_DEFAULT_BASE_URL,
      })
      return {
        // No reasoning fix any more: from version 3 this adapter attaches a
        // turn's reasoning to one tool call and sends it back once, which is
        // what Claude with thinking on requires. A test pins that.
        chat: (modelId) => provider.chat(modelId),
        embedding: (modelId) => provider.textEmbeddingModel(modelId),
      }
    },
  },
  ottocloud: {
    // OttoTester's hosted gateway. It takes the request the
    // aggregator takes, so it is called through the aggregator's client at
    // the gateway's address, and gets exactly what the aggregator gets.
    //
    // That client, not the plain OpenAI one, because of thinking. The thinking
    // budget has to reach every supplier that can take one, and the OpenAI
    // client has no field for it. Sending a budget also turns thinking on for
    // a model like Claude, which then refuses the next tool step unless its
    // earlier reasoning comes back exactly, signatures and all. The
    // aggregator's client does both; a generic OpenAI-compatible client sends
    // the budget but not the signed reasoning. Where a model behind the
    // gateway cannot take a budget, the gateway drops it and keeps the
    // output ceiling.
    //
    // Its own metadata namespace: the client files a response under the
    // aggregator's key, and `metadataMovedTo` moves it here so an OttoCloud
    // response is never read as the aggregator's. The CHARGE arrives on a
    // response header (see `reportedCostCentsHeader`) and is the figure we
    // are billed, so no cost is read from the body.
    metadataKey: 'ottocloud',
    thinkingOptions: aggregatorWireThinking,
    // The charge OttoCloud counted for this call, on a header the SDK passes
    // through, in integer cents. Present only on a 200; a 402/502 charges
    // nothing, so its absence correctly falls back to a rate-card estimate.
    reportedCostCentsHeader: 'x-ottocloud-charge-cents',
    // A call we give up on is still finished and charged, so each request
    // carries our own id and the charge can be asked for later.
    callChargeLookup: GATEWAY_CALL_CHARGES,
    callCountsLookup: GATEWAY_CALL_COUNTS,
    readsBillingOrg: true,
    displayName: 'OttoCloud',
    // A phrase, not a hostname: OttoCloud has no default host (the address is
    // a required setting), so a made-up hostname would name a host that may
    // not be this install's gateway in a network-error message. The normal message uses the
    // configured host; this is only the fallback for the case none is set.
    defaultHostname: 'your OttoCloud gateway',
    needsExplicitCacheBreakpoint: false,
    embeddingReadsBaseUrl: false,
    reportsCacheWriteMetric: false,
    // Sells models it did not make, namespaced `<maker>/<model>` (its ids
    // carry the maker, like the aggregator), so maker attribution reads the
    // maker out of the id.
    resellsOtherMakers: true,
    // The gateway serves chat and the model list only; embeddings are local
    // by default, and the gateway confirmed it serves none.
    canEmbed: false,
    // The gateway passes requests through to the same suppliers, so it
    // carries the same fixes; the gateway itself fixes nothing (ADR 0047).
    // It answers that refusal with its own "not accepted" code.
    fixes: [forcingRefused({
      supplier: 'OttoCloud',
      refused: (err) => errorCodeOf(err) === 'request_not_accepted',
    })],
    build: (config) => {
      // No default address: the client would otherwise fall back to the
      // aggregator's own host and send an OttoCloud call, with its
      // credential, to somebody else.
      if (!config.baseURL) {
        throw new Error(
          'OttoCloud has no gateway address configured. Set MODEL_BASE_URL_OTTOCLOUD ' +
            'to your gateway. Without it, a call would silently go to another service.',
        )
      }
      // On a deployment that signs, each request carries a freshly signed
      // note naming the organization instead of a stored credential. Signed
      // per request rather than once here, because the built client is cached
      // and a note fetched at construction would be reused until it expired
      // and then fail every call behind that cached client.
      //
      // The placeholder key is not a credential and never reaches the wire:
      // the SDK refuses to build without one, and the signing fetch replaces
      // the header it would have produced. Keeping it obviously fake is why
      // it says so rather than being an empty string somebody could mistake
      // for a missing setting.
      //
      // Every request also carries a fresh id of our own, so a call we give
      // up on can be asked about later. Stamped beneath the signing, so an id
      // is minted only for a request that actually leaves. The late lookup of
      // `globalThis.fetch` keeps a test's stub working after the client is
      // cached.
      const send = stampingCallIds(
        GATEWAY_CALL_CHARGES.idHeader,
        (input, init) => globalThis.fetch(input, init),
      )
      const signing = signingFetchFor(config.orgId, config.apiKey, config.billsInstall === true, send)
      const provider = createOpenRouter({
        apiKey: signing ? 'replaced-per-request-by-a-signed-note' : config.apiKey,
        baseURL: config.baseURL,
        fetch: signing ?? send,
      })
      return {
        // The aggregator's client names itself `openrouter.chat`, and a
        // trace takes the supplier from that name. Renamed here, in the
        // same shape, so a trace shows the supplier that served the call.
        chat: (modelId) => wrapLanguageModel({
          model: provider.chat(modelId),
          middleware: metadataMovedTo('openrouter', 'ottocloud'),
          providerId: 'ottocloud.chat',
        }),
      }
    },
  },
}

/**
 * A `fetch` that signs each request, or undefined when this install does not
 * sign and should use its stored credential instead.
 *
 * Undefined for every install we do not run, which is the common case, and
 * also whenever no organization is in hand: a note has to name one, and
 * signing for nobody is not a thing to guess at. Both fall back to the
 * credential path that has always been there.
 *
 * A signing failure is thrown rather than swallowed. A deployment that meant
 * to sign and could not must fail the call: quietly falling back would send
 * the request under the deployment's own credential and charge the wrong
 * account, which is worse than an error somebody can read.
 */
/**
 * A `fetch` that refuses, used when a deployment signs and a gateway call
 * names neither an organization nor itself.
 *
 * Returning `undefined` here instead would send the call under the install's
 * own credential, which is the silent money leak: a customer's work billed to
 * us, with nothing failing. This makes an unwired path fail the first time
 * somebody turns signing on, rather than the first time somebody reads an
 * invoice closely.
 *
 * Deliberately NOT thrown from `build`. A client is built once and cached, so
 * throwing there would take down every call for that supplier, including the
 * ones that are correctly attributed.
 */
function refuseUnattributedIfSigning(): typeof globalThis.fetch | undefined {
  if ((process.env['CALL_NOTE_SIGNING_KEY'] ?? '').trim() === '') return undefined
  return async () => {
    throw new Error(
      'This deployment bills its customers, but an AI call arrived without saying which '
        + "customer it is for. Pass the organization, or mark the call as the install's own.",
    )
  }
}

function signingFetchFor(
  orgId: string | undefined,
  storedCredential: string | undefined,
  billsInstall: boolean,
  send: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init),
): typeof globalThis.fetch | undefined {
  // Nothing to sign for. On an install that cannot sign this is every call and
  // is entirely normal; on one that can, it is either the install's own work
  // or a path somebody forgot to wire, and those two must not look alike.
  if (!orgId) {
    return billsInstall ? undefined : refuseUnattributedIfSigning()
  }

  return async (input, init) => {
    const note = await signNote('call', { orgId })

    // Whichever it is, the header is set here rather than left to the SDK.
    // The client was built with a placeholder precisely so that this decides,
    // and an early version let the no-note path fall through with the
    // placeholder still attached, which sent a nonsense credential to the
    // gateway on the one path meant to be the safe fallback.
    const credential = note ?? storedCredential
    if (credential === undefined) {
      throw new Error(
        'This install has no way to authenticate a gateway call: no signing key and no '
          + 'account credential.',
      )
    }

    const headers = new Headers(init?.headers)
    headers.set('Authorization', `Bearer ${credential}`)
    return send(input, { ...init, headers })
  }
}

/** How long one charge question may take. It is a small read, and the asker
 * retries on its own schedule, so a slow answer is better abandoned. */
const CALL_CHARGE_LOOKUP_TIMEOUT_MS = 15_000

/**
 * The gateway's answer for one past call, checked field by field.
 *
 * Its four states fold into three: `running` and `unknown` both mean "ask
 * again", because the gateway does not promise an unknown id stays unknown.
 * Anything else throws, so a changed reply is retried and shows up in the
 * failure reason instead of quietly reading as free.
 */
function readGatewayCallCharge(body: unknown): CallChargeAnswer {
  const state = (body as { state?: unknown } | null)?.state
  if (state === 'running' || state === 'unknown') return { state: 'pending' }
  if (state === 'not_charged') return { state: 'not_charged' }
  if (state === 'charged') {
    const cents = asNumber((body as { chargeCents?: unknown }).chargeCents)
    if (cents !== undefined) return { state: 'charged', chargeCents: cents }
    throw new Error('The gateway said the call was charged but gave no usable chargeCents.')
  }
  throw new Error(`The gateway gave an answer we do not recognize: ${JSON.stringify(body)?.slice(0, 200)}`)
}

/** A count from an answer: a whole number of tokens, or null for none. */
function countOf(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null
}

/**
 * Our gateway's answer about one call, read for its counts: the `tokens`
 * it adds beside the charge, and `tokensFrom`: `provider` when they are
 * the model maker's own, `estimate` when it worked them out, `unknown` for
 * a call made before it kept counts. Only `provider` is compared. An
 * answer with no `tokens` is from a gateway that does not give counts yet.
 * Input is the whole prompt, cache reads and writes included, and output
 * includes thinking, as ours are. A count it cannot give is null. Throws,
 * with none of the body, on an answer it does not recognize.
 */
function readGatewayCallCounts(body: unknown): CallCountsAnswer {
  const b = (body ?? {}) as { state?: unknown; chargeCents?: unknown; tokens?: unknown; tokensFrom?: unknown }
  if (b.state === 'running' || b.state === 'unknown') return { state: 'pending' }
  if (b.state === 'not_charged') return { state: 'not_charged' }
  if (b.state !== 'charged') throw new Error('The gateway gave an answer about a call that we do not recognize.')
  if (b.tokens == null) return { state: 'no_counts' }
  if (typeof b.tokens !== 'object') throw new Error('The gateway gave counts for a call in a form we do not recognize.')
  const t = b.tokens as Record<string, unknown>
  const chargeCents = asNumber(b.chargeCents)
  return {
    state: 'counted',
    counts: {
      input: countOf(t.input),
      output: countOf(t.output),
      cacheRead: countOf(t.cacheRead),
      cacheWrite: countOf(t.cacheWrite),
      reasoning: countOf(t.reasoning),
    },
    // Anything but the maker's own counts is not compared.
    estimated: b.tokensFrom !== 'provider',
    ...(chargeCents !== undefined ? { chargeCents } : {}),
  }
}

/**
 * OpenRouter's record of one generation (`GET /generation?id=`).
 *
 * The `native_tokens_*` counts are the model maker's own; the plain
 * `tokens_*` ones are counted with one tokenizer for every model. We read
 * the native ones, and the test with an answer recorded from a real call
 * is where that choice is checked against what we record. It gives no
 * cache-write count. `total_cost` is in dollars.
 */
function readOpenRouterGeneration(body: unknown): CallCountsAnswer {
  const d = (body as { data?: unknown } | null)?.data
  if (!d || typeof d !== 'object') throw new Error('OpenRouter gave an answer about a generation that we do not recognize.')
  const g = d as Record<string, unknown>
  const dollars = asNumber(g.total_cost)
  return {
    state: 'counted',
    counts: {
      input: countOf(g.native_tokens_prompt),
      output: countOf(g.native_tokens_completion),
      cacheRead: countOf(g.native_tokens_cached),
      cacheWrite: null,
      reasoning: countOf(g.native_tokens_reasoning),
    },
    estimated: false,
    ...(dollars !== undefined ? { chargeCents: dollars * 100 } : {}),
  }
}

/**
 * Send one GET to a supplier's lookup, with the credential or signature a
 * call to it would use, so the answer is about this organization's
 * account. Returns the status, and the body for a 200.
 *
 * `defaultBaseURL` is where to ask when no address is set, for a supplier
 * whose client has a public default (OpenRouter); our gateway has none, so
 * a missing address is an error for it.
 *
 * Throws on a missing setting, a network failure, no answer in time, or a
 * 200 whose body is not JSON. Every message names the supplier, and none
 * carries what the supplier sent back or the underlying error's text: a
 * parse error can quote the body, and these messages reach the token count
 * check's output.
 */
async function askSupplier(
  supplier: SupplierId,
  config: SupplierConfig,
  path: string,
  what: string,
  defaultBaseURL?: string,
): Promise<{ status: number; body?: unknown }> {
  const name = ADAPTERS[supplier].displayName
  const baseURL = config.baseURL || defaultBaseURL
  if (!baseURL) {
    throw new Error(`${name} has no address configured, so ${what} cannot be asked for.`)
  }
  const url = `${baseURL.replace(/\/+$/, '')}${path}`
  const init: RequestInit = { method: 'GET', signal: AbortSignal.timeout(CALL_CHARGE_LOOKUP_TIMEOUT_MS) }
  const signing = signingFetchFor(config.orgId, config.apiKey, config.billsInstall === true)
  if (!signing && !config.apiKey) {
    throw new Error(`${name} has no credential configured, so ${what} cannot be asked for.`)
  }
  let response: Response
  try {
    response = signing
      ? await signing(url, init)
      : await globalThis.fetch(url, { ...init, headers: { Authorization: `Bearer ${config.apiKey}` } })
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
    throw new Error(timedOut
      ? `${name} did not answer within ${CALL_CHARGE_LOOKUP_TIMEOUT_MS / 1000} seconds when asked for ${what}.`
      : `${name} could not be reached when asked for ${what}.`)
  }
  if (response.status !== 200) return { status: response.status }
  try {
    return { status: 200, body: await response.json() }
  } catch {
    throw new Error(`${name} answered 200 with something other than JSON when asked for ${what}.`)
  }
}

/**
 * Ask a supplier what one past call cost, with the same credential
 * the call used, so the answer is about this organization's account.
 *
 * Returns `undefined` for a supplier that cannot be asked. Throws on a
 * network failure, a non-200 answer or a body it does not recognize; the
 * caller retries those.
 */
export async function lookUpSupplierCallCharge(
  supplier: SupplierId,
  config: SupplierConfig,
  callId: string,
): Promise<CallChargeAnswer | undefined> {
  const lookup = ADAPTERS[supplier].callChargeLookup
  if (!lookup) return undefined
  const { status, body } = await askSupplier(supplier, config, lookup.path(callId), "a call's charge")
  if (status !== 200) {
    throw new Error(`${ADAPTERS[supplier].displayName} answered ${status} when asked what a call cost.`)
  }
  return lookup.read(body)
}

/**
 * Ask a supplier what it counted for one past call, by the id it keys its
 * records on, with the same credential the call used.
 *
 * Returns `undefined` for a supplier that keeps no per-call record we can
 * read back, and `no_id` when the call lacks the id it needs. Throws on a
 * network failure, an error status or a body it does not recognize, naming
 * the supplier and the status only; the caller retries those.
 */
export async function lookUpSupplierCallCounts(
  supplier: SupplierId,
  config: SupplierConfig,
  ids: { callId?: string; supplierCallId?: string },
): Promise<CallCountsAnswer | undefined> {
  const lookup = ADAPTERS[supplier].callCountsLookup
  if (!lookup) return undefined
  const id = lookup.by === 'client' ? ids.callId : ids.supplierCallId
  if (!id) return { state: 'no_id' }
  const { status, body } = await askSupplier(supplier, config, lookup.path(id), "a call's token counts", lookup.defaultBaseURL)
  if (status === 404 && lookup.notFoundIsPending) return { state: 'pending' }
  if (status !== 200) {
    throw new Error(`${ADAPTERS[supplier].displayName} answered ${status} when asked what it counted for a call.`)
  }
  return lookup.read(body)
}

/** What a client is for. Chat and embeddings read different settings on
 * purpose, so the same supplier can hold two clients with different keys
 * and they must not share a cache slot. */
type ClientRole = 'chat' | 'embedding'

interface CacheEntry {
  config: SupplierConfig
  client: SupplierClient
}

/**
 * Built clients, kept.
 *
 * **Why keep them.** Before this, the aggregator's embedding client was
 * rebuilt on every embed, which a backfill does hundreds of times a pass.
 *
 * **Why not module-level constants.** That is what the four singletons
 * were, and it read `process.env` at import, which is why every test
 * touching a model has to set its environment before the import line. Built
 * on first use, a setting is read when it is used.
 *
 * **Why the config is compared.** A caller that resolves a different key or
 * base URL than last time gets a new client rather than a stale one. That
 * keeps the cache invisible: it changes how often we construct, never what
 * a caller gets back.
 */
const cache = new Map<string, CacheEntry>()

function clientFor(supplier: SupplierId, role: ClientRole, config: SupplierConfig): SupplierClient {
  // The organization is part of the key ONLY for the supplier that reads it.
  // A signing client closes over the organization it signs for, so two
  // organizations sharing a slot would bill one's calls to the other. Every
  // other supplier ignores the field, so keying on it there would give each
  // tenant its own identical client for no behavior difference at all, which
  // on a multi-tenant deployment is a cache that grows with customers and
  // never shrinks.
  //
  // Whether the client bills the install is part of the key too, for the same
  // supplier. A client built for the install's own work pays with the stored
  // key; one built for a call with no organization refuses. Both have no
  // organization, so without this they shared the empty slot, and whichever
  // came first served the other: the model check would build the paying one,
  // and every later call that forgot its organization was charged to the
  // server instead of being refused.
  const billing = ADAPTERS[supplier].readsBillingOrg
    ? `${config.orgId ?? ''}|${config.billsInstall === true ? 'install' : ''}`
    : ''
  const key = `${supplier}|${role}|${billing}`
  const cached = cache.get(key)
  if (cached && cached.config.apiKey === config.apiKey && cached.config.baseURL === config.baseURL) {
    return cached.client
  }
  const client = ADAPTERS[supplier].build(config)
  cache.set(key, { config, client })
  return client
}

/** Resolve a model id into something the AI SDK can generate with. */
export function chatModel(
  supplier: SupplierId,
  modelId: string,
  config: SupplierConfig,
): LanguageModel {
  const model = clientFor(supplier, 'chat', config).chat(modelId)
  const fixes = ADAPTERS[supplier].fixes
  return fixes?.length && typeof model !== 'string'
    ? wrapLanguageModel({ model, middleware: fixes })
    : model
}

/**
 * Resolve a model id into something the AI SDK can embed with.
 *
 * Throws when the supplier does not serve embeddings. Callers reaching this
 * should have been stopped at boot by {@link assertSupplierCanEmbed}; the
 * throw is the second seam, for a caller that names a supplier from
 * somewhere other than the setting.
 */
export function embeddingModel(
  supplier: SupplierId,
  modelId: string,
  config: SupplierConfig,
): EmbeddingClient {
  // Decide "does it embed" from the capability flag BEFORE building, so a
  // non-embedding supplier is rejected without constructing a client. That
  // matters because a supplier's `build` may itself throw on missing config
  // — OttoCloud requires a gateway address — and that throw would
  // otherwise mask the clearer "does not serve embeddings" answer. The flag
  // is the same source of truth the boot gate (`assertSupplierCanEmbed`)
  // uses, so the two can't disagree.
  if (!supplierCanEmbed(supplier)) {
    throw new Error(`${supplier} does not serve embeddings`)
  }
  const client = clientFor(supplier, 'embedding', config)
  if (!client.embedding) {
    throw new Error(`${supplier} does not serve embeddings`)
  }
  return client.embedding(modelId)
}

/** Whether a supplier serves embeddings, read from its adapter entry
 * rather than from a second list that would drift away from it. Answering
 * without building anything is the point: the boot check calls this, and
 * building a throwaway client there would undo the lazy construction the
 * rest of this module exists for. */
export function supplierCanEmbed(supplier: SupplierId): boolean {
  return ADAPTERS[supplier].canEmbed
}

/** How to list a supplier's models, or undefined for a supplier whose
 * list comes from its price catalog. */
export function supplierModelList(supplier: SupplierId): SupplierModelList | undefined {
  return ADAPTERS[supplier].modelList
}

/** Every supplier the table knows. Used by the settings readers to tell a
 * recognized supplier name from a typo. */
export function knownSuppliers(): SupplierId[] {
  return Object.keys(ADAPTERS) as SupplierId[]
}

/**
 * Stop the boot when the chosen embedding supplier cannot embed.
 *
 * Shaped like `assertMasterKey` and `assertBetterAuthSecret`: throw with a
 * message a reader can act on, and let the boot sequence print it and exit.
 * The alternative is discovering it at the first retrieval, which is an
 * hour into a run and reads as a retrieval bug rather than a settings one.
 *
 * `settingName` is the setting to change, named in the message so the
 * reader does not have to find it.
 */
export function assertSupplierCanEmbed(supplier: SupplierId, settingName: string): void {
  if (supplierCanEmbed(supplier)) return
  throw new Error(
    `ERROR: ${settingName} selects '${supplier}', which does not serve embeddings. ` +
    `Set ${settingName} to one of: ${knownSuppliers().filter(supplierCanEmbed).join(', ')}.`,
  )
}

/**
 * Which supplier's namespace a response-metadata blob carries, if any.
 *
 * At most one is present, because the SDK writes metadata under the
 * answering provider's key. Returns undefined for a response with no
 * recognized namespace, which is every test double and every supplier
 * that reports nothing.
 */
export function supplierOfMetadata(
  providerMetadata?: unknown,
): { supplier: SupplierId; namespace: Record<string, unknown> } | undefined {
  const pm = (providerMetadata ?? {}) as Record<string, unknown>
  for (const supplier of knownSuppliers()) {
    const ns = pm[ADAPTERS[supplier].metadataKey]
    if (ns && typeof ns === 'object') {
      return { supplier, namespace: ns as Record<string, unknown> }
    }
  }
  return undefined
}

/** The raw cost a supplier reported for one response, in its own unit, or
 * undefined when it does not report one. */
export function reportedCostOf(providerMetadata?: unknown): unknown {
  const found = supplierOfMetadata(providerMetadata)
  if (!found) return undefined
  return ADAPTERS[found.supplier].readReportedCost?.(found.namespace)
}

/**
 * The charge a supplier reported on a response HEADER, in integer cents, or
 * undefined when none is present.
 *
 * The counterpart to {@link reportedCostOf} for a supplier whose SDK strips
 * the cost from the body. The header name lives on the adapter entry, so
 * this stays a lookup over the table rather than a supplier name in generic
 * code. Only OttoCloud declares one today, so this is a single check in
 * practice; the loop is what keeps the rule general.
 */
export function reportedCostCentsFromHeaders(
  headers?: Record<string, string | undefined>,
): number | undefined {
  if (!headers) return undefined
  // HTTP header names are case-insensitive. The SDK usually lowercases them,
  // but don't depend on it — a mixed-case key (X-OttoCloud-Charge-Cents) must
  // still match, or a real charge silently falls back to a rate-card estimate.
  const lower: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v
  for (const supplier of knownSuppliers()) {
    const name = ADAPTERS[supplier].reportedCostCentsHeader
    if (!name) continue
    const raw = lower[name.toLowerCase()]
    // Whitespace-only is absence, not zero: `Number('')` is 0, so a blank or
    // missing header would otherwise read as a real "$0.00 charge".
    if (raw === undefined || raw.trim() === '') continue
    const cents = Number(raw)
    if (Number.isFinite(cents) && cents >= 0) return cents
  }
  return undefined
}


/** Whether a supplier sells models it did not make. See the adapter
 * field for the three things this decides. */
export function resellsOtherMakers(supplier: SupplierId): boolean {
  return ADAPTERS[supplier].resellsOtherMakers
}

/** The same question for any spec prefix, which may name a supplier this
 * build does not route to. The catalog can hold such rows, and an unknown
 * prefix is not a reseller: treating it as one would read a maker out of an
 * id that has none. */
export function prefixResellsOtherMakers(prefix: string): boolean {
  return (knownSuppliers() as readonly string[]).includes(prefix)
    && resellsOtherMakers(prefix as SupplierId)
}

/**
 * The id this supplier accepts on the wire for a stored model label.
 *
 * Delegates to the supplier, because naming is its convention. A supplier
 * that declares nothing takes the label unchanged.
 */
export function wireModelId(supplier: SupplierId, label: string): string {
  return ADAPTERS[supplier].wireModelId?.(label) ?? label
}

/** What an operator reads when a message names this supplier. */
export function supplierDisplayName(supplier: SupplierId): string {
  return ADAPTERS[supplier].displayName
}

/** Whether this supplier bills an account we hold. Its 402 is then our own
 * account refusing to spend, not some other company's billing problem. See
 * the adapter field. */
export function billsOurAccount(supplier: SupplierId): boolean {
  return ADAPTERS[supplier].readsBillingOrg === true
}

/** The host this supplier answers on with no address configured. */
export function supplierDefaultHostname(supplier: SupplierId): string {
  return ADAPTERS[supplier].defaultHostname
}

/** The provider options that ask this supplier to think. Undefined when we
 * have no shape for it, which is safer than guessing at a key. */
export function thinkingOptionsFor(
  supplier: SupplierId,
  o: { scaledBudget?: number; level?: string; hasTools?: boolean },
): Record<string, unknown> | undefined {
  return ADAPTERS[supplier].thinkingOptions?.(o)
}

/** The message option that marks a cacheable prefix for this supplier, or
 * undefined where it caches on its own. */
export function cacheBreakpointOptionFor(
  supplier: SupplierId,
): Record<string, unknown> | undefined {
  return ADAPTERS[supplier].cacheBreakpointOption
}

/** Whether models this supplier serves need an explicit cache breakpoint.
 * A reseller answers false; ask the maker's entry instead. */
export function needsExplicitCacheBreakpoint(supplier: SupplierId): boolean {
  return ADAPTERS[supplier].needsExplicitCacheBreakpoint
}

/** Whether an embedding call to this supplier reads an address setting at
 * all. False means its own default is the only address it has ever used. */
export function embeddingReadsBaseUrl(supplier: SupplierId): boolean {
  return ADAPTERS[supplier].embeddingReadsBaseUrl
}

/** Whether a supplier reports cache-write tokens at all. Lets a
 * reader tell a measured zero from an unmeasured one; the cost path treats
 * both the same on purpose. */
export function reportsCacheWriteMetric(supplier: SupplierId): boolean {
  return ADAPTERS[supplier].reportsCacheWriteMetric
}

/** Test-only. Drops every built client so the next call reads the current
 * settings. Matches the deprecation-warning resets these modules already
 * expose for the same reason. */
export function __resetModelClients(): void {
  cache.clear()
}
