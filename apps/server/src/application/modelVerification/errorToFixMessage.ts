/**
 * errorToFixMessage — turn an error class + target into the plain-
 * language fix string the catalog UI renders inline.
 *
 * Pure function. One mapper, two callers: the scheduled sweep persists
 * the fix message on the verification status row so the catalog can
 * render it directly; the per-row "Check now" route does the same.
 * Because it's pure, the same mapper is the natural payload generator
 * for any future push channel (PagerDuty / Opsgenie / email
 * distribution list) — operators see the same string the in-app
 * surface shows.
 *
 * Strings name the env var to check, not the SDK exception. Operators
 * can act on "Check OPENAI_API_KEY"; they can't act on "401
 * Unauthorized: Incorrect API key provided". The one exception is a
 * model picked on the Assignments page: no settings-file line set it, so
 * its message sends the admin back to that page instead.
 *
 * Plain-language sweep: no jargon (no "binding", "invalid", "schema",
 * "endpoint"). The brand surface in customer-facing prose is
 * `OttoTester`; this is a Global Admin (staff) surface and the brand
 * doesn't appear in the message body — it's the page header's job.
 */
import type {
  EmbeddingTarget,
  VerificationTarget,
} from './targets.js'
import type { ClassifiedError } from './errorClassifier.js'
import {
  knownSuppliers,
  supplierDisplayName,
  supplierDefaultHostname,
  type SupplierId,
} from '@server/infrastructure/llm/modelClients.js'

export interface FixMessageContext {
  target: VerificationTarget
  classification: ClassifiedError
  /** Embedding-only. Required when `classification.errorClass ===
   * 'dimMismatch'` — the vector length actually returned. */
  observedDimensions?: number
  /** The message is shown on the Assignments page itself, as a model
   * picked there is checked before it is saved. It then says only to pick
   * another model, since naming the page the admin is on is noise. */
  onAssignmentsPage?: boolean
}

/** Render an env-var fallback chain as a quoted phrase. Shows the
 * canonical name first; the catalog UI links operators to the right
 * env-var line in the deployment without ambiguity. */
function renderEnvChain(chain: readonly string[]): string {
  if (chain.length === 0) return '(no env var set)'
  if (chain.length === 1) return chain[0]
  // First name is the canonical; the rest are fallbacks. We list the
  // canonical and append the fallback as "(or <name>)" to keep the
  // sentence short.
  return `${chain[0]} (or ${chain.slice(1).join(' or ')})`
}

/** The label an operator reads inside a fix message. Comes from the
 * supplier's adapter entry, so a new supplier arrives with its own
 * capitalization and this file does not grow a case. An
 * unrecognized provider shows the raw value, which is still better than
 * nothing. */
function renderProvider(provider: string): string {
  return (knownSuppliers() as readonly string[]).includes(provider)
    ? supplierDisplayName(provider as SupplierId)
    : provider
}

/** Best-effort hostname extraction from a base URL env var's value.
 * Used in network-error messages so the operator sees "can't reach
 * api.openai.com" rather than only "can't reach the provider". */
function readHostnameFromEnv(chain: readonly string[]): string | null {
  for (const name of chain) {
    const v = process.env[name]?.trim()
    if (!v) continue
    try {
      return new URL(v).hostname
    } catch {
      // A malformed value in the canonical slot shouldn't mask a valid
      // fallback — keep walking the chain so the hostname reflects the
      // first parseable URL.
      continue
    }
  }
  return null
}

/** Where an admin picks agent models, as the screens name it. */
const ASSIGNMENTS_PAGE = 'Global Admin > AI Models > Assignments'

export function errorToFixMessage(ctx: FixMessageContext): string {
  const { target, classification } = ctx
  const providerLabel = renderProvider(target.provider)

  switch (classification.errorClass) {
    case 'auth': {
      const envPhrase = renderEnvChain(target.apiKeyEnvChain)
      return `Check ${envPhrase} — the current value was rejected by ${providerLabel}.`
    }

    case 'network': {
      const hostname =
        readHostnameFromEnv(target.baseUrlEnvChain) ??
        defaultHostnameFor(target.provider)
      const envPhrase = renderEnvChain(target.baseUrlEnvChain)
      return `Check ${envPhrase} — can't reach ${hostname} from this server.`
    }

    case 'modelNotFound': {
      if (target.kind === 'agent' && target.modelSource === 'app-settings') {
        return (
          `${providerLabel} doesn't offer "${target.model}", so the ${target.displayName.toLowerCase()} won't run. ` +
          (ctx.onAssignmentsPage ? 'Pick another model.' : `Pick another model under ${ASSIGNMENTS_PAGE}.`)
        )
      }
      const envPhrase = renderEnvChain(target.modelEnvChain)
      return (
        `Check ${envPhrase} against ${providerLabel}'s catalog — ` +
        `"${target.model}" is not a known model.`
      )
    }

    case 'quota': {
      return `${providerLabel} account is over its limit — check the ${providerLabel} dashboard.`
    }

    case 'dimMismatch': {
      // Only embedding targets carry expectedDimensions, but be
      // defensive: a future caller might mis-route.
      const expected =
        target.kind === 'embedding'
          ? (target as EmbeddingTarget).expectedDimensions
          : undefined
      const observed = ctx.observedDimensions
      if (expected === undefined || observed === undefined) {
        return (
          `The embedding model returned a different vector length than expected. ` +
          `Update EMBEDDING_DIMENSIONS to match the model, or pick a model that matches the current setting.`
        )
      }
      return (
        `The embedding model returned ${observed} dimensions; EMBEDDING_DIMENSIONS says ${expected}. ` +
        `Update one or the other so they match.`
      )
    }

    case 'unknown': {
      return `Provider returned: ${classification.rawMessage}`
    }
  }
}

/** The host a supplier answers on with no operator address set, so a
 * network error says which host could not be reached. From the adapter
 * entry. */
function defaultHostnameFor(provider: string): string {
  // A readable fallback, not an empty string: this lands inside "can't
  // reach X from this server", and an empty X reads as a broken message
  // rather than an unknown host.
  return (knownSuppliers() as readonly string[]).includes(provider)
    ? supplierDefaultHostname(provider as SupplierId)
    : 'the provider'
}
