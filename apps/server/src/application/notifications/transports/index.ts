/**
 * Transport registry (ADR 0012).
 *
 * One `Map<name, Transport>` keyed by the same string the outbox
 * row's `transport` field carries. The dispatcher loop reads via
 * `getTransport(row.transport)` and routes accordingly.
 *
 * Registration is explicit (`registerTransport`) rather than
 * import-side-effect — the boot wiring calls
 * `registerDefaultTransports()` once at startup. Tests can register
 * mocks via `registerTransport` after `_resetRegistryForTests()` to
 * pin behavior without monkey-patching modules.
 */
import type { NotificationTransport } from '@server/db/models/NotificationOutbox.js'
import type { Transport, DispatchOutcome } from './types.js'
import { inAppTransport } from './inApp.js'
import { emailTransport } from './email.js'

export type { Transport, DispatchOutcome }

// Registry keyed by string. The generic Transport.name is `string`
// (channel-agnostic); the notification-side narrowing happens at the
// `getTransport` call below where we accept the typed
// `NotificationTransport` enum and return the channel-typed
// Transport. Storing under string avoids fighting the generic alias
// at the Map key while preserving the narrowed lookup contract.
const registry = new Map<string, Transport>()

/** Register a single transport. Overwrites any prior registration
 * with the same name (useful in tests; in production the registry
 * is populated once at boot). */
export function registerTransport(transport: Transport): void {
  registry.set(transport.name, transport)
}

/** Look up a transport by name. Returns undefined if not registered
 * — the dispatcher treats that as a transient failure (the
 * registration may complete on the next boot) and schedules a retry. */
export function getTransport(name: NotificationTransport): Transport | undefined {
  return registry.get(name)
}

/** Populate the registry with the project's default transports. Boot
 * calls this once. Safe to call multiple times — re-registers the
 * same instances. */
export function registerDefaultTransports(): void {
  registerTransport(inAppTransport)
  registerTransport(emailTransport)
}

/** Test-only: clear the registry so a test can pin its own transports
 * deterministically. Production callers should never use this. */
export function _resetRegistryForTests(): void {
  registry.clear()
}
