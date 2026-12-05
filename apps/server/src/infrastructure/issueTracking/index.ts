import type { IssueTrackingProvider } from './types.js'
import type { IssueTrackingProvider as ProviderEnum } from '@server/domain/applications/applicationRepository.js'
import { githubProvider } from './github.js'
import type { InboundIssueProvider, ProviderDescriptor } from './inbound.js'
import { jiraInboundProvider, jiraDescriptor } from './jira.js'
import { githubInboundProvider, githubDescriptor } from './githubInbound.js'

export type { IssueTrackingProvider as IIssueTrackingProvider, IssueResult } from './types.js'
// Re-export the inbound contract types so callers import them from the
// one provider barrel.
export type * from './inbound.js'

// ── Outbound: "file an issue when a test fails" (existing) ────────────────
const providers: Record<string, IssueTrackingProvider> = {
  github: githubProvider,
}

export function getProvider(name: ProviderEnum): IssueTrackingProvider {
  const provider = providers[name]
  if (!provider) throw new Error(`Unsupported issue tracking provider: ${name}`)
  return provider
}

// ── Inbound: read/discovery for requirement/defect import ─────────────────
// A SEPARATE registry from the outbound one above: inbound and outbound are
// independent capabilities, so a provider appears here only if it
// implements `InboundIssueProvider`. Today: Jira and GitHub Issues.
// Single registry so a provider and its descriptor can't drift out of
// sync as more inbound providers are added — one entry,
// both concerns.
export interface InboundRegistryEntry {
  provider: InboundIssueProvider
  descriptor: ProviderDescriptor
}

const inboundRegistry: Record<string, InboundRegistryEntry> = {
  jira: { provider: jiraInboundProvider, descriptor: jiraDescriptor },
  github: { provider: githubInboundProvider, descriptor: githubDescriptor },
}

/** The names a stored connection's `provider` may take. The connection model
 * checks against this list at save time instead of keeping its own copy, so
 * adding a registry entry is the whole change. */
export function inboundProviderNames(): string[] {
  return Object.keys(inboundRegistry)
}

/** Add a tracker to the registry, keyed by its descriptor's `provider`.
 * Returns a function that removes it again. Every tracker the product ships
 * is listed in the literal above; this exists so a test can plug in a fake
 * tracker and prove the shared import needs no edit to take a new one.
 * Refuses a name that is already registered, so it can't replace Jira. */
export function registerInboundProvider(entry: InboundRegistryEntry): () => void {
  const name = entry.descriptor.provider
  if (inboundRegistry[name]) throw new Error(`[issueTracking] provider already registered: ${name}`)
  inboundRegistry[name] = entry
  return () => {
    delete inboundRegistry[name]
  }
}

/** The inbound read/discovery provider for a tracker, or `undefined` when
 * the provider has no inbound capability (routes gate on this rather than
 * throwing). */
export function getInboundProvider(name: string): InboundIssueProvider | undefined {
  return inboundRegistry[name]?.provider
}

/** A provider's descriptor (name, logo, nouns, filter language, credential
 * schema, capabilities, classificationScheme, pagination) — read by
 * routes/UI so neither branches on provider name. */
export function getProviderDescriptor(name: string): ProviderDescriptor | undefined {
  return inboundRegistry[name]?.descriptor
}

/** Every inbound provider's descriptor — drives the connect UI's provider
 * picker + per-provider credential sub-form without the frontend hard-
 * coding any provider's fields. Today: just Jira. */
export function listInboundProviders(): ProviderDescriptor[] {
  return Object.values(inboundRegistry).map((e) => e.descriptor)
}
