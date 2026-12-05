/**
 * Per-org concurrent-run cap for the CI/CD trigger endpoint.
 *
 * Resolution chain:
 *   1. workspace → org (via workspaceRepo.getWorkspaceByIdActive)
 *   2. org → settings (via orgSettingsRepo.findByOrgId — read-only,
 *      no upsert side-effect on this hot path)
 *   3. `settings.maxConcurrentRuns` unset OR `<= 0` → no enforcement,
 *      return `{ ok: true }` without touching the runs collection.
 *   4. count currently-running runs across the org's workspaces
 *      (runRepo.countRunningByWorkspaces over listWorkspacesInOrg).
 *   5. `running >= cap` → 429 with `Retry-After`. Otherwise ok.
 *
 * Enforcement model: reject-with-429-plus-Retry-After, NOT a real
 * queue. The API token wrapper / GitHub Action absorbs retries
 * cleanly; building a queue is week-long infrastructure we explicitly
 * punted on. Matches the BrowserStack/Sauce "hard cap per plan"
 * pattern.
 *
 * **Cap is best-effort, not strict.** There's a race between the
 * `countDocuments` here and the `runRepo.create` the route runs
 * after the gate returns ok: N concurrent POSTs that arrive while
 * `running < cap` all observe the same count, all pass the gate,
 * and all create rows — overshooting the cap by up to N-1. For v1
 * this is intentional (a tight CI fleet that occasionally bursts
 * past the cap is preferable to either rejecting legitimate
 * requests or operating a real per-org distributed lock). If a
 * customer needs strict enforcement we'd add an atomic
 * insert-then-check pattern (insert the run as `queued`, count
 * `running+queued`, roll back the insert on overshoot) — call site
 * is the seam; gate's contract doesn't change. Documented here so
 * future readers don't assume the count is authoritative.
 *
 * Future: becomes the override slot under a Plan-layer
 * resolver — the lookup becomes "per-org override → plan default →
 * env → built-in" and only step 3's lookup changes.
 */
import * as runRepo from '@server/domain/testRuns/runRepository.js'
import * as workspaceRepo from '@server/domain/workspaces/workspaceRepository.js'
import * as orgSettingsRepo from '@server/domain/orgs/settings/orgSettingsRepository.js'

export type ConcurrencyResult =
  | { ok: true }
  | { ok: false; cap: number; running: number; retryAfterSeconds: number }

/** Default Retry-After value when the cap is hit. Long enough that
 * a tight retry loop doesn't hammer the server; short enough that
 * an operator-facing CI build doesn't appear stuck. The actual run
 * duration varies wildly, so this is a heuristic the caller can
 * adjust later if it proves consistently wrong. */
const DEFAULT_RETRY_AFTER_SECONDS = 30

export async function checkConcurrencyCap(
  workspaceId: string,
): Promise<ConcurrencyResult> {
  const ws = await workspaceRepo.getWorkspaceByIdActive(workspaceId)
  if (!ws?.orgId) {
    // Workspace not in an org (shouldn't happen any more), or
    // workspace missing — let the trigger continue and fail on its
    // own gates. Defense-in-depth, not the primary check.
    return { ok: true }
  }

  const settings = await orgSettingsRepo.findByOrgId(ws.orgId)
  const cap = settings?.maxConcurrentRuns
  if (typeof cap !== 'number' || cap <= 0) {
    // No per-org cap set (or set to a non-positive value). No
    // enforcement → no count query. Cheapest path stays cheap.
    return { ok: true }
  }

  const orgWorkspaces = await workspaceRepo.listWorkspacesInOrg(ws.orgId)
  const running = await runRepo.countRunningByWorkspaces(orgWorkspaces.map(w => w._id))
  if (running < cap) return { ok: true }

  return {
    ok: false,
    cap,
    running,
    retryAfterSeconds: DEFAULT_RETRY_AFTER_SECONDS,
  }
}
