/**
 * Mongo-backed `HintRetrievalRepository` — the only place outside
 * `biModels/HintRetrieval.ts` that imports the model.
 *
 * Write path (record): called by `domain/hints/retrieval/fetchHints.ts`
 * on every retrieval. Failures are swallowed and logged via the
 * caller-supplied logger — observability writes must never break the
 * agent run.
 *
 * Read paths (`findForRun`, `findForFilter`): consumed by the BI
 * dashboard service to build the per-run hint drill-down and the
 * cross-run Agent Memory effectiveness charts.
 *
 * Singleton via `getHintRetrievalRepository()` — same pattern as
 * `getMetricsRepository()` in `mongoMetricsRepository.ts`. Model
 * registration is lazy, so importing this file before
 * `connectBiDB()` is safe.
 */
import { randomUUID } from 'node:crypto'
import {
  getHintRetrievalModel,
  type IHintRetrieval,
  type HintRetrievalAgentPhase,
  type RetrievalScoreEntry,
} from '@server/db/biModels/HintRetrieval.js'

export type { HintRetrievalAgentPhase, RetrievalScoreEntry }

export interface RecordHintRetrievalInput {
  runId: string
  workspaceId: string
  applicationId?: string
  variantId: string
  testCaseId: string | null
  testScriptId: string | null
  agentPhase: HintRetrievalAgentPhase
  queryText: string
  topkIds: string[]
  ragIds: string[]
  ragScores: RetrievalScoreEntry[]
  overlap: number
  ragSkipped: boolean
  ragFailed: boolean
  ragFailureReason?: string
}

/** Filter shape for cross-run retrieval reads. All fields optional —
 * the dashboard builds the filter from URL params. `limit` defaults
 * to 5000 because retrieval rows fan out by run × phase × testCase
 * and the aggregator needs a wide window to compute meaningful
 * per-hint averages. */
export interface HintRetrievalFilter {
  workspaceId?: string
  /** Cross-workspace filter. */
  workspaceIds?: readonly string[]
  applicationId?: string
  variantId?: string
  testCaseId?: string
  agentPhase?: HintRetrievalAgentPhase
  /** Inclusive lower bound on `createdAt`. */
  createdAfter?: Date
  /** Inclusive upper bound on `createdAt`. */
  createdBefore?: Date
  /** Only rows from these runs. An empty list matches nothing. Used when
   * a run-only filter (run type, agent, model) has already picked the
   * runs, since hint rows don't carry those fields. */
  runIds?: readonly string[]
  /** Maximum docs to return. Defaults to 5000. */
  limit?: number
}

export interface HintRetrievalRepository {
  /** Persist one retrieval row. Fail-open: catches DB-side errors and
   * logs them; never throws. */
  record(
    input: RecordHintRetrievalInput,
    log?: (level: 'info' | 'warn' | 'error', message: string) => void,
  ): Promise<void>

  /** All retrieval rows for a run, sorted by `createdAt` ascending so
   * the drill-down renders in the order the agent saw them. */
  findForRun(runId: string): Promise<IHintRetrieval[]>

  /** Cross-run windowed read, newest first, up to `limit` rows. Returns
   * plain objects (`lean()`); callers don't get Mongoose document
   * semantics. For a sample of rows; a reader that needs counts over the
   * whole window uses {@link summarizeShownHints}. */
  findForFilter(filter: HintRetrievalFilter): Promise<IHintRetrieval[]>

  /** Counts over EVERY row in the window, worked out in Mongo, for the
   * Agent Memory tab. `filter.limit` is ignored. `top` is how many notes
   * come back, most shown first. */
  summarizeShownHints(filter: HintRetrievalFilter, top: number): Promise<ShownHintsSummary>
}

/** What {@link HintRetrievalRepository.summarizeShownHints} returns. */
export interface ShownHintsSummary {
  /** Hint rows in the window, including rows that injected no notes. */
  rowCount: number
  /** Every distinct run with a hint row in the window. */
  runIds: string[]
  /** The `top` most-shown notes, most shown first; ties go to the note
   * shown most recently, then to the lower id. */
  hints: ShownHint[]
}

export interface ShownHint {
  hintId: string
  /** Rows in the window where this note was injected. */
  shownCount: number
  /** Distinct runs in which it was injected. */
  runIds: string[]
}

class MongoHintRetrievalRepository implements HintRetrievalRepository {
  async record(
    input: RecordHintRetrievalInput,
    log?: (level: 'info' | 'warn' | 'error', message: string) => void,
  ): Promise<void> {
    try {
      await getHintRetrievalModel().create({
        _id: randomUUID(),
        ...input,
      })
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e)
      log?.('warn', `Failed to persist hint retrieval row: ${reason}`)
    }
  }

  async findForRun(runId: string): Promise<IHintRetrieval[]> {
    return getHintRetrievalModel()
      .find({ runId })
      .sort({ createdAt: 1 })
      .lean<IHintRetrieval[]>()
      .exec()
  }

  async findForFilter(filter: HintRetrievalFilter): Promise<IHintRetrieval[]> {
    const query = filterQuery(filter)
    if (query === null) return []
    return getHintRetrievalModel()
      .find(query)
      .sort({ createdAt: -1 })
      .limit(filter.limit ?? 5000)
      .lean<IHintRetrieval[]>()
      .exec()
  }

  /**
   * Counts over every row in the window, so a busy window loses nothing.
   * Four reads, none of which brings raw rows into the server: the row
   * count, the distinct runs, one row per note with its show count, and
   * the (note, run) pairs for the top notes only. The window queries use
   * the `(workspaceId, createdAt)`, `(variantId, …, createdAt)` and
   * `(testCaseId, …, createdAt)` indexes. The groupings may spill to disk,
   * so a long window can't hit the database's in-memory limit.
   */
  async summarizeShownHints(filter: HintRetrievalFilter, top: number): Promise<ShownHintsSummary> {
    const query = filterQuery(filter)
    if (query === null || top <= 0) return { rowCount: 0, runIds: [], hints: [] }
    const Model = getHintRetrievalModel()

    const [rowCount, runIdsRaw, perHint] = await Promise.all([
      Model.countDocuments(query).exec(),
      Model.distinct('runId', query).exec(),
      Model.aggregate<{ _id: string; shownCount: number; lastShownAt: Date }>([
        { $match: query },
        { $project: { createdAt: 1, injected: INJECTED_HINT_IDS_EXPR } },
        { $unwind: '$injected' },
        { $group: { _id: '$injected', shownCount: { $sum: 1 }, lastShownAt: { $max: '$createdAt' } } },
        { $sort: { shownCount: -1, lastShownAt: -1, _id: 1 } },
        { $limit: top },
      ]).allowDiskUse(true).exec(),
    ])

    const runIds = (runIdsRaw as unknown[]).filter((r): r is string => typeof r === 'string')
    if (perHint.length === 0) return { rowCount, runIds, hints: [] }

    // Which runs saw each top note. One document per (note, run), so the
    // answer is a cursor of small documents, never one large one.
    const topIds = perHint.map(h => h._id)
    const pairs = await Model.aggregate<{ _id: { hint: string; run: string } }>([
      { $match: query },
      { $project: { runId: 1, injected: INJECTED_HINT_IDS_EXPR } },
      { $unwind: '$injected' },
      { $match: { injected: { $in: topIds } } },
      { $group: { _id: { hint: '$injected', run: '$runId' } } },
    ]).allowDiskUse(true).exec()
    const runsByHint = new Map<string, string[]>()
    for (const { _id } of pairs) {
      const list = runsByHint.get(_id.hint)
      if (list) list.push(_id.run)
      else runsByHint.set(_id.hint, [_id.run])
    }

    return {
      rowCount,
      runIds,
      hints: perHint.map(h => ({ hintId: h._id, shownCount: h.shownCount, runIds: runsByHint.get(h._id) ?? [] })),
    }
  }
}

/** The Mongo query for a filter's scope and window, or `null` when the
 * filter names an empty set of workspaces (nothing can match). Shared by
 * both reads so they can't disagree on what "in the window" means. */
function filterQuery(filter: HintRetrievalFilter): Record<string, unknown> | null {
  const query: Record<string, unknown> = {}
  if (filter.workspaceIds) {
    if (filter.workspaceIds.length === 0) return null
    query.workspaceId = { $in: [...filter.workspaceIds] }
  } else if (filter.workspaceId) {
    query.workspaceId = filter.workspaceId
  }
  if (filter.applicationId) query.applicationId = filter.applicationId
  if (filter.variantId) query.variantId = filter.variantId
  if (filter.testCaseId) query.testCaseId = filter.testCaseId
  if (filter.agentPhase) query.agentPhase = filter.agentPhase
  if (filter.runIds) {
    if (filter.runIds.length === 0) return null
    query.runId = { $in: [...filter.runIds] }
  }
  if (filter.createdAfter || filter.createdBefore) {
    const range: Record<string, Date> = {}
    if (filter.createdAfter) range.$gte = filter.createdAfter
    if (filter.createdBefore) range.$lte = filter.createdBefore
    query.createdAt = range
  }
  return query
}

/**
 * The notes injected into the prompt for a row, as a Mongo expression:
 * `topkIds` when it has any, otherwise `ragIds`.
 *
 * THE SAME RULE AS `injectedHintIds` below, written for the database.
 * Change one and change the other. A real-Mongo test checks that both give
 * the same answer on the same rows.
 */
export const INJECTED_HINT_IDS_EXPR: Record<string, unknown> = {
  $cond: [
    { $gt: [{ $size: { $ifNull: ['$topkIds', []] } }, 0] },
    '$topkIds',
    { $ifNull: ['$ragIds', []] },
  ],
}

let _repo: HintRetrievalRepository | null = null

export function getHintRetrievalRepository(): HintRetrievalRepository {
  if (!_repo) _repo = new MongoHintRetrievalRepository()
  return _repo
}

/**
 * The hint ids actually *injected into the agent's prompt* for a
 * retrieval row. The `hintRetrievals` collection records both
 * rankings for `dual` mode (observation only), but the agent ever
 * sees just one — this mirrors the mode→inject logic in
 * `domain/hints/retrieval/fetchHints.ts`:
 *   - topk / dual: inject `topkIds`
 *   - rag:         inject `ragIds`
 * `topkIds` presence is a reliable discriminator — `topk` and `dual`
 * always persist a non-empty `topkIds`; `rag` persists it empty.
 * Shared by the BI dashboard and the hint-adoption auditor so the
 * two readers never drift (they did once — a union of both rankings
 * counted comparison-only rag hits as injected).
 *
 * THE SAME RULE AS `INJECTED_HINT_IDS_EXPR` above, which the Agent Memory
 * counts run in the database. Change one and change the other. A
 * real-Mongo test checks that both give the same answer.
 */
export function injectedHintIds(row: { topkIds: string[]; ragIds: string[] }): string[] {
  return row.topkIds.length > 0 ? row.topkIds : row.ragIds
}
