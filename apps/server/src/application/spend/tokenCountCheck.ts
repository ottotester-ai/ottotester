/**
 * The token count check: for one run, ask each supplier that can be asked
 * what it counted for each model call, and compare its totals with ours.
 *
 * A calibration check for our own counting, run after an AI SDK or
 * supplier update. Only total input and total output decide a call's
 * result, because suppliers break those totals down differently (one gives
 * no cache-write count, another no thinking count on older calls). The
 * breakdowns are compared for information only.
 *
 * **What decides "match".** Both our totals and the supplier's must exist,
 * and the supplier's must be the model maker's own, not its estimate.
 * Anything short of that is "can't be checked", and a lookup that never
 * answers is "no answer". Neither is ever a match, so a check where
 * nothing was compared cannot pass.
 *
 * **Layer.** `application/spend/`, beside the late-charge lookup: it reads
 * the run's cost owner, `RunMetrics` (ADR 0039), and asks suppliers the
 * same way, with the credential the run's calls used. It writes nothing.
 * The maintainer script `checkTokenCounts` prints what this returns; it is
 * an allowed exception in ADR 0034.
 */
import type { RunMetricsCall } from '@server/db/biModels/RunMetrics.js'
import { getMetricsRepository } from '@server/infrastructure/bi/index.js'
import { isBundledEmbeddingCall } from '@server/infrastructure/embed/index.js'
import {
  lookUpCallCounts,
  parseModelSpec,
  supplierDisplayName,
  type CallBilling,
  type CallCountsAnswer,
  type SupplierCallCounts,
} from '@server/infrastructure/llm/index.js'

/** How long to keep asking about calls a supplier has no record of yet,
 * or whose lookup failed, before listing them as "no answer". */
export const TOKEN_CHECK_ASK_FOR_MS = 2 * 60 * 1000
/** The wait between rounds of asking. */
export const TOKEN_CHECK_ASK_AGAIN_MS = 10 * 1000
/** Lookups in flight at once, so a long run doesn't flood a supplier. */
const LOOKUPS_AT_ONCE = 8

/** The two totals that decide a call's result. */
export type Total = 'input' | 'output'
/** The breakdowns, shown for information only. */
export type Breakdown = 'cacheRead' | 'cacheWrite' | 'reasoning'

export type CallResult =
  | { kind: 'match' }
  | { kind: 'differs'; totals: Total[] }
  | { kind: 'cannot'; reason: string }
  | { kind: 'no_answer'; reason: string }

export interface CheckedCall {
  call: RunMetricsCall
  result: CallResult
  /** The supplier's counts, when it gave them. */
  supplier?: SupplierCallCounts
  /** Breakdowns the supplier gave that differ from ours. Never decides
   * the result. */
  breakdownDiffs: Breakdown[]
  /** What the supplier charged, by its lookup, in cents. */
  billedCents?: number
}

/** The share of an agent's input read from the cache: summed cache reads
 * over summed total input, or null when the input is zero. */
export interface AgentCacheShare {
  agent: string
  /** Over every call of the agent with counts of ours. */
  ours: number | null
  /** Ours and the supplier's over the same calls: those the supplier
   * answered with a cache-read count. */
  comparable: { calls: number; ours: number | null; supplier: number | null }
}

export interface TokenCountCheck {
  runId: string
  /** Why nothing could be checked at all, when that is the case. */
  noRecord?: 'run_not_found' | 'no_per_call_record' | 'no_model_calls'
  calls: CheckedCall[]
  summary: { match: number; differs: number; cannot: number; noAnswer: number; breakdownDiffs: number }
  cacheShares: AgentCacheShare[]
  /** 1 on any total difference; 2 when nothing was compared; else 0. */
  exitCode: 0 | 1 | 2
}

export interface CheckOptions {
  /** Stand-ins for tests. */
  lookUp?: typeof lookUpCallCounts
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  askForMs?: number
  askAgainMs?: number
}

/**
 * Check every model call of `runId`. Never throws for a supplier's sake:
 * each failure becomes that call's result. Throws only if the run's record
 * cannot be read at all.
 */
export async function checkRunTokenCounts(runId: string, opts: CheckOptions = {}): Promise<TokenCountCheck> {
  const lookUp = opts.lookUp ?? lookUpCallCounts
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const now = opts.now ?? Date.now
  const askForMs = opts.askForMs ?? TOKEN_CHECK_ASK_FOR_MS
  const askAgainMs = opts.askAgainMs ?? TOKEN_CHECK_ASK_AGAIN_MS

  const record = await getMetricsRepository().findRunMetricsByRunId(runId)
  if (!record) return emptyCheck(runId, 'run_not_found')
  if (!record.calls) return emptyCheck(runId, 'no_per_call_record')
  if (record.calls.length === 0) return emptyCheck(runId, 'no_model_calls')

  const billing: CallBilling = record.orgId ? { orgId: record.orgId } : { billsInstall: true }
  const checked: CheckedCall[] = record.calls.map((call) => ({ call, result: { kind: 'no_answer', reason: '' }, breakdownDiffs: [] }))

  // Calls that can't be asked at all are settled before any lookup.
  const toAsk: number[] = []
  checked.forEach((c, i) => {
    if (c.call.gaveUp || !c.call.counts) {
      c.result = { kind: 'cannot', reason: 'The run gave up on this call, so we have no counts of ours.' }
    } else if (!c.call.modelSpec) {
      c.result = { kind: 'cannot', reason: 'No model was recorded for this call.' }
    } else if (isBundledEmbeddingCall(c.call)) {
      // Never "OpenAI": it only speaks OpenAI's request format.
      c.result = { kind: 'cannot', reason: 'Our own search model, run on this install: nothing is billed, so there is no bill to check against.' }
    } else {
      toAsk.push(i)
    }
  })

  // Rounds of asking, a few at a time, until every call is settled or the
  // time runs out. What a call last got back is its reason if it never
  // settles.
  const lastReason = new Map<number, string>()
  const deadline = now() + askForMs
  let pending = toAsk
  while (pending.length > 0) {
    const stillPending: number[] = []
    for (let at = 0; at < pending.length; at += LOOKUPS_AT_ONCE) {
      // Checked before each batch, so the limit is overrun by at most one
      // lookup's own time limit. Calls not reached are "no answer".
      if (now() >= deadline) {
        for (const i of pending.slice(at)) {
          if (!lastReason.has(i)) lastReason.set(i, 'The time ran out before this call could be asked about.')
          stillPending.push(i)
        }
        break
      }
      await Promise.all(pending.slice(at, at + LOOKUPS_AT_ONCE).map(async (i) => {
        const c = checked[i]!
        const spec = c.call.modelSpec!
        const name = supplierDisplayName(parseModelSpec(spec).provider)
        let answer: CallCountsAnswer | undefined
        try {
          answer = await lookUp(spec, { callId: c.call.callId, supplierCallId: c.call.supplierCallId }, billing)
        } catch (err) {
          // The lookup's own errors name the supplier and the status. Any
          // other error's text is not shown, since it may quote what the
          // supplier sent.
          const message = err instanceof Error ? err.message : ''
          lastReason.set(i, message.startsWith(name) ? message : `${name} could not be asked about this call.`)
          stillPending.push(i)
          return
        }
        if (answer === undefined) {
          c.result = { kind: 'cannot', reason: `${name} keeps no record of a past call that we can read back.` }
        } else if (answer.state === 'pending') {
          lastReason.set(i, `${name} still had no record of this call.`)
          stillPending.push(i)
        } else {
          settle(c, answer, name)
        }
      }))
    }
    pending = stillPending
    if (pending.length === 0 || now() + askAgainMs > deadline) break
    await sleep(askAgainMs)
  }
  for (const i of pending) {
    checked[i]!.result = { kind: 'no_answer', reason: lastReason.get(i) ?? 'No answer.' }
  }

  const summary = {
    match: checked.filter((c) => c.result.kind === 'match').length,
    differs: checked.filter((c) => c.result.kind === 'differs').length,
    cannot: checked.filter((c) => c.result.kind === 'cannot').length,
    noAnswer: checked.filter((c) => c.result.kind === 'no_answer').length,
    breakdownDiffs: checked.filter((c) => c.breakdownDiffs.length > 0).length,
  }
  return {
    runId,
    calls: checked,
    summary,
    cacheShares: cacheSharesOf(checked),
    exitCode: summary.differs > 0 ? 1 : summary.match === 0 ? 2 : 0,
  }
}

/** Turn a supplier's final answer into the call's result. */
function settle(c: CheckedCall, answer: Exclude<CallCountsAnswer, { state: 'pending' }>, name: string): void {
  switch (answer.state) {
    case 'no_id':
      c.result = { kind: 'cannot', reason: `The call has no id that ${name} can be asked by.` }
      return
    case 'not_charged':
      c.result = { kind: 'cannot', reason: `${name} has no billed record of this call.` }
      return
    case 'no_counts':
      c.result = { kind: 'cannot', reason: `${name} gave no counts for this call.` }
      return
    case 'counted':
      break
  }
  c.supplier = answer.counts
  if (answer.chargeCents !== undefined) c.billedCents = answer.chargeCents
  const ours = c.call.counts!
  c.breakdownDiffs = (['cacheRead', 'cacheWrite', 'reasoning'] as const).filter(
    (k) => answer.counts[k] !== null && answer.counts[k] !== ours[k],
  )
  if (answer.estimated) {
    c.result = { kind: 'cannot', reason: `${name}'s counts for this call are not the model maker's own: it estimated them, or does not know where they came from.` }
    return
  }
  if (answer.counts.input === null || answer.counts.output === null) {
    c.result = { kind: 'cannot', reason: `${name} gave no total input or output for this call.` }
    return
  }
  const totals = (['input', 'output'] as const).filter((k) => answer.counts[k] !== ours[k])
  c.result = totals.length > 0 ? { kind: 'differs', totals } : { kind: 'match' }
}

/** Each agent's cache share, ours over all its calls, and ours beside the
 * supplier's over the calls the supplier gave a cache-read count for. */
function cacheSharesOf(checked: CheckedCall[]): AgentCacheShare[] {
  const share = (read: number, input: number): number | null => (input > 0 ? read / input : null)
  const agents = [...new Set(checked.map((c) => c.call.agent))]
  return agents.map((agent) => {
    let read = 0, input = 0
    let calls = 0, oursRead = 0, oursInput = 0, theirRead = 0, theirInput = 0
    for (const c of checked) {
      if (c.call.agent !== agent || !c.call.counts) continue
      read += c.call.counts.cacheRead
      input += c.call.counts.input
      const s = c.supplier
      if (s && s.cacheRead !== null && s.input !== null) {
        calls++
        oursRead += c.call.counts.cacheRead
        oursInput += c.call.counts.input
        theirRead += s.cacheRead
        theirInput += s.input
      }
    }
    return {
      agent,
      ours: share(read, input),
      comparable: { calls, ours: share(oursRead, oursInput), supplier: share(theirRead, theirInput) },
    }
  })
}

function emptyCheck(runId: string, noRecord: NonNullable<TokenCountCheck['noRecord']>): TokenCountCheck {
  return {
    runId,
    noRecord,
    calls: [],
    summary: { match: 0, differs: 0, cannot: 0, noAnswer: 0, breakdownDiffs: 0 },
    cacheShares: [],
    exitCode: 2,
  }
}

// ── What the maintainer script prints ──
// Here rather than in the script, so a test can check the words without
// loading the script, which reads the server's settings when it starts.

const n = (v: number | null | undefined): string => (v === null || v === undefined ? 'not given' : v.toLocaleString('en-US'))
const pct = (v: number | null): string => (v === null ? 'unavailable' : `${(v * 100).toFixed(1)}%`)
const dollars = (cents: number | undefined): string => (cents === undefined ? 'unavailable' : `$${(cents / 100).toFixed(4)}`)

const LABEL: Record<CheckedCall['result']['kind'], string> = {
  match: 'MATCH',
  differs: 'DIFFERS',
  cannot: "CAN'T CHECK",
  no_answer: 'NO ANSWER',
}

/**
 * The lines for one call, whatever its result: what it was, its result
 * and reason, both totals, the three breakdowns, and both amounts. A
 * figure a side lacks prints as "not given" or "unavailable", so a call
 * that couldn't be checked still shows everything that is known.
 */
export function callLines(c: CheckedCall, index: number): string[] {
  const head = `${String(index + 1).padStart(4)}  ${c.call.agent.padEnd(10)} ${(c.call.modelSpec ?? '(no model)').padEnd(44)} ${LABEL[c.result.kind]}`
  const lines = [head]
  if (c.result.kind === 'cannot' || c.result.kind === 'no_answer') lines.push(`      ${c.result.reason}`)
  const ours = c.call.counts
  const theirs = c.supplier
  const differs = (k: Total) => c.result.kind === 'differs' && c.result.totals.includes(k)
  const totals = { input: 'input ', output: 'output' } as const
  for (const k of ['input', 'output'] as const) {
    lines.push(`      ${totals[k]} ${n(ours?.[k])} ours, ${n(theirs?.[k])} theirs${differs(k) ? '  <- differs' : ''}`)
  }
  const names = { cacheRead: 'cache read', cacheWrite: 'cache write', reasoning: 'thinking' } as const
  for (const k of ['cacheRead', 'cacheWrite', 'reasoning'] as const) {
    const mark = c.breakdownDiffs.includes(k) ? '  <- differs, information only' : ''
    lines.push(`      ${names[k]} ${n(ours?.[k])} ours, ${n(theirs?.[k])} theirs${mark}`)
  }
  lines.push(`      amount ${dollars(c.call.reportedCostCents)} reported when made, ${dollars(c.billedCents)} by the lookup (never decides the result)`)
  return lines
}

/** The summary at the end. */
export function summaryLines(check: TokenCountCheck): string[] {
  const s = check.summary
  const lines = [
    '',
    `Run ${check.runId}: ${s.match} match · ${s.differs} differ · ${s.cannot} can't be checked · ${s.noAnswer} no answer`,
    `Calls with a breakdown difference (information only): ${s.breakdownDiffs}`,
    'Share of input read from the cache, by agent:',
  ]
  for (const a of check.cacheShares) {
    const pair = a.comparable.calls > 0
      ? `; over the ${a.comparable.calls === 1 ? 'one call' : `${a.comparable.calls} calls`} the supplier gave a cache count for: ours ${pct(a.comparable.ours)}, theirs ${pct(a.comparable.supplier)}`
      : ''
    lines.push(`  ${a.agent.padEnd(10)} ours ${pct(a.ours)}${pair}`)
  }
  const why = check.exitCode === 1 ? 'a total differs' : check.exitCode === 2 ? 'nothing could be compared' : 'every compared call matches'
  lines.push(`Exit ${check.exitCode}: ${why}.`)
  return lines
}
