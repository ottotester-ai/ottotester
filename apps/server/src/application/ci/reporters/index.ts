/**
 * Terminal-run reporter registry.
 *
 * Pattern mirrors `application/notifications/transports/` (ADR 0012):
 *
 *   - `Map<name, Reporter>` keyed by the same stable string used in
 *     `onRunTerminal`'s dispatch table.
 *   - Registration is explicit (`registerReporter`) rather than an
 *     import-side-effect; `registerDefaultReporters()` is called once
 *     at boot. Tests can swap reporters via `registerReporter` after
 *     `_resetRegistryForTests()`.
 *   - Two reporters today: `issueTracker` (existing surface, extended
 *     to CI/in-app runs) and `checkRun` (GitHub Check Run).
 *   - Future reporters (GitLab, Azure DevOps) add a new file + a new
 *     `registerReporter` call here. `onRunTerminal` does not change.
 *
 * Dispatch discipline: `onRunTerminal` is responsible for reading the
 * template flags and deciding WHICH reporters to invoke. The reporters
 * themselves receive a pre-filtered payload and act without re-reading
 * the template.
 */
import type { Reporter } from './types.js'
import { issueTrackerReporter } from './issueTrackerReporter.js'
import { checkRunReporter } from './checkRunReporter.js'

export type { Reporter }
export type { ReporterPayload, ReporterStartPayload } from './types.js'

// Registry keyed by reporter name.
const registry = new Map<string, Reporter>()

/** Register a single reporter. Overwrites any prior registration with
 * the same name (expected in tests; in production populated once at
 * boot). */
export function registerReporter(reporter: Reporter): void {
  registry.set(reporter.name, reporter)
}

/** Look up a reporter by name. Returns undefined if not registered. */
export function getReporter(name: string): Reporter | undefined {
  return registry.get(name)
}

/** Populate the registry with the project's default reporters. Boot
 * calls this once. Safe to call multiple times — re-registers the
 * same instances. */
export function registerDefaultReporters(): void {
  registerReporter(issueTrackerReporter)
  registerReporter(checkRunReporter)
}

/** Test-only: clear the registry so a test can pin its own reporters
 * deterministically. Production callers should never use this. */
export function _resetRegistryForTests(): void {
  registry.clear()
}
