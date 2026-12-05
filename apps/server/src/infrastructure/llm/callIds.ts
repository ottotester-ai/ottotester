/**
 * Our own id for each request to a supplier that can be asked later what a
 * call cost.
 *
 * When OttoTester gives up on a call (its time limit, an operator's cancel,
 * a dropped connection), it never reads the answer, so it never sees the
 * charge. A supplier that finishes and charges the call anyway can be asked
 * about it afterwards, but only by an id the caller chose: the supplier's own
 * id arrives with the answer, which is exactly what was lost.
 *
 * The id of the request that did answer is kept too, so the token count
 * check can later ask the supplier what it counted for that call.
 *
 * One id per REQUEST, not per `callLlm`. The SDK retries a failed request
 * with the same headers, and a supplier that refuses a repeated id would
 * refuse every retry. So the id is minted where each request is sent, in the
 * supplier's `fetch`, and this module carries the ids from there back to the
 * gate without threading a parameter through the SDK.
 *
 * Why `AsyncLocalStorage`: the built client is cached and shared by every
 * call for its supplier and organization, so its `fetch` cannot hold one
 * call's list. The store follows the awaits of one `callLlm`, retries and
 * their back-off timers included, and nothing else.
 *
 * Lives in `infrastructure/llm/` beside the gate: it is a request-level
 * mechanism and knows nothing about runs. Nothing owned per-request ids
 * before; the gate only had one id per run (`traceId`).
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'

/** The ids sent during one `callLlm`, minus those whose answer came back
 * with an error status. */
export class CallIdScope {
  private readonly unanswered = new Set<string>()

  /** @internal Used by {@link mintCallId}. */
  add(id: string): void {
    this.unanswered.add(id)
  }

  /** @internal Used by {@link markCallAnswered}. */
  remove(id: string): void {
    this.unanswered.delete(id)
  }

  /** Ids we never got a usable answer for, in the order they were sent. */
  unansweredIds(): string[] {
    return [...this.unanswered]
  }

  private lastOk: string | undefined

  /** @internal Used by {@link stampingCallIds}. */
  noteOk(id: string): void {
    this.lastOk = id
  }

  /**
   * The id of the last request that got a 200, which is the request whose
   * answer the call returned: a call is one request, retries aside, and a
   * retry follows a failure, so the last 200 is the one that answered. For
   * a later check of what the supplier counted for that call. Undefined
   * when no request got a 200, or the supplier takes no id of ours.
   */
  answeredId(): string | undefined {
    return this.lastOk
  }
}

const store = new AsyncLocalStorage<CallIdScope>()

/** Run `fn` with `scope` as the place ids are kept. */
export function inCallIdScope<T>(scope: CallIdScope, fn: () => Promise<T>): Promise<T> {
  return store.run(scope, fn)
}

/** A fresh id for one request, remembered in the current scope. Outside a
 * scope (a model check, a test) the id is still sent; nobody asks about it. */
export function mintCallId(): string {
  const id = randomUUID()
  store.getStore()?.add(id)
  return id
}

/** The request got an answer with an error status. Such an answer charges
 * nothing, so there is nothing to ask about later. A 200 is NOT marked: the
 * SDK can still fail after reading it, and then the charge is real and was
 * never recorded. */
export function markCallAnswered(id: string): void {
  store.getStore()?.remove(id)
}

/**
 * A `fetch` that stamps a fresh id on every request it sends.
 *
 * The id is minted only once the request is about to leave, after any
 * signing, so a failure before that point leaves no id to chase.
 */
export function stampingCallIds(
  headerName: string,
  inner: typeof globalThis.fetch,
): typeof globalThis.fetch {
  return async (input, init) => {
    const headers = new Headers(init?.headers)
    const id = mintCallId()
    headers.set(headerName, id)
    const response = await inner(input, { ...init, headers })
    if (response.status !== 200) markCallAnswered(id)
    else store.getStore()?.noteOk(id)
    return response
  }
}
