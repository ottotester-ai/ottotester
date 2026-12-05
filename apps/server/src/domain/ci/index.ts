/**
 * Umbrella barrel for the `ci/` domain group.
 *
 * Re-exports the CI sub-modules under namespaces so call sites can
 * write `import { integrations, webhookOutbox } from
 * '@server/domain/ci/index.js'` and reach each surface as
 * `integrations.<fn>` / `webhookOutbox.<fn>`.
 *
 * Sub-modules share function names — namespace re-exports keep each
 * surface intact. Existing call sites continue to import from each
 * sub-module's own barrel; the umbrella is opt-in.
 *
 * Established by the folder-consolidation refactor that collapsed
 * the `ciIntegrations/` + `ciWebhookOutbox/` siblings into this
 * umbrella.
 */

export * as integrations from './integrations/index.js'
export * as webhookOutbox from './webhookOutbox/index.js'
