/**
 * cronResolver — pure function `(cron, timezone, fromDate) =>
 * nextRunAt (UTC)` for the scheduled-jobs runner.
 *
 * **Why a thin wrapper around the existing `cron` package.** SWEEP
 * FIRST surfaced `cron@4.4.0` already in the dep tree (used by the
 * existing ScheduledRun dispatcher). The package ships
 * IANA-timezone-aware next-fire resolution via
 * `CronTime.getNextDateFrom(start, timezone)`, so we do NOT add
 * `cron-parser` (the issue's open-question default). One library
 * for cron handling across the codebase.
 *
 * **Why `CronTime`, not `CronJob`.** `new CronJob(...).nextDate()` is
 * the simple-case helper but it computes from "now" — there's no
 * `fromDate` parameter. The runner needs "next-fire after a specific
 * timestamp" so the cadence advances monotonically across multiple
 * ticks. `CronTime.getNextDateFrom(start, timeZone)` is the right
 * primitive.
 *
 * **Storage canonical UTC.** Even though we interpret the expression
 * in `timezone`, the returned Date is a JS Date — i.e. a UTC instant.
 * The runner stores it as-is; the admin UI converts back to the
 * operator's preferred timezone via `useUserTimezone()` at render
 * time.
 *
 * **DST correctness.** The integration test
 * (`__tests__/cronResolver.test.ts`) pins one spring-forward and one
 * fall-back day in a US-Eastern timezone. The `cron` package
 * delegates timezone conversion to Luxon (Luxon respects IANA tz
 * transitions), so DST is handled correctly out of the box — the
 * test pins that we haven't accidentally configured the library in a
 * way that disables that.
 */
import { CronTime } from 'cron'

/** Thrown when a cron string fails parse. The PATCH route maps this
 * to 400 with the error's message. */
export class InvalidCronError extends Error {
  constructor(cron: string, cause?: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause ?? '?')
    super(`Invalid cron expression "${cron}": ${reason}`)
    this.name = 'InvalidCronError'
  }
}

/** Thrown when an IANA timezone string isn't recognized by Luxon.
 * Same shape as the cron error — maps to 400 in the route layer. */
export class InvalidTimezoneError extends Error {
  constructor(timezone: string, cause?: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause ?? '?')
    super(`Invalid IANA timezone "${timezone}": ${reason}`)
    this.name = 'InvalidTimezoneError'
  }
}

/** Validate a cron expression without computing a next-fire time.
 * Used by the route layer's input validation BEFORE attempting an
 * update — keeps the 400 path obvious. */
export function validateCron(cron: string): { valid: boolean; error?: string } {
  const result = CronTime.validateCronExpression(cron)
  if (result.valid) return { valid: true }
  return {
    valid: false,
    error: result.error?.message ?? 'unknown parse error',
  }
}

/** Resolve the next fire time for a cron expression interpreted in
 * the given IANA timezone, starting from `fromDate`. Returns a JS
 * Date — i.e. a UTC instant — that the caller stores verbatim on
 * `ScheduledJob.nextRunAt`.
 *
 * @throws InvalidCronError when the cron string fails parse.
 * @throws InvalidTimezoneError when the timezone string isn't valid IANA.
 */
export function resolveNextRunAt(
  cron: string,
  timezone: string,
  fromDate: Date,
): Date {
  let cronTime: CronTime
  try {
    cronTime = new CronTime(cron, timezone)
  } catch (err) {
    // The cron package conflates "bad cron" and "bad timezone" into a
    // single throw at construct time. Disambiguate by trying the
    // cron-string alone — if that succeeds, the timezone is the
    // problem.
    const cronOnly = CronTime.validateCronExpression(cron)
    if (cronOnly.valid) {
      throw new InvalidTimezoneError(timezone, err)
    }
    throw new InvalidCronError(cron, err)
  }
  return cronTime.getNextDateFrom(fromDate, timezone).toJSDate()
}
