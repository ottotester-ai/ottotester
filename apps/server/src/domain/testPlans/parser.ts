/**
 * Plan parser — turns a planner tool-result payload (string or object) into
 * a validated `PlaywrightPlan`. The dispatcher's `shredPlan` consumes the
 * resulting plan to produce per-test TestCase rows.
 *
 * One rule, run twice: the planner's `done` handler reads the plan while
 * the planner can still fix its answer, and the planner phase reads what
 * the handler returned. Two copies of the rule could disagree about what
 * counts as a plan, and a plan the handler passed would then fail the run
 * after all the exploring.
 */

import type { PlaywrightPlan } from './types.js'

/** Why a payload holds no plan the run can read. The caller words it: the
 * `done` handler tells the planner, so the reason stays a code here. */
export type PlanUnreadable = 'not-json' | 'no-suites'

/**
 * The plan in a payload, or why there isn't one.
 *
 * The payload is JSON text or an object, with the plan under `plan` or as
 * the payload itself. A `plan` sent as JSON text is the same plan in a
 * different wrapper, so it is parsed too.
 */
export function readPlan(payload: unknown): { plan: PlaywrightPlan } | { unreadable: PlanUnreadable } {
  let data = payload
  if (typeof data === 'string') {
    try { data = JSON.parse(data) } catch { return { unreadable: 'not-json' } }
  }

  // Handle nested plan object (from done tool). Only a missing `plan`
  // falls back to the payload: an empty `plan` text is still text that
  // is not JSON.
  let plan = (data as { plan?: unknown } | null | undefined)?.plan ?? data
  if (typeof plan === 'string') {
    try { plan = JSON.parse(plan) } catch { return { unreadable: 'not-json' } }
  }

  if (!plan || typeof plan !== 'object' || !Array.isArray((plan as { suites?: unknown }).suites)) {
    return { unreadable: 'no-suites' }
  }
  return { plan: plan as PlaywrightPlan }
}

/**
 * Parse a plan from a tool result (JSON string or object). Null when it
 * can't be read; `readPlan` says why.
 */
export function parsePlanFromToolResult(result: string | object): PlaywrightPlan | null {
  const read = readPlan(result)
  return 'plan' in read ? read.plan : null
}
