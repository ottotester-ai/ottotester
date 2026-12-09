/**
 * runLogRepository — persistence for log entries emitted during a run.
 *
 * Replaces the embedded `TestRun.logs[]` array.
 * Every append is a single `insertOne` with an auto-incremented sequence
 * number, so appending a log never rewrites the parent TestRun document.
 *
 * Sequence numbering is process-local per run. `append` pulls the next
 * sequence from an in-memory counter keyed by runId. This is fine because
 * a single run executes inside one backend process (the MCP workflow owns
 * its run lifecycle), and crash recovery does not resume the sequence
 * space — a new process starting fresh simply begins a new range after the
 * highest-sequence row already on disk, which `nextSequence` handles.
 *
 * Relocated from `application/pipeline/testRunLogRepository.ts`.
 * Behavior, exports, and the singleton instance are preserved
 * verbatim — this file's body is the previous file's body.
 */
import { TestRunLog, type TestRunLogRow } from '@server/db/models/TestRunLog.js'
import type { LogLevel, LogAgent } from '@server/db/models/TestRunLog.js'
import { runLogWordsOfOldLine, type RunLogWords } from '@ottotester/shared-types'

export type { LogLevel, LogAgent, TestRunLogRow }

interface GetByRunOptions {
  offset?: number
  limit?: number
  level?: LogLevel
}

/**
 * A row as it's read back, without the AI's reasoning. Runs saved before
 * the reasoning left the run log hold it in an AI turn's details, as
 * `Reasoning:\n…`, then `\n\nActions:\n…` when the turn called tools. The
 * AI can repeat or reword a sign-in value there, which masking can't
 * catch, so it's dropped here, where every log endpoint reads, and the
 * Actions list is kept. Stored rows are left as they are.
 */
export function withoutReasoning(row: TestRunLogRow): TestRunLogRow {
  if (!row.details?.startsWith('Reasoning:\n')) return row
  const actions = row.details.indexOf('\n\nActions:\n')
  const { details: _reasoning, ...rest } = row
  void _reasoning
  return actions === -1 ? rest : { ...rest, details: row.details.slice(actions + 2) }
}

/**
 * A row with its line's words. A row saved before lines carried them has
 * them read back from its text (`runLogWordsOfOldLine`), so older runs
 * filter too. A row that has words keeps them as saved.
 */
export function withWords(row: TestRunLogRow): TestRunLogRow {
  if (row.words) return row
  const words = runLogWordsOfOldLine(row.message)
  return words ? { ...row, words } : row
}

/** The filter for a run's lines, at one level or all. Both values come
 * from a request, so each is matched as a plain string with `$eq`: a
 * query object such as `?level[$ne]=info` can't widen the match. */
function byRun(runId: string, level?: LogLevel): Record<string, unknown> {
  return { runId: { $eq: String(runId) }, ...(level ? { level: { $eq: String(level) } } : {}) }
}

export class TestRunLogRepository {
  /** Process-local sequence counter per runId. */
  private counters = new Map<string, number>()

  async append(
    runId: string,
    workspaceId: string,
    level: LogLevel,
    message: string,
    details?: string,
    agent?: LogAgent,
    /** LLM model spec (`provider:model`) the row pertains to, when
     * applicable. Field name mirrors `TokenTracker.modelSpec` and
     * avoids the Mongoose `Document.model` collision. Optional —
     * only the per-phase "Using <model>" lines (and any future LLM-
     * call-detail logs) stamp it. */
    modelSpec?: string,
    /** The line's stage and result words, when it carries them. */
    words?: RunLogWords,
  ): Promise<void> {
    // Fail fast on missing workspaceId rather than letting Mongoose's
    // `required: true` validator emit a generic "Path workspaceId is
    // required" with a stack trace through the model layer. Callers
    // (orchestrator.log) skip the call entirely when workspaceId is
    // falsy — this throw is the belt to that suspenders, surfacing
    // a clearer error if a future caller forgets the check.
    if (!workspaceId) {
      throw new Error(
        `TestRunLogRepository.append: workspaceId is required (runId=${runId}, level=${level})`,
      )
    }
    const sequence = await this.nextSequence(runId)
    await TestRunLog.create({
      runId,
      workspaceId,
      sequence,
      timestamp: new Date(),
      level,
      message,
      details,
      agent,
      modelSpec,
      ...(words ? { words } : {}),
    })
  }

  async getByRun(runId: string, opts: GetByRunOptions = {}): Promise<TestRunLogRow[]> {
    const { offset = 0, limit = 500, level } = opts
    // An older line's link to its test isn't read: a log line names its test
    // as plain text.
    const rows = await TestRunLog.find(byRun(runId, level), { 'words.testRef': 0 }).sort({ sequence: 1 }).skip(offset).limit(limit).lean<TestRunLogRow[]>()
    return rows.map(row => withWords(withoutReasoning(row)))
  }

  async countByRun(runId: string, level?: LogLevel): Promise<number> {
    return TestRunLog.countDocuments(byRun(runId, level))
  }

  async deleteByRun(runId: string): Promise<void> {
    await TestRunLog.deleteMany({ runId })
    this.counters.delete(runId)
  }

  /**
   * Return the next sequence number for a run. Uses an in-memory counter
   * when the process has already appended to this run, otherwise queries
   * the DB once for the current max and caches it. This tolerates a
   * process restart: the first append after restart picks up where disk
   * left off, and subsequent appends use the in-memory counter.
   */
  private async nextSequence(runId: string): Promise<number> {
    const cached = this.counters.get(runId)
    if (cached !== undefined) {
      const next = cached + 1
      this.counters.set(runId, next)
      return next
    }
    const latest = await TestRunLog.findOne({ runId }).sort({ sequence: -1 }).select('sequence').lean()
    const start = latest ? latest.sequence + 1 : 0
    this.counters.set(runId, start)
    return start
  }
}

export const testRunLogRepo = new TestRunLogRepository()
