/**
 * `domain/scheduledRuns/` — owns the ScheduledRun entity end-to-end.
 *
 * Public surface:
 *
 *   • `scheduledRunRepository` — the centralized access point for the
 *     `ScheduledRun` Mongoose model. Callers should
 *     `import * as scheduledRunRepo from '@server/domain/scheduledRuns/scheduledRunRepository.js'`
 *     (mirrors the `domain/variants/variantRepository.js` and
 *     `domain/applications/applicationRepository.js` conventions) so
 *     `vi.mock` can intercept on the exact module path.
 *
 * Layering rule: the three call sites that previously
 * reached into `db/models/ScheduledRun.js` for the model —
 * `application/scheduling/dispatcher.ts` (per-tick poll),
 * `application/scheduling/service.ts` (CRUD + claim + pause + record),
 * and `routes/scheduledRuns.ts` (workspace-scoped existence guards) —
 * go through this module instead. The type re-exports below mean
 * type-only callers don't need to reach into the model file either.
 *
 * The cron-expression computation (`computeNextRunAt`) stays in
 * `application/scheduling/service.ts` — that's domain orchestration,
 * not persistence. The repo owns Mongoose calls only; the service
 * composes them with cron computation to preserve the dispatcher's
 * per-tick poll → atomic claim → expiry check → fire-and-forget
 * pipeline verbatim.
 *
 * One documented exception: `db/scoped.ts` (the workspace-scoped model
 * registry that drives the workspace cascade) imports `ScheduledRun`
 * directly via a relative path. That's internal `db/` plumbing — not a
 * domain consumer in the layered-architecture sense.
 *
 * ScheduledRun carries the schedule definition: the variant +
 * template the dispatcher should fire (`variantId`, `templateId`,
 * `templateName`), the cron schedule (`frequency`, `cronExpression`,
 * `timezone`, `startDate`, `endDate`, `daysOfWeek`), and the run-state
 * (`status`, `nextRunAt`, `lastRunAt`, `lastRunId`). The dispatcher
 * polls every 60s, claims due schedules atomically, and kicks off
 * runs; the service owns the schedule lifecycle from the dashboard.
 */

export type {
  IScheduledRun,
  ScheduleFrequency,
  ScheduleStatus,
  ScheduledRunDueRow,
  CreateScheduledRunInput,
} from './scheduledRunRepository.js'
