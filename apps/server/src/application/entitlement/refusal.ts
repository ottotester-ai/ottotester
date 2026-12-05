/**
 * `PlanError` — the single typed error every entitlement gate throws.
 *
 * Lives in its own file, apart from the capacity guard (`planCapacity.ts`)
 * that throws it, so a gate can import the error without importing the guard
 * — avoiding an import cycle. The entitlement port and the capacity guard
 * both re-export `PlanError` from here, so every existing
 * `import { PlanError }` (routes, the admission gate, the v1 run route)
 * keeps resolving unchanged.
 *
 * The error shape is intentional: `status` is the HTTP code a route
 * handler maps to (402 Payment Required for capacity / credit blocks,
 * 403 for a feature not entitled, 429 for concurrency), `code` names the
 * offending dimension, `upgradeHint` is the plain-language next step, and
 * `detail` carries the structured payload (dimension / limit / observed
 * usage) a client or CI log can render.
 */

export class PlanError extends Error {
  status: number
  code: string
  upgradeHint?: string
  /** Optional structured detail merged into the JSON body a route
   * returns alongside `error` — surfaces the offending dimension, the
   * limit, and the observed usage so a client (or CI log) can show an
   * actionable failure. */
  detail?: Record<string, unknown>
  constructor(opts: {
    status: number
    code: string
    message: string
    upgradeHint?: string
    detail?: Record<string, unknown>
  }) {
    super(opts.message)
    this.status = opts.status
    this.code = opts.code
    this.upgradeHint = opts.upgradeHint
    this.detail = opts.detail
  }
}

/** What a spending refusal says: the plain sentence, and what to do about it. */
interface RefusalText { message: string; upgradeHint: string }

/**
 * What each reason actually needs from a person: money, a click in an
 * email, or waiting.
 *
 * One message for everything would be right for an account that ran out
 * and wrong for every other reason: a brand-new account would be told its
 * credits were used up and to wait for a reset that would never help.
 * Confidently wrong advice is worse than none, because somebody follows it.
 *
 * The keys are the account service's reason codes, which the inference
 * gateway also sends on a refused call. So the check before a run starts and
 * a refusal partway through one say the same words.
 *
 * The wording never says "runs". This refusal also stops the scanner and
 * the proposers, so naming one of the things it stops would be wrong
 * advice on the other paths.
 */
const SPENDING_REFUSALS: Record<string, RefusalText> = {
  unpaid: {
    message:
      'This account has not finished setting up payment, so it cannot use '
      + 'AI yet. Replaying saved tests still works.',
    upgradeHint: 'Finish setting up payment on your OttoCloud account, and AI will start working.',
  },
  unverified: {
    message:
      'Nobody has confirmed the email address on this account yet, so it '
      + 'cannot use AI. Replaying saved tests still works.',
    upgradeHint: 'Open the link OttoCloud emailed you, and AI will start working.',
  },
  no_balance: {
    message:
      "You're out of AI credits. Generating, planning, and healing tests "
      + 'use AI credits, and the balance is gone. You can still replay your saved tests.',
    upgradeHint: 'Add credit to your OttoCloud account.',
  },
  daily_limit: {
    message:
      'This account has reached the spending limit set for a single day. '
      + 'You can still replay your saved tests.',
    upgradeHint: 'Wait for the limit to reset, or raise it on your OttoCloud account.',
  },
  monthly_limit: {
    message:
      'This account has reached the spending limit set for its billing '
      + 'period. You can still replay your saved tests.',
    upgradeHint: 'Wait for the period to roll over, or raise the limit on your OttoCloud account.',
  },
}

/**
 * Used when the reason is missing or is one this install has never heard
 * of. The account service may add reasons, and an install that has not
 * been updated must still refuse correctly, saying less rather than
 * guessing.
 */
const GENERAL_SPENDING_REFUSAL: RefusalText = {
  message:
    'This account cannot use AI right now. You can still replay your '
    + 'saved tests.',
  upgradeHint: 'Check your OttoCloud account.',
}

/** The code every spending refusal carries, whichever reason caused it. */
export const SPENDING_REFUSAL_CODE = 'plan-ai-credits-exhausted'

/** Whether this is a refusal built by {@link spendingRefusal}. */
export function isSpendingRefusal(err: unknown): err is PlanError {
  return err instanceof PlanError && err.code === SPENDING_REFUSAL_CODE
}

/** The refusal for an account that may not spend, shaped by why. */
export function spendingRefusal(reason?: string): PlanError {
  const chosen = (reason && Object.hasOwn(SPENDING_REFUSALS, reason) && SPENDING_REFUSALS[reason])
    || GENERAL_SPENDING_REFUSAL
  return new PlanError({
    status: 402,
    code: SPENDING_REFUSAL_CODE,
    message: chosen.message,
    upgradeHint: chosen.upgradeHint,
    detail: reason ? { reason } : {},
  })
}
