import mongoose, { Schema, Document } from 'mongoose'
import { randomUUID } from 'crypto'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'

export type ScheduleFrequency = 'once' | 'daily' | 'weekly' | 'cron'
export type ScheduleStatus = 'active' | 'paused'

export interface IScheduledRun extends Document<string> {
  _id: string
  workspaceId: string
  variantId: string
  templateId: string
  templateName: string

  /** User who created this schedule. Drives `schedule.dispatch_failed`
   * notification fan-out: the scheduler is the primary
   * recipient, their workspace-applicable teammates are the backup
   * audience. Optional only because legacy dev-experiment rows may
   * predate the field; create-time route handlers populate it from
   * `req.user!.id` so every new schedule carries it. */
  createdBy?: string

  frequency: ScheduleFrequency
  cronExpression: string
  timezone: string

  startDate: Date
  endDate?: Date
  daysOfWeek?: number[]

  status: ScheduleStatus
  nextRunAt?: Date
  lastRunAt?: Date
  lastRunId?: string

  /** Claim-lease, mirroring the admin-tier `ScheduledJob` lease.
   * Prevents a schedule whose run outlasts
   * its cadence from being double-claimed into overlapping runs: while
   * a live lease is held, the dispatcher's `claimAtomic` filter skips
   * the row. `lockedBy` is the process id that holds the lease;
   * `lockedUntil` is the lease deadline (UTC). When `lockedUntil < now`
   * the lease is stale (a crashed process that never released) and the
   * next due tick may re-claim. The lease is released early on every
   * dispatch exit path; the deadline only matters for crash recovery,
   * so its default duration must exceed the longest plausible run. */
  lockedBy?: string
  lockedUntil?: Date

  /** The TestRun id currently in progress under this lease.
   * Set to the pre-generated runId at claim time, cleared when the
   * lease releases. Correlates logs back to a run after the lease
   * window — same role as `ScheduledJob.currentRunId`. */
  currentRunId?: string

  createdAt: Date
  updatedAt: Date
}

const ScheduledRunSchema = new Schema<IScheduledRun>({
  _id: { type: String, default: () => randomUUID() },
  workspaceId: WORKSPACE_ID_FIELD,
  variantId: { type: String, required: true, index: true },
  templateId: { type: String, required: true },
  templateName: { type: String, required: true },

  frequency: { type: String, enum: ['once', 'daily', 'weekly', 'cron'], required: true },
  cronExpression: { type: String, required: true },
  timezone: { type: String, required: true, default: 'America/New_York' },

  startDate: { type: Date, required: true },
  endDate: Date,
  daysOfWeek: [Number],

  status: { type: String, enum: ['active', 'paused'], default: 'active' },
  nextRunAt: { type: Date, index: true },
  lastRunAt: Date,
  lastRunId: String,

  // Claim-lease — same field vocabulary as `ScheduledJob` so the
  // two dispatchers converge. See the interface doc.
  lockedBy: { type: String },
  lockedUntil: { type: Date },
  currentRunId: { type: String },

  createdBy: { type: String },
}, { timestamps: true })

export const ScheduledRun = mongoose.model<IScheduledRun>('ScheduledRun', ScheduledRunSchema)
