/**
 * webhookTransport — the `Transport<WebhookOutboxRow>` impl registered
 * with the CI dispatcher. Mirrors the shape of `inApp` + `email`
 * transports for notifications: a thin object with `name` + `dispatch`
 * that the generic dispatcher calls per claimed row.
 *
 * All real work lives in `webhookDelivery.ts`; this file is the
 * registry-shaped adapter. Future provider-native transports
 * (`githubCheckRun`, `gitlabCommitStatus`, etc.) land alongside this
 * one under the same registry — they read provider-specific fields
 * off the row (e.g. integration's stored OAuth token) but reuse the
 * same outbox + dispatcher machinery.
 */
import type { WebhookOutboxRow } from '@server/db/models/WebhookOutbox.js'
import type { Transport } from '@server/application/outbox/index.js'
import { deliverWebhook } from './webhookDelivery.js'

export const webhookTransport: Transport<WebhookOutboxRow> = {
  name: 'webhook',
  dispatch: (row) => deliverWebhook(row),
}

// Phase B/C will register additional transports here (github / gitlab
// / azureDevops) — each as its own object alongside this one. The
// registry below is the channel-scoped Map; the generic dispatcher
// resolves via `row.transport` lookup.
const registry = new Map<string, Transport<WebhookOutboxRow>>()

export function registerTransport(transport: Transport<WebhookOutboxRow>): void {
  registry.set(transport.name, transport)
}

export function getTransport(name: string): Transport<WebhookOutboxRow> | undefined {
  return registry.get(name)
}

export function registerDefaultCiTransports(): void {
  registerTransport(webhookTransport)
}

/** Test-only: clear the registry so a test can pin its own
 * transports. Production callers should never use this. */
export function _resetCiTransportsForTests(): void {
  registry.clear()
}
