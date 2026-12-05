/**
 * Fixes for the ways one supplier treats a request differently from the
 * others (ADR 0047).
 *
 * **The shape.** Each fix is one AI SDK middleware with a name that says what
 * it handles. A supplier's adapter entry lists the fixes it needs in its
 * `fixes` slot, and `chatModel` wraps that supplier's chat model with them.
 * Agents never see a fix: they ask for what they need, and the adapter
 * decides how it is sent.
 *
 * **The rules a fix keeps.** It reacts to what the supplier sent back, never
 * to a list of model names. It sends a changed request at most once, inside
 * the original call's time limit and cancel signal, which it gets for free:
 * the resend goes through the same call, so it carries the same signal. Each
 * time it acts it writes one fixed line to the run log and one event on the
 * trace, with no reply text.
 *
 * **Why a file of its own.** The adapter table in `modelClients.ts` says what
 * each supplier IS (its key, its address, how it bills). These fixes are
 * about what a supplier gets WRONG, and they will grow one by one. Kept
 * apart, each one stays small and has its own tests.
 *
 * **Layer.** `infrastructure/llm/`, beside the adapters it plugs into. It
 * knows nothing about runs: the run log reaches it through
 * {@link inSupplierFixScope}, the same way request ids reach the gate.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { trace as otelTrace } from '@opentelemetry/api'
import { APICallError, type LanguageModelMiddleware } from 'ai'

/**
 * The supplier's own error code, from wherever the SDK put the body: the
 * parsed `data` or the raw response text. Only a text code counts. Some
 * suppliers put the HTTP status there as a number, which says nothing the
 * status does not already say.
 */
export function errorCodeOf(err: APICallError): string | undefined {
  const fromData = (err.data as { error?: { code?: unknown } } | undefined)?.error?.code
  if (typeof fromData === 'string' && fromData) return fromData
  if (!err.responseBody) return undefined
  try {
    const code = (JSON.parse(err.responseBody) as { error?: { code?: unknown } } | null)?.error?.code
    return typeof code === 'string' && code ? code : undefined
  } catch {
    return undefined
  }
}

/** What a call hands its fixes: somewhere to say what they did, and a
 * note of which fixes already acted on it. */
interface SupplierFixScope {
  log?: (message: string) => void
  /** @internal Set by the fixes. The SDK retries a failed request from
   * outside the middleware, so a fix that acted once must remember it for
   * the rest of the call rather than act again on each retry. */
  acted?: Set<string>
}

const store = new AsyncLocalStorage<SupplierFixScope>()

/**
 * Run `fn` with `scope` visible to every fix that acts inside it.
 *
 * Why `AsyncLocalStorage`: a built client is cached and shared by every call
 * for its supplier, so its middleware cannot hold one call's logger. The
 * store follows the awaits of one `callLlm` and nothing else, as the request
 * id store in `callIds.ts` does.
 */
export function inSupplierFixScope<T>(scope: SupplierFixScope, fn: () => Promise<T>): Promise<T> {
  return store.run(scope, fn)
}

/** Say that a fix acted: one fixed line in the run log, one trace event. */
function reportFix(fix: string, supplier: string, model: string): void {
  store.getStore()?.log?.(`[supplier fix] ${fix}: ${supplier} refused a forced tool call for ${model}; sent once more without forcing.`)
  otelTrace.getActiveSpan()?.addEvent('supplierFix', { fix, supplier, model })
}

/**
 * "Forcing refused": a supplier refuses a call that forces the model to
 * answer through a tool, and the call is sent once more without forcing.
 *
 * What the supplier does: Claude Sonnet 5.5 through the aggregator answers a 400
 * to any tool choice other than `auto`, both `required` and a named tool,
 * while the same request with `auto` works. Found when a dev run lost its
 * plan grade. The aggregator's body carries no code of its own for this (its
 * `code` is the number 400), only the maker's text, which names the
 * `tool_choice` field. Our gateway answers the same refusal with its code
 * `request_not_accepted`. Each adapter entry passes its own test in
 * `refused`, so no supplier's name is spelled out here.
 *
 * What the fix does: the same request with the choice `auto`, the same
 * single tool, and one added system line asking for the answer through that
 * tool. With one tool in the list, that is the call the caller wanted. The
 * SDK still holds the caller's `required`, so a prose reply to the resend
 * fails the call exactly as a prose reply to a forced call would.
 *
 * Not resent: a call that did not force a tool, a refusal that fails
 * `refused`, any status but 400, or a call already canceled or timed out.
 * The resend's own error, if any, is what the caller sees.
 */
export function forcingRefused(opts: {
  supplier: string
  refused: (err: APICallError) => boolean
}): LanguageModelMiddleware {
  return {
    wrapGenerate: async ({ doGenerate, params, model }) => {
      // Already resent once in this call: an SDK retry (after a 429 or 500
      // on the resend) goes straight out unforced, rather than being
      // refused and resent again.
      const scope = store.getStore()
      if (scope?.acted?.has(FORCING_REFUSED) && isForced(params.toolChoice)) {
        return await model.doGenerate(unforced(params))
      }
      try {
        return await doGenerate()
      } catch (err) {
        if (
          !isForced(params.toolChoice) ||
          params.abortSignal?.aborted ||
          !APICallError.isInstance(err) ||
          err.statusCode !== 400 ||
          !opts.refused(err)
        ) throw err
        if (scope) (scope.acted ??= new Set()).add(FORCING_REFUSED)
        reportFix(FORCING_REFUSED, opts.supplier, model.modelId)
        return await model.doGenerate(unforced(params))
      }
    },
  }
}

const FORCING_REFUSED = 'forcing refused'

type CallOptions = Parameters<NonNullable<LanguageModelMiddleware['wrapGenerate']>>[0]['params']

/** Whether a call forces a tool: `required` or a named tool. */
function isForced(choice: CallOptions['toolChoice']): boolean {
  return choice !== undefined && choice.type !== 'auto' && choice.type !== 'none'
}

/** The same call with the choice `auto` and one system line asking for the
 * answer through the forced tool. */
function unforced(params: CallOptions): CallOptions {
  const toolName = params.toolChoice?.type === 'tool'
    ? params.toolChoice.toolName
    : params.tools?.length === 1 ? params.tools[0]!.name : undefined
  const ask = toolName
    ? `Answer by calling the tool "${toolName}". Do not answer in prose.`
    : 'Answer by calling one of the tools. Do not answer in prose.'
  return { ...params, toolChoice: { type: 'auto' }, prompt: withSystemLine(params.prompt, ask) }
}

/** The prompt with one more system line after the leading system messages,
 * so the caller's system prompt (and its cache marker) stays first and
 * unchanged. */
function withSystemLine<P extends ReadonlyArray<{ role: string }>>(prompt: P, line: string): P {
  let at = 0
  while (at < prompt.length && prompt[at]!.role === 'system') at++
  return [...prompt.slice(0, at), { role: 'system', content: line }, ...prompt.slice(at)] as unknown as P
}
