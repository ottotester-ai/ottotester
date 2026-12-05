/**
 * The account's own price list, fetched from the gateway it buys through.
 *
 * **Why this is a third catalog rather than a replacement.** The other two
 * are public and know list prices, which is the right estimate for an
 * install paying a provider directly. This one is authenticated and knows
 * something neither can: what THIS account will actually be charged, for
 * the models its plan allows, with the markup already applied. An install
 * with an account wants both, because it may still call a provider on its
 * own key for some agents.
 *
 * **It is per-install, which no other source is.** The other two fetch
 * with no credential and are always applicable. This one needs the
 * install's account credential, so on the many installs that have no
 * account it is not a failure, it is not applicable, and the refresh path
 * says so in those words.
 *
 * **Nothing here logs the credential.** Not on success, not in an error,
 * not in a timeout message. The fetch failure text names the host and the
 * status and never the header, because a warning that pastes a key into a
 * log file has leaked it to everyone who can read logs.
 *
 * Layer: `infrastructure/`. It is an HTTP client for a catalog, sitting
 * beside the other two.
 */
import {
  accountScope,
  installAccount,
} from '@server/infrastructure/accounts/accountServiceConfig.js'
import { KeyRejectedError, type RefreshLog } from './rateCard.js'
// Type only, so the two files do not load each other.
import type { OffWords } from './sources.js'

/** How long the gateway gets. Matches the aggregator's budget: this runs
 * on a daily schedule with nothing waiting on it, and a hung fetch should
 * not hold the job open. */
const FETCH_TIMEOUT_MS = 15_000

/** The path, on whatever address the install is configured with. The
 * gateway serves the OpenAI-shaped models list here. */
const MODELS_PATH = '/models'

/**
 * Whether this install can fetch an account catalog at all.
 *
 * The account key and an address. `installAccount()` answers for the key,
 * so this only has to add the address.
 *
 * Deliberately NOT a separate on-off setting. The account credential IS
 * the configuration: an install that signed up during setup has one, and
 * one that did not has none. A second switch would let an operator hold an
 * account whose prices are ignored, with nothing on any screen explaining
 * why their estimates disagree with their invoice.
 *
 * **Both scopes, and the same key.** Under `ACCOUNT_SCOPE=organization`
 * each organization's calls are billed through a signed note naming it,
 * and the install key never answers for an organization. There it belongs
 * to the server's own OttoCloud account, which is exactly what this
 * catalog needs: the catalog is install-wide, so the list and prices it
 * holds are that one account's, shown to everyone as estimates. Customer
 * calls still carry their notes (`signingFetchFor` in `modelClients.ts`),
 * so on such a server this key reads the list and never pays for a
 * customer's work.
 *
 * This was once install scope only, for fear that a key left in a hosted
 * server's environment would publish one organization's prices as
 * everyone's. That assumed the key was a customer's. On a hosted server it
 * is set on purpose, for the server, so the list it returns is the one the
 * catalog should show.
 */
export function accountCatalogEnabled(baseUrl: string | undefined): boolean {
  return installAccount() !== null && Boolean(baseUrl)
}

/**
 * What the price list job says while `accountCatalogEnabled` is false. The
 * scope only changes the words: either way the job turns on once the
 * install key and the gateway address are both set, but on a hosted server
 * that key is the server's own, and an operator reading "connected" could
 * take it to mean a customer's.
 */
export function accountCatalogWhenOff(): OffWords {
  if (accountScope() !== 'install') {
    return {
      reason: "Off until this server has its own OttoCloud key and OttoCloud's address. Each organization's AI calls are billed to its own account either way.",
      turnsOnWhen: 'It turns on by itself once both are set and the server restarts.',
    }
  }
  return {
    reason: 'Off until this install is connected to OttoCloud.',
    turnsOnWhen: 'It turns on by itself once this install is connected and the server restarts.',
  }
}

/**
 * A safe description of a failure, built without touching the exception's
 * text.
 *
 * The exception's message is the leak. Node's own `fetch` puts the whole
 * header value into the error when a credential cannot go in a header: a
 * key with a newline in it produces `Headers.append: "Bearer sk-…" is an
 * invalid header value`, reproduced on Node 22. That string was being
 * copied into our error and logged verbatim, which would have put the
 * credential in the log file of every install whose key had a stray
 * character in it.
 *
 * So nothing here reads `err.message`. The error's class and, for a
 * network failure, the operating system's code are enough to say what
 * happened, and neither can carry a secret: both are short enumerated
 * tokens rather than free text.
 *
 * Redacting the message by searching it for the credential was the
 * alternative and is weaker: an escaped or re-encoded copy would not
 * match the search and would pass through looking clean.
 */
export function safeFailure(err: unknown): string {
  if (!(err instanceof Error)) return 'an unknown failure'
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return 'the request timed out'

  // The discriminator, verified against Node 22 rather than assumed. A
  // request the runtime refused to BUILD throws with no `cause`, and that
  // is the one whose text quotes the header. A request that was built and
  // then failed on the wire throws with a `cause` describing the network.
  // So the absence of a cause is what marks the dangerous path.
  const cause = err.cause as { code?: unknown; message?: unknown } | undefined
  if (cause === undefined) {
    return 'the request could not be built (check the address and the credential)'
  }

  // Only an errno-shaped token is ever lifted out, never a whole message.
  // These are short enumerated names like ECONNREFUSED, and an allowlist
  // of that shape is far stronger than trying to redact a credential out
  // of free text, where an escaped copy would slip through.
  if (typeof cause.code === 'string' && ERRNO.test(cause.code)) return cause.code
  if (typeof cause.message === 'string') {
    const match = cause.message.match(ERRNO_IN_TEXT)
    if (match) return match[1]!
  }
  return 'the connection failed'
}

/** An errno name, e.g. `ECONNREFUSED`. */
const ERRNO = /^E[A-Z0-9_]{2,}$/
const ERRNO_IN_TEXT = /\b(E[A-Z0-9_]{2,})\b/

/** The address the models list lives at, or null when not configured. */
export function accountCatalogAddress(baseUrl: string | undefined): string | null {
  if (!baseUrl) return null
  return `${baseUrl.replace(/\/+$/, '')}${MODELS_PATH}`
}

/**
 * Fetch the account's model list.
 *
 * Throws on every failure, matching the other two sources: the runner owns
 * the warn-and-keep-existing-rates path, and a source that swallowed its
 * own errors would report a healthy refresh that fetched nothing.
 *
 * Callers must check {@link accountCatalogEnabled} first. This throws
 * rather than returning empty when there is no account, because an empty
 * payload and an absent account are two different outcomes the refresh
 * keeps apart, and returning one for the other would collapse them again.
 */
export async function fetchAccountCatalog(
  baseUrl: string | undefined,
  log: RefreshLog,
): Promise<unknown> {
  const account = installAccount()
  const url = accountCatalogAddress(baseUrl)
  if (!account || !url) {
    throw new Error('no OttoCloud account is configured on this install')
  }

  log('info', `fetching the account model list from ${url}`)

  let response: Response
  try {
    response = await fetch(url, {
      headers: {
        // The only place the credential appears. Never logged, never put
        // in an error message, never echoed back.
        Authorization: `Bearer ${account.credential}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
  } catch (err) {
    // The host and a safe reason, never the exception's own text.
    // The message never carries the exception's own text. See
    // `safeFailure` for what that text can contain.
    throw new Error(`could not reach ${url}: ${safeFailure(err)}`)
  }

  if (!response.ok) {
    // A 401 is worth naming plainly, because it is the one an operator can
    // fix: the key was rejected. Every other status reads as the gateway
    // having trouble.
    if (response.status === 401 || response.status === 403) {
      throw new KeyRejectedError(`${url}: the account credential was rejected`)
    }
    throw new Error(`${url}: the gateway answered ${response.status}`)
  }

  try {
    return await response.json()
  } catch (err) {
    // Same rule: a parse error quotes the body it choked on, and a body
    // is not ours to paste into a log either.
    throw new Error(`${url} answered with something that is not JSON`)
  }
}
