/**
 * The one call the engine makes to the account service.
 *
 * `GET /v1/account/spending`, which answers whether an account may spend
 * and what is left. The credential goes in an `Authorization` header and
 * the service works out the account from it. Nothing else goes at all.
 *
 * **Nothing else is not a style choice.** ADR 0031 forbids sending anything
 * that identifies a tenant of an install we do not operate, and the service
 * refuses a request carrying a body or a query string without reading it.
 * So there is no org id here, no workspace id, no application name, no
 * target URL, no prompt text and no file path. A future caller wanting to
 * "just add" one of those has to come through this file and read this.
 *
 * **This file decides nothing.** It reports what happened and the caller
 * decides what it means. That split matters because the interesting
 * decision, what to do when the answer does not arrive, belongs with the
 * policy in `application/entitlement/` and not with an HTTP call.
 */
import { accountServiceTimeoutMs, type AccountKey } from './accountServiceConfig.js'

/**
 * What came back, as three outcomes rather than a value and an exception.
 *
 * `refused` is separated from `unreachable` because they need different
 * things from a person even though the run decision is the same. A refused
 * credential is somebody's typo or a rotation that did not finish; an
 * unreachable service is an outage. Collapsing them would leave an operator
 * reading "could not reach the account service" while the network was fine.
 */
import { signNote } from '@server/infrastructure/auth/deploymentNote.js'

export type SpendingOutcome =
  | { kind: 'answered'; maySpend: boolean; balanceCents: number; reason?: string }
  | { kind: 'refused' }
  | { kind: 'unreachable'; because: string }

interface SpendingBody {
  maySpend?: unknown
  balanceCents?: unknown
  reason?: unknown
}

/**
 * Ask whether this account may spend.
 *
 * Never throws. Every failure is an outcome, because the caller has a
 * policy for each and an exception would make "the service is down" look
 * like a bug in the engine.
 */
export async function askMaySpend(
  serviceUrl: string,
  account: AccountKey,
): Promise<SpendingOutcome> {
  const base = serviceUrl.replace(/\/+$/, '')
  const url = `${base}/v1/account/spending`
  const controller = new AbortController()
  // Read per call rather than once at module load, so a test can change it
  // and so an operator's edit takes effect on a restart rather than never.
  const timeoutMs = accountServiceTimeoutMs()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        // The credential authenticates and never appears anywhere else.
        // Not in a log line, not in a URL, not in an error message.
        authorization: `Bearer ${account.credential}`,
        accept: 'application/json',
      },
      signal: controller.signal,
    })

    if (res.status === 401) return { kind: 'refused' }
    if (!res.ok) return { kind: 'unreachable', because: `status ${res.status}` }

    // A web page rather than an answer. The account service serves its own
    // browser app from the same process, so a catch-all route that is
    // mounted before the API, or ordered wrongly against it, answers this
    // call with HTML and a 200. Parsing that throws somewhere generic about
    // an unexpected `<`, which reads as their deployment being broken when
    // the actual fault is route order. Naming it costs one header read and
    // saves somebody a long look in the wrong place.
    const contentType = res.headers?.get?.('content-type') ?? ''
    if (contentType && !contentType.includes('json')) {
      return {
        kind: 'unreachable',
        because: `answered with ${contentType.split(';')[0]} instead of JSON, which usually means a web page is being served where the API should be`,
      }
    }

    const body = (await res.json()) as SpendingBody
    if (typeof body.maySpend !== 'boolean' || typeof body.balanceCents !== 'number') {
      // A 200 we cannot read is not an answer. Treating a malformed body as
      // "may spend" would turn a deploy mistake on their side into free
      // inference; treating it as "may not" would refuse every run over a
      // typo in a JSON key.
      return { kind: 'unreachable', because: 'unreadable answer' }
    }
    return {
      kind: 'answered',
      maySpend: body.maySpend,
      balanceCents: body.balanceCents,
      ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
    }
  } catch (err) {
    const because =
      err instanceof Error && err.name === 'AbortError'
        ? `no answer within ${timeoutMs}ms`
        : err instanceof Error
          ? err.message
          : String(err)
    return { kind: 'unreachable', because }
  } finally {
    clearTimeout(timer)
  }
}

/** Test-only: the default, so a test can assert it rather than restating
 * the number and drifting from it. */
export const DEFAULT_TIMEOUT_MS_FOR_TESTS = 3_000

/**
 * Ask what an organization's billing looks like, on a deployment that signs.
 *
 * **Why this is not `askMaySpend`.** That one authenticates with a stored
 * credential belonging to an account, and this design deliberately stores
 * none: the whole point of the note is that no per-customer secret exists on
 * this side. So the question has to be asked the same way an AI call is, with
 * a signed note naming the organization, and the far side resolves it to the
 * account through its own link.
 *
 * An earlier version of the gate asked through the stored-pair resolver and
 * would have answered "no billing" for every hosted customer including the
 * paying ones, because the pair it looked for is never written.
 *
 * Never throws. Every failure is an outcome, because the caller is a screen
 * choosing what to render and an exception would leave it nothing to show.
 * An install that cannot sign gets `unreachable` rather than a guess.
 */
/** The six-cap limits block the entitlements endpoint serves. Each cap is
 * `number | null`, where `null` means the dimension is unbounded. */
export interface OrgEntitlementsLimits {
  maxApplications: number | null
  maxWorkspaces: number | null
  maxUserAccounts: number | null
  maxMonthlyRuns: number | null
  maxMonthlyAgentCostCents: number | null
  maxTestScripts: number | null
}

/** The `/entitlements` body: the six caps, the plan's
 * feature strings (opaque — the engine filters to its own catalog), and the
 * per-agent model defaults (opaque). Same body the account-addressed
 * endpoint returns. */
export interface OrgEntitlementsBody {
  limits: OrgEntitlementsLimits
  features: string[]
  agentModels: Record<string, unknown> | null
}

/** Outcome of an org-addressed entitlements read. `answered` carries the
 * parsed body; `refused` is a bad / cross-org note (401); `unreachable` is
 * an outage, a timeout, an unreadable body, or any other non-answer. */
export type OrgEntitlementsOutcome =
  | { kind: 'answered'; body: OrgEntitlementsBody }
  | { kind: 'refused' }
  | { kind: 'unreachable'; because: string }

/** Read a hosted org's entitlements over the deployment-note door.
 * Mirror of `askBillingState`, one endpoint over: it signs
 * a note for `orgId` and reads `GET /v1/organizations/:orgId/entitlements`.
 * The caller (`remoteBacked.effectiveFor`) turns a non-`answered` outcome
 * into a thrown `EntitlementsUnreachable`, which `requireCapacity` fails
 * open on and the feature gate treats as retryable. */
export async function askOrgEntitlements(
  serviceUrl: string,
  orgId: string,
): Promise<OrgEntitlementsOutcome> {
  const note = await signNote('call', { orgId }).catch(() => null)
  if (note === null) {
    return { kind: 'unreachable', because: 'this install cannot sign a request' }
  }

  const base = serviceUrl.replace(/\/+$/, '')
  const url = `${base}/v1/organizations/${encodeURIComponent(orgId)}/entitlements`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), accountServiceTimeoutMs())

  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${note}`, accept: 'application/json' },
      signal: controller.signal,
    })

    // 401/403: a bad / missing / cross-org note. Everything else non-2xx
    // (incl. a 500 for a dangling link) is an outage from the engine's seat.
    if (res.status === 401 || res.status === 403) return { kind: 'refused' }
    if (!res.ok) return { kind: 'unreachable', because: `status ${res.status}` }

    const body = (await res.json()) as OrgEntitlementsBody
    // Validate the full cap shape, not just that `limits` is an object: a
    // 200 with a missing or non-numeric cap would map to `undefined`, which
    // slips past every `!== null` enforcement check and silently disables the
    // cap. Each of the six caps must be a non-negative integer or `null`.
    const capOk = (v: unknown): boolean =>
      v === null || (typeof v === 'number' && Number.isInteger(v) && v >= 0)
    const CAP_KEYS: (keyof OrgEntitlementsLimits)[] = [
      'maxApplications',
      'maxWorkspaces',
      'maxUserAccounts',
      'maxMonthlyRuns',
      'maxMonthlyAgentCostCents',
      'maxTestScripts',
    ]
    if (
      body == null ||
      typeof body !== 'object' ||
      body.limits == null ||
      typeof body.limits !== 'object' ||
      !CAP_KEYS.every((k) => capOk(body.limits[k])) ||
      !Array.isArray(body.features) ||
      !(body.agentModels === null || typeof body.agentModels === 'object')
    ) {
      return { kind: 'unreachable', because: 'the answer was not the shape we expect' }
    }
    return { kind: 'answered', body }
  } catch {
    return { kind: 'unreachable', because: 'the account service could not be reached' }
  } finally {
    clearTimeout(timer)
  }
}

export async function askBillingState(
  serviceUrl: string,
  orgId: string,
): Promise<SpendingOutcome> {
  const note = await signNote('call', { orgId }).catch(() => null)
  if (note === null) {
    // No signing key, or a key that will not load. Either way we cannot ask,
    // and must not pretend the answer is "nothing set up": that is the one
    // wrong answer that sends a paying customer to pay again.
    return { kind: 'unreachable', because: 'this install cannot sign a request' }
  }

  const base = serviceUrl.replace(/\/+$/, '')
  const url = `${base}/v1/organizations/${encodeURIComponent(orgId)}/billing`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), accountServiceTimeoutMs())

  try {
    const res = await fetch(url, {
      method: 'GET',
      // The note authenticates. It is a credential while it is valid, so it
      // is never logged, never put in an error, and never in the URL.
      headers: { authorization: `Bearer ${note}`, accept: 'application/json' },
      signal: controller.signal,
    })

    if (res.status === 401 || res.status === 403) return { kind: 'refused' }
    if (!res.ok) return { kind: 'unreachable', because: `status ${res.status}` }

    const body = (await res.json()) as SpendingBody
    if (typeof body?.maySpend !== 'boolean') {
      return { kind: 'unreachable', because: 'the answer was not the shape we expect' }
    }
    return {
      kind: 'answered',
      maySpend: body.maySpend,
      balanceCents: typeof body.balanceCents === 'number' ? body.balanceCents : 0,
      ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
    }
  } catch {
    // The reason is deliberately vague: an exception here can carry a URL or
    // a header, and the caller only needs to know it could not ask.
    return { kind: 'unreachable', because: 'the account service could not be reached' }
  } finally {
    clearTimeout(timer)
  }
}
