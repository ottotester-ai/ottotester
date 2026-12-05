/**
 * Late charges: what a supplier charged for a call the run gave up on.
 *
 * The gate notes each request to OttoCloud that left and never got an
 * answer (a time limit, an operator's cancel, a dropped connection). OttoCloud
 * still finishes such a call and charges it, and answers what
 * it cost by our own id. This module closes the loop:
 *
 *   1. `queueCallChargeLookups` — at finalize, after `recordRunSpend`, one
 *      queued lookup per noted request.
 *   2. `callChargeLookupTransport` — asks, then adds a charge to the run's
 *      `RunMetrics` and to the organization's spend.
 *
 * **Why queue at finalize, not when the call fails.** A lookup then only
 * ever finds a run whose cost is saved and billed. A charge cannot land
 * while `materializeRunMetrics` is writing the doc, or between that write
 * and `recordRunSpend` reading it, so neither needs a second path to merge
 * it in. The call has usually finished by then, so the first ask is final.
 *
 * **Layer.** `application/spend/`, beside `recordRunSpend`: this is the rest
 * of measuring what a run cost. It reads the run's cost owner through the
 * BI repository and adds to it through the same fold materialization uses
 * (`addLateChargeToCostFields`), so `RunMetrics` stays the one owner of a
 * run's cost (ADR 0039).
 *
 * **Idempotent in both places it writes.** `RunMetrics` refuses a call id it
 * already lists. The organization's spend is added only by the one attempt
 * that wins the row's claim, taken before the increment, the same
 * never-double-count rule `recordRunSpend` keeps.
 */
import * as orgUsageRepo from '@server/domain/spend/orgUsageRepository.js'
import * as outOfRunSpendRepo from '@server/domain/spend/outOfRunSpendRepository.js'
import {
  CALL_CHARGE_LOOKUP_TRANSPORT_NAME,
  claimUsageAddition,
  enqueueCallChargeLookup,
} from '@server/domain/spend/callChargeLookupOutboxRepository.js'
import type { CallChargeLookupOutboxRow } from '@server/db/models/CallChargeLookupOutbox.js'
import { getMetricsRepository } from '@server/infrastructure/bi/index.js'
import { lookUpCallCharge } from '@server/infrastructure/llm/index.js'
import type { Transport, DispatchOutcome } from '@server/application/outbox/index.js'
import type { AbandonedCall } from '@server/application/agents/tokenTracker.js'
import { addLateChargeToCostFields } from '@server/application/bi/materialization.js'
import { periodForDate } from './usagePeriod.js'

/** How long to keep asking about a call that is still running, or that the
 * supplier has no record of yet, from when the lookup was queued. A call
 * through the gateway ends within minutes; one with no answer after this
 * is recorded as "charge unknown" rather than asked about forever. */
export const CALL_CHARGE_LOOKUP_DEADLINE_MS = 30 * 60 * 1000

/** How long to wait before asking again about a call that is not final. */
export const CALL_CHARGE_ASK_AGAIN_MS = 60 * 1000

export interface QueueCallChargeLookupsInput {
  runId: string
  workspaceId: string
  orgId: string
  completedAt: Date
  triggeredByUserId?: string
  calls: readonly AbandonedCall[]
}

/**
 * Queue one lookup per request the run gave up on. Called at finalize, after
 * `recordRunSpend`, and never throws: a failure is logged to the server
 * console and the rest are still queued. Returns how many were queued.
 */
export async function queueCallChargeLookups(input: QueueCallChargeLookupsInput): Promise<number> {
  let queued = 0
  for (const call of input.calls) {
    try {
      const outcome = await enqueueCallChargeLookup({
        workspaceId: input.workspaceId,
        runId: input.runId,
        orgId: input.orgId,
        callId: call.callId,
        agent: call.agent,
        modelSpec: call.modelSpec,
        runCompletedAt: input.completedAt,
        ...(input.triggeredByUserId ? { triggeredByUserId: input.triggeredByUserId } : {}),
      })
      if (outcome === 'queued') queued++
    } catch (err) {
      console.warn(
        `[spend.lateCharge] could not queue a charge lookup for run ${input.runId}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }
  return queued
}

export interface QueueOutOfRunCallChargeLookupsInput {
  orgId: string
  /** The out-of-run source the charge is counted under. */
  source: string
  userId?: string
  /** Absent for work with no workspace, such as a scan at variant creation. */
  workspaceId?: string
  calls: readonly AbandonedCall[]
}

/**
 * Queue one lookup per call an out-of-run operation gave up on, charged to
 * the organization alone. Called by `recordOutOfRunSpend` after it accounts
 * what was answered. Each charge counts in the month its call started.
 * Never throws, like the run's queue.
 */
export async function queueOutOfRunCallChargeLookups(input: QueueOutOfRunCallChargeLookupsInput): Promise<number> {
  let queued = 0
  for (const call of input.calls) {
    try {
      const outcome = await enqueueCallChargeLookup({
        target: 'org',
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        orgId: input.orgId,
        source: input.source,
        callId: call.callId,
        agent: call.agent,
        modelSpec: call.modelSpec,
        calledAt: call.startedAt ?? call.abandonedAt,
        ...(input.userId ? { triggeredByUserId: input.userId } : {}),
      })
      if (outcome === 'queued') queued++
    } catch (err) {
      console.warn(
        `[spend.lateCharge] could not queue a charge lookup for org ${input.orgId} (${input.source}): ` +
        `${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }
  return queued
}

/**
 * Add one charge to the run and to the organization's spend.
 *
 * `RunMetrics` first, then the spend. A run with no `RunMetrics` (its write
 * failed at finalize) still gets the spend, the way `recordRunSpend` falls
 * back when the rollup is missing. `contended` means other charges for the
 * same run kept landing first; the caller retries, and the call id guard
 * makes the retry safe.
 */
async function addCharge(row: CallChargeLookupOutboxRow, chargeCents: number): Promise<DispatchOutcome> {
  if (row.target === 'org') return addOrgCharge(row, chargeCents)
  // A run's lookup: every row with no `target` is one, as all were before.
  if (!row.runId || !row.runCompletedAt) {
    return { kind: 'dead', reason: 'the lookup names no run and no other target' }
  }
  return addRunCharge(row as CallChargeLookupOutboxRow & { runId: string; runCompletedAt: Date }, chargeCents)
}

/** A run's charge: to `RunMetrics` first, then the spend. */
async function addRunCharge(row: CallChargeLookupOutboxRow & { runId: string; runCompletedAt: Date }, chargeCents: number): Promise<DispatchOutcome> {
  const repo = getMetricsRepository()
  const charge = {
    callId: row.callId,
    agent: row.agent,
    modelSpec: row.modelSpec,
    chargeCents,
    chargedAt: new Date(),
  }
  const added = await repo.addRunMetricsLateCharge(row.runId, charge, (doc) => addLateChargeToCostFields(doc, charge))
  if (added === 'contended') {
    return { kind: 'failed', reason: 'other charges for this run kept landing first' }
  }
  if (added === 'missing') {
    console.warn(`[spend.lateCharge] run ${row.runId} has no RunMetrics; adding call ${row.callId}'s charge to the organization's spend only`)
  }

  // The same rounding the fold applied, so the spend and the run agree.
  const cents = Math.round(chargeCents)
  if (cents > 0 && await claimUsageAddition(row._id, chargeCents)) {
    // Bucketed and attributed from RunMetrics, as `recordRunSpend` does, so
    // the recompute action, which reads the same fields, puts it in the
    // same month under the same user. The row's copies are the fallback.
    const rollup = added === 'missing' ? null : await repo.findRunMetricsByRunId(row.runId)
    const period = periodForDate(rollup?.completedAt ?? row.runCompletedAt)
    const user = orgUsageRepo.resolveByUserKey(rollup ? rollup.triggeredByUserId : row.triggeredByUserId)
    // Spend only: the run was already counted once, by `recordRunSpend`.
    await orgUsageRepo.incrementUsage(row.orgId, period, {
      agentCostCents: cents,
      byUser: { [user]: { costCents: cents } },
    })
  }
  console.log(`[spend.lateCharge] run ${row.runId}: call ${row.callId} (${row.agent}, ${row.modelSpec}) charged ${chargeCents} cents, ${added === 'already' ? 'already on the run' : 'added'}`)
  return { kind: 'sent' }
}

/**
 * A charge for a call given up outside a run. No run holds its cost, so the
 * out-of-run ledger does, then the organization's spend, the same pair of
 * writes `recordOutOfRunSpend` makes, so a recompute rebuilds it from the
 * ledger.
 *
 * Order is what makes a retry safe. The ledger row is appended first, keyed
 * by the call id, so a retry finds it instead of adding a second. Then the
 * row's claim guards the increment, as for a run. A crash after the append
 * leaves the ledger complete for a recompute; a crash after the claim can
 * under-count, never double-count.
 */
async function addOrgCharge(row: CallChargeLookupOutboxRow, chargeCents: number): Promise<DispatchOutcome> {
  if (!row.source || !row.calledAt) return { kind: 'dead', reason: 'an organization lookup with no source or call time' }
  // Whole cents, as the run path rounds; the ledger holds no fractions.
  const cents = Math.round(chargeCents)
  if (cents <= 0) return { kind: 'sent' }
  // The month the call started in, which is what the supplier bills.
  const period = periodForDate(new Date(row.calledAt))
  await outOfRunSpendRepo.recordLateOutOfRunCharge({
    callId: row.callId,
    orgId: row.orgId,
    period,
    source: row.source,
    costCents: cents,
    timestamp: new Date(row.calledAt),
    ...(row.triggeredByUserId ? { userId: row.triggeredByUserId } : {}),
    // The supplier's amount, with no token counts: none came back.
    byModel: {
      [row.modelSpec]: { promptTokens: 0, completionTokens: 0, totalTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, costCents: cents, costSource: 'reported' },
    },
  })
  if (await claimUsageAddition(row._id, chargeCents)) {
    await orgUsageRepo.incrementUsage(row.orgId, period, {
      agentCostCents: cents,
      bySource: { [row.source]: { costCents: cents } },
      byUser: { [orgUsageRepo.resolveByUserKey(row.triggeredByUserId)]: { costCents: cents } },
    })
  }
  console.log(`[spend.lateCharge] org ${row.orgId} (${row.source}): call ${row.callId} (${row.agent}, ${row.modelSpec}) charged ${chargeCents} cents`)
  return { kind: 'sent' }
}

/** Ask once and act on the answer. */
async function dispatch(row: CallChargeLookupOutboxRow): Promise<DispatchOutcome> {
  let answer
  try {
    answer = await lookUpCallCharge(row.modelSpec, row.callId, { orgId: row.orgId })
  } catch (err) {
    return { kind: 'failed', reason: err instanceof Error ? err.message : String(err) }
  }
  if (answer === undefined) {
    return { kind: 'dead', reason: `the supplier for ${row.modelSpec} cannot be asked what a call cost` }
  }
  switch (answer.state) {
    case 'not_charged':
      return { kind: 'sent' }
    case 'charged':
      return addCharge(row, answer.chargeCents)
    case 'pending': {
      const waited = Date.now() - new Date(row.createdAt).getTime()
      if (waited >= CALL_CHARGE_LOOKUP_DEADLINE_MS) {
        console.warn(`[spend.lateCharge] ${row.target === 'org' ? `org ${row.orgId}` : `run ${row.runId}`}: charge unknown for call ${row.callId}, no final answer in 30 minutes`)
        return { kind: 'dead', reason: 'charge unknown: the supplier gave no final answer within 30 minutes' }
      }
      return {
        kind: 'deferred',
        reason: 'the call is still running, or the supplier has no record of it yet',
        retryAt: new Date(Date.now() + CALL_CHARGE_ASK_AGAIN_MS),
      }
    }
  }
}

export const callChargeLookupTransport: Transport<CallChargeLookupOutboxRow> = {
  name: CALL_CHARGE_LOOKUP_TRANSPORT_NAME,
  dispatch,
}
