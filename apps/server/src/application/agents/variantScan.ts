/**
 * Rescanning a saved variant: run the scanner on its address, save what it
 * found, fill the app's empty context fields, and count the spend. One
 * body for the two ways to ask: the screen's rescan, which waits for the
 * scan and answers with its result, and a background rescan, which answers
 * at once with a scan id and is read later (a coding agent's
 * `rescan_variant`).
 *
 * Lives beside the scanner because it runs the scanner for a variant and
 * keeps its output; it was the rescan route's body. Only one scan of a
 * variant runs at a time, from either way of asking: each claims the
 * variant's `scanJob` first, in an update that matches only when no scan is
 * running. A screen rescan that finds one running joins it, waits for it,
 * and answers with its result, so the screen gets the reply it always got.
 *
 * The state is saved on the variant rather than kept in a job queue, the
 * way a run's is saved on the run: the work runs in this process, and a
 * scan a restart interrupted is marked failed at startup
 * (`reapInterruptedVariantScans`), as runs are. A stored failure is one of
 * the fixed messages below, never a raw error, since a variant's GET returns
 * the whole document.
 */
import { randomUUID } from 'node:crypto'
import * as variantRepo from '@server/domain/variants/variantRepository.js'
import type { IScanResult, IVariant } from '@server/domain/variants/variantRepository.js'
import { getOrgIdForWorkspace } from '@server/domain/workspaces/workspaceRepository.js'
import { autoPromoteAppContextToApplication } from '@server/domain/applications/applicationContextPromote.js'
import { billingFor, type CallBilling } from '@server/infrastructure/llm/index.js'
import { SsrfBlockedError } from '@server/infrastructure/urlFetch/index.js'
import { entitlement } from '@server/application/entitlement/index.js'
import { scanTimeLimitMs, scanVariantUrl } from './scanner.js'
import { TokenTracker } from './tokenTracker.js'

/** The messages a scan's failure is stored and answered with. */
export const SCAN_FAILURE = {
  /** The scanner refused the address (the cloud metadata addresses, which
   * hand out the server's own credentials). The address isn't echoed. */
  refusedAddress: "OttoTester can't scan that address.",
  failed: 'The scan failed. Try again, or rescan from the variant\'s page.',
  serverRestarted: 'The scan stopped because the server restarted. Start it again.',
  /** A request waiting on another scan gave up: that scan ran past the
   * longest a scan can take, so it is stuck. Worded as the waiting rescan
   * route words its other failures. */
  tooLong: 'Rescan failed: the scan took too long.',
  /** A request waiting on a scan found it gone: it ended and two more
   * scans started before the request looked. Its outcome isn't kept that
   * long, so the request says so rather than guess. */
  replaced: 'Rescan failed: newer scans replaced this one before its result could be read. Rescan again.',
} as const

/** Roll a finished scan's LLM spend into the workspace org's `OrgUsage`.
 * Shared by the scan of an address not saved yet (`POST
 * /variants/scan`) and every rescan: both create a `TokenTracker`, hand
 * its sink into `scanVariantUrl`, and call this after the scan to
 * summarize and account the spend under the `'scanner'` source.
 *
 * Fully best-effort: an accounting failure must NEVER fail a
 * scan. `recordOutOfRunSpend` already swallows its own errors, but the
 * workspace→org lookup here could throw too, so the whole body is wrapped.
 * A workspace with no org (dev / self-host) simply skips accounting. */
export async function accountScanUsage(
  workspaceId: string,
  tracker: TokenTracker,
  /** Stable id of the user who started the scan, so the scan's
   * LLM cost attributes to them. Absent for any caller with no user. */
  userId?: string,
): Promise<void> {
  try {
    const orgId = await getOrgIdForWorkspace(workspaceId)
    if (!orgId) return
    await entitlement().recordOutOfRunSpend({
      orgId,
      source: 'scanner',
      tokenTracker: tracker,
      userId,
      log: (level, msg) => console[level === 'info' ? 'log' : level](msg),
    })
  } catch (err) {
    console.warn(
      `[variantScan] failed to account scan usage for workspace ${workspaceId}:`,
      err instanceof Error ? err.message : err,
    )
  }
}

/** Pre-flight AI-credit gate for a scan. A scan is out-of-run
 * LLM spend, so it is refused when the org is out of AI credits, the same
 * gate authoring run admission uses. Dark-launched behind
 * `CREDITS_ENABLED` inside `requireCredits` (a no-op when off). A workspace
 * with no org (dev / self-host) is admitted. Throws `PlanError(402)` on
 * refusal; the routes map it to a 402. Not best-effort: a refusal must stop
 * the scan, so callers run it before anything starts. */
export async function requireScanCredits(workspaceId: string): Promise<void> {
  const orgId = await getOrgIdForWorkspace(workspaceId)
  if (!orgId) return
  await entitlement().requireCredits(orgId)
}

/** Who pays for a scan's model calls: the workspace's organization, by the
 * shared rule in `billingFor`. Throws on a server that signs notes when no
 * organization is found, rather than charging the server for a customer's
 * scan. */
export async function scanBilling(workspaceId: string): Promise<CallBilling> {
  return billingFor(await getOrgIdForWorkspace(workspaceId))
}

/** What a rescan needs to know about the variant. */
type ScannedVariant = Pick<IVariant, '_id' | 'baseUrl' | 'applicationId'>

/** The rescan itself: scan the variant's address, count the spend, save
 * the result on the variant, and fill the parent app's context fields
 * that are still empty (manual edits on the app always win). `jobId` is
 * the claim this scan holds: the result is saved, and the app's fields
 * filled, only while it still does, so a scan that lost its claim can't
 * overwrite a newer one. Throws what the scanner throws. */
export async function rescanVariant(
  variant: ScannedVariant,
  workspaceId: string,
  jobId: string,
  userId?: string,
): Promise<IScanResult> {
  const orgAgentModels = await entitlement().allowedModelsForWorkspace(workspaceId)
  const tracker = new TokenTracker()
  const result = await scanVariantUrl(variant.baseUrl, {
    billing: await scanBilling(workspaceId),
    variantId: variant._id,
    applicationId: variant.applicationId,
    orgAgentModels,
    usageSink: tracker.asUsageSink(),
  })
  await accountScanUsage(workspaceId, tracker, userId)
  const saved = await variantRepo.saveScanResult(variant._id, workspaceId, jobId, result)
  if (!saved) {
    console.warn(`[variantScan] scan ${jobId} of variant ${variant._id} lost its claim before it finished; its result was not saved`)
    return result
  }
  await autoPromoteAppContextToApplication(variant.applicationId, {
    applicationSummary: result.applicationSummary,
    applicationDomain: result.applicationDomain,
    applicationUsageContext: result.applicationUsageContext,
  })
  return result
}

/** Run a scan this caller claimed, and record how it ended on the job.
 * Never throws: a failure comes back with its fixed message and the
 * original error, which the screen's own rescan still answers with. */
async function runClaimedScan(
  variant: ScannedVariant | string,
  workspaceId: string,
  jobId: string,
  userId?: string,
): Promise<{ ok: true; result: IScanResult } | { ok: false; message: string; cause: unknown }> {
  const variantId = typeof variant === 'string' ? variant : variant._id
  try {
    // A background scan reads the variant once it holds the claim; the
    // screen's rescan has just read it.
    const target = typeof variant === 'string' ? await variantRepo.findOneByIdInWorkspace(variant, workspaceId) : variant
    if (!target) throw new Error('The variant is gone.')
    const result = await rescanVariant(target, workspaceId, jobId, userId)
    await variantRepo.finishScanJob(variantId, jobId, { state: 'done' })
    return { ok: true, result }
  } catch (cause) {
    const message = cause instanceof SsrfBlockedError ? SCAN_FAILURE.refusedAddress : SCAN_FAILURE.failed
    console.error('[variantScan] scan %s of variant %s failed:', jobId, variantId, cause)
    await variantRepo
      .finishScanJob(variantId, jobId, { state: 'failed', error: message })
      .catch(err => console.error(`[variantScan] could not record the failure of scan ${jobId}:`, err))
    return { ok: false, message, cause }
  }
}

/**
 * Start a rescan in the background and answer at once with its id. When a
 * scan of the variant is already running, nothing starts and that scan's id
 * comes back instead, with `alreadyRunning`. Null when the variant isn't in
 * the workspace. Check credits first (`requireScanCredits`).
 */
export async function startVariantRescan(
  workspaceId: string,
  variantId: string,
  userId?: string,
): Promise<{ scanId: string; alreadyRunning: boolean } | null> {
  const claim = await variantRepo.startScanJob(variantId, workspaceId, { id: randomUUID(), startedBy: userId })
  if (!claim) return null
  if (!claim.started) return { scanId: claim.job.id, alreadyRunning: true }
  // The request has answered; the scan carries on in this process.
  void runClaimedScan(variantId, workspaceId, claim.job.id, userId)
  return { scanId: claim.job.id, alreadyRunning: false }
}

/** How often a joined request looks at the scan it waits on. */
const JOIN_POLL_MS = 1_000

/**
 * The screen's rescan: run a scan and answer with its result. When a scan
 * of the same variant is already running, wait for it instead and answer
 * with its result or its failure, so only one scan runs. The wait gives up
 * once that scan has run longer than any scan can (`scanTimeLimitMs`).
 *
 * Returns null when the variant isn't in the workspace. A failure of this
 * request's own scan is thrown, as the scanner threw it, so the route
 * answers it as it always has. A joined scan's failure comes back as a
 * status and its fixed message. Check credits first (`requireScanCredits`).
 */
export async function rescanAndWait(
  workspaceId: string,
  variant: ScannedVariant,
  userId?: string,
  opts: { pollMs?: number } = {},
): Promise<{ ok: true; result: IScanResult } | { ok: false; status: number; error: string } | null> {
  const variantId = variant._id
  const claim = await variantRepo.startScanJob(variantId, workspaceId, { id: randomUUID(), startedBy: userId })
  if (!claim) return null
  if (claim.started) {
    const own = await runClaimedScan(variant, workspaceId, claim.job.id, userId)
    if (own.ok) return own
    throw own.cause
  }

  const joined = claim.job
  const giveUpAt = new Date(joined.startedAt).getTime() + scanTimeLimitMs()
  const pollMs = opts.pollMs ?? JOIN_POLL_MS
  for (;;) {
    const state = await variantRepo.findScanState(variantId, workspaceId)
    if (state === null) return null
    // The joined scan is the latest, or, when a retry started after it
    // ended, the one before. Its own outcome either way, never a newer
    // scan's: a retry after a failure must not turn that failure into the
    // older saved scan's success.
    const job = [state.scanJob, state.previousScanJob].find(j => j?.id === joined.id)
    if (!job) return { ok: false, status: 500, error: SCAN_FAILURE.replaced }
    if (job.state === 'failed') {
      const error = job.error ?? SCAN_FAILURE.failed
      return { ok: false, status: error === SCAN_FAILURE.refusedAddress ? 400 : 500, error }
    }
    // Done: it saved its result before it ended, so the saved scan is its
    // own or a later one's.
    if (job.state === 'done') {
      return state.scan ? { ok: true, result: state.scan } : { ok: false, status: 500, error: SCAN_FAILURE.failed }
    }
    if (Date.now() >= giveUpAt) return { ok: false, status: 500, error: SCAN_FAILURE.tooLong }
    await new Promise(resolve => setTimeout(resolve, pollMs))
  }
}

/** Mark scans a server restart interrupted as failed. Run once at startup,
 * beside `reapOrphanedRunningRuns`. Returns how many it marked. */
export async function reapInterruptedVariantScans(): Promise<number> {
  return variantRepo.reapInterruptedScanJobs(SCAN_FAILURE.serverRestarted)
}
