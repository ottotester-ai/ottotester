/**
 * `FEATURE_KEYS` — the engine's catalog of gateable capabilities, trimmed
 * to the open engine.
 *
 * A feature is a binary capability the engine can gate: single sign-on, the
 * Slack integration, configurable run budgets. This file is the sole
 * code-side declaration of *what features exist*. It is deliberately just a
 * list: *which* features an org has is answered by the entitlement port —
 * every feature is on for a self-hoster (`openBacked`), and the hosted impl
 * reads the set from the account service and filters it against this catalog
 * (`remoteBacked`). Neither needs a name, a description, or a per-plan
 * default, so none live here any more — those were billing's, and billing
 * moved to OttoCloud.
 *
 * Adding a feature is a one-line change here plus a `requireFeature(<key>)`
 * at the route that creates the gated resource and at the runtime that uses
 * it. The keys stay greppable from every call site.
 *
 * Keys use a `<category>.<concept>` convention where the prefix disambiguates
 * (`integration.slack` vs a future `notification.slack`); standalone keys stay
 * short when there is no ambiguity (`sso`, `apiAccess`).
 */

/** Every feature key the engine knows how to gate. The literal members are
 * the load-bearing identity — {@link FeatureKey} derives from them, so a gate
 * call site is both greppable and compile-checked. */
export const FEATURE_KEYS = [
  'integration.slack', // Send run notifications and alerts to Slack channels.
  'integration.github', // Trigger runs from GitHub Actions and post status checks back to PRs.
  'integration.webhook', // Send run lifecycle events to arbitrary HTTP endpoints.
  'sso', // Single sign-on via SAML 2.0 / OIDC identity providers.
  'auditLogExport', // Export the full audit log to CSV or stream to a SIEM.
  'apiAccess', // Programmatic access via the public REST API + API tokens.
  'runBudgets.configure', // Tune per-agent iteration allocations (planner, generator, healer).
] as const

/** Compile-time union of every feature key. Derived from the array so adding
 * a key extends the union automatically. */
export type FeatureKey = (typeof FEATURE_KEYS)[number]
