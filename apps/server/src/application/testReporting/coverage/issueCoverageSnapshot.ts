/**
 * Requirement and defect coverage at run completion, and the trend read
 * back from it.
 *
 * Owns three BI collections, reached only from here:
 *   - `issueCoverageSnapshots`: per-run totals for each dimension. Kept
 *     for readers that want the numbers as they were counted at the time.
 *   - `coverageUnitSnapshots`: the state of every unit in the run, each
 *     part of every document and each imported issue, unfiltered.
 *   - `coverageCaptureRecords`: one per run, written after the unit rows,
 *     with how many there were.
 *
 * The trend is counted when it is shown, from the unit rows, using the
 * app's settings as they are today (`coverageMembership`). Relabeling a
 * document, or remapping an issue type or label, therefore redraws the whole line,
 * instead of making it jump on the day of the change. A run is drawn only
 * when its capture record exists and the row count matches, so a capture
 * that failed part-way never shows as a coverage drop.
 *
 * BEST-EFFORT: logs and swallows on failure so a BI write never fails the
 * run. The one firm rule inside that is that a capture record is never
 * written for a capture whose rows did not all land.
 *
 * Both outputs come from ONE unit-state read (`getCoverageUnitStates`),
 * so finalize works out each unit's state once.
 */
import { randomUUID } from 'crypto'
import {
  getIssueCoverageSnapshotModel,
  type IIssueCoverageSnapshot,
} from '@server/db/biModels/IssueCoverageSnapshot.js'
import {
  getCoverageUnitSnapshotModel,
  type ICoverageUnitSnapshot,
} from '@server/db/biModels/CoverageUnitSnapshot.js'
import {
  getCoverageCaptureRecordModel,
  type ICoverageCaptureRecord,
} from '@server/db/biModels/CoverageCaptureRecord.js'
import {
  getCoverageMembership,
  getCoverageUnitStates,
  issueCoverageFromUnitStates,
  type CoverageUnitRef,
  type CoverageUnitState,
  type CoverageUnitStates,
  type IssueCoverageDimension,
  type IssueCoverageResult,
} from './issueCoverage.js'

/** The measure the total snapshots written today use. Version 2 reads
 * each suggestion's state from the one Test Coverage calculation, where
 * "passing" is the linked script's stored health rather than the latest
 * run of a test with the same name. */
export const ISSUE_COVERAGE_SNAPSHOT_VERSION = 2

/** The dimensions snapshotted every finalize, in write order. */
const SNAPSHOT_DIMENSIONS = ['requirement', 'defect'] as const

export interface WriteIssueCoverageSnapshotInput {
  runId: string
  workspaceId: string
  applicationId: string
  variantId: string
  /** Run finalize time — becomes the snapshot's `capturedAt`. */
  capturedAt: Date
  log?: (level: 'info' | 'warn' | 'error', msg: string) => void
}

/** One point of the trend series. */
export interface IssueCoverageTrendPoint {
  runId: string
  capturedAt: string // ISO
  dimension: IssueCoverageDimension
  total: number
  coveredCount: number
  coveredPct: number
}

/** Persist one already-computed dimension's coverage as a snapshot doc. */
async function writeSnapshotDoc(
  dimension: IssueCoverageDimension,
  cov: IssueCoverageResult,
  input: WriteIssueCoverageSnapshotInput,
): Promise<void> {
  const { runId, workspaceId, applicationId, variantId, capturedAt } = input
  const count = (s: string) => cov.byIssue.filter((r) => r.state === s).length
  const doc: Partial<IIssueCoverageSnapshot> = {
    _id: randomUUID(),
    workspaceId,
    applicationId,
    variantId,
    runId,
    dimension,
    capturedAt,
    total: cov.total,
    coveredCount: cov.coveredCount,
    noTestCount: count('no-test'),
    hasCandidateCount: count('has-candidate'),
    failingCount: count('failing'),
    coveredPct: cov.coveredPct,
    schemaVersion: ISSUE_COVERAGE_SNAPSHOT_VERSION,
  }
  await getIssueCoverageSnapshotModel().create(doc)
}

/** The saved row for one unit. Only what the recount needs: who the unit
 * is, where it came from, and its state. */
function unitRow(unit: CoverageUnitState, input: WriteIssueCoverageSnapshotInput): Partial<ICoverageUnitSnapshot> {
  const { runId, workspaceId, applicationId, variantId, capturedAt } = input
  const base = {
    _id: randomUUID(),
    workspaceId,
    applicationId,
    variantId,
    runId,
    capturedAt,
    unitKind: unit.unitKind,
    unitId: unit.unitId,
    state: unit.state,
  }
  return unit.unitKind === 'part'
    ? { ...base, documentId: unit.documentId }
    : {
        ...base,
        connectionId: unit.connectionId,
        issueTypeId: unit.issueTypeId,
        issueLabelIds: unit.issueLabelIds,
        ...(unit.notPlanned ? { notPlanned: true } : {}),
      }
}

/** Save every unit's state for the run, then the capture record naming
 * how many there were. The record is written last and only after every
 * row landed, so a failure anywhere leaves the run without one and the
 * trend skips it. A run with no units still gets a record, of zero. */
async function writeUnitCapture(
  read: CoverageUnitStates,
  input: WriteIssueCoverageSnapshotInput,
): Promise<void> {
  const rows = read.units.map(u => unitRow(u, input))
  if (rows.length > 0) {
    await getCoverageUnitSnapshotModel().insertMany(rows, { ordered: true })
  }
  const record: Partial<ICoverageCaptureRecord> = {
    _id: randomUUID(),
    workspaceId: input.workspaceId,
    applicationId: input.applicationId,
    variantId: input.variantId,
    runId: input.runId,
    capturedAt: input.capturedAt,
    unitCount: rows.length,
  }
  await getCoverageCaptureRecordModel().create(record)
}

/** Write a finalized run's coverage: the requirement and defect totals,
 * and the state of every unit. All from ONE unit-state read. The read is
 * best-effort as a whole; each write after it is independently
 * best-effort, so one failed write cannot drop the others or fail the run. */
export async function writeIssueCoverageSnapshot(
  input: WriteIssueCoverageSnapshotInput,
): Promise<void> {
  const { runId, workspaceId, applicationId, variantId } = input
  let read: CoverageUnitStates
  try {
    read = await getCoverageUnitStates({ workspaceId, applicationId, variantId })
  } catch (err) {
    input.log?.(
      'warn',
      `Failed to compute coverage snapshots for run ${runId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    )
    return
  }

  const coverages = issueCoverageFromUnitStates(applicationId, variantId, read, SNAPSHOT_DIMENSIONS)
  for (const dimension of SNAPSHOT_DIMENSIONS) {
    try {
      await writeSnapshotDoc(dimension, coverages[dimension], input)
    } catch (err) {
      input.log?.(
        'warn',
        `Failed to write ${dimension} coverage snapshot for run ${runId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
    }
  }

  try {
    await writeUnitCapture(read, input)
  } catch (err) {
    input.log?.(
      'warn',
      `Failed to save coverage units for run ${runId}; the trend will skip this run: ${
        err instanceof Error ? err.message : String(err)
      }`,
    )
  }
}

type SavedUnit = Pick<
  ICoverageUnitSnapshot,
  'runId' | 'unitKind' | 'unitId' | 'documentId' | 'connectionId' | 'issueTypeId' | 'issueLabelIds' | 'notPlanned' | 'state'
>

function savedRef(row: SavedUnit): CoverageUnitRef {
  return row.unitKind === 'part'
    ? { unitKind: 'part', unitId: row.unitId, documentId: row.documentId ?? '' }
    : {
        unitKind: 'issue',
        unitId: row.unitId,
        connectionId: row.connectionId ?? '',
        issueTypeId: row.issueTypeId ?? '',
        // Rows saved before labels were kept read as having none.
        issueLabelIds: row.issueLabelIds ?? [],
        // The status saved with that run, not today's.
        ...(row.notPlanned ? { notPlanned: true } : {}),
      }
}

/** The requirement or defect trend for a variant within a window,
 * oldest-first, recounted with today's settings.
 *
 * For each run with a capture record in the window, the saved units are
 * counted if today's settings put them in `dimension` (see
 * `coverageMembership`). A run is drawn only when its record's
 * `unitCount` matches the rows found; a run with zero units is drawn as
 * zero; runs from before per-unit capture have no record and are not
 * drawn. Workspace-scoped for tenancy. */
export async function getRecountedIssueCoverageTrend(
  workspaceId: string,
  variantId: string,
  dimension: IssueCoverageDimension,
  sinceMs: number,
): Promise<IssueCoverageTrendPoint[]> {
  const records = await getCoverageCaptureRecordModel()
    .find({ workspaceId, variantId, capturedAt: { $gte: new Date(sinceMs) } })
    .sort({ capturedAt: 1 })
    .lean<ICoverageCaptureRecord[]>()
    .exec()
  if (records.length === 0) return []

  // A variant belongs to one app; its latest record names it.
  const membership = await getCoverageMembership(workspaceId, records[records.length - 1]!.applicationId)

  const rows = await getCoverageUnitSnapshotModel()
    .find({ workspaceId, runId: { $in: records.map(r => r.runId) } })
    .select({ runId: 1, unitKind: 1, unitId: 1, documentId: 1, connectionId: 1, issueTypeId: 1, issueLabelIds: 1, notPlanned: 1, state: 1 })
    .lean<SavedUnit[]>()
    .exec()
  const byRun = new Map<string, SavedUnit[]>()
  for (const row of rows) {
    const list = byRun.get(row.runId)
    if (list) list.push(row)
    else byRun.set(row.runId, [row])
  }

  const points: IssueCoverageTrendPoint[] = []
  for (const record of records) {
    const saved = byRun.get(record.runId) ?? []
    if (saved.length !== record.unitCount) continue // an incomplete capture
    const counted = saved.filter(row => membership(savedRef(row), dimension))
    const total = counted.length
    const coveredCount = counted.filter(row => row.state === 'covered').length
    points.push({
      runId: record.runId,
      capturedAt: record.capturedAt.toISOString(),
      dimension,
      total,
      coveredCount,
      coveredPct: total === 0 ? 0 : Math.round((coveredCount / total) * 100),
    })
  }
  return points
}
