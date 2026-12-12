/**
 * Reading a saved run's whole log. Its own file, beside `api.ts`, because two
 * places read a whole saved log: the run log screen, for a past run, and the
 * live view, for a run that finished while it was disconnected. Reading
 * through `testRunsAPI` from `api.ts`, rather than living inside it, keeps
 * the one request every caller and test goes through.
 */
import { testRunsAPI } from '@/lib/api'

/** Most saved run log lines one request reads (`allRunLogs`); the server's own most. */
const RUN_LOG_PAGE = 5000

/**
 * Every line of a saved run, read a page at a time, so a line past the
 * first page is counted and shown too. Stops at the total the server
 * gives, or at a page that comes back empty. The one reader of a whole
 * saved log: the run log screen uses it for a past run, and the live view
 * for a run that finished while it was disconnected.
 */
export async function allRunLogs(runId: string) {
  const rows: Awaited<ReturnType<typeof testRunsAPI.getLogs>>['logs'] = []
  for (;;) {
    const page = await testRunsAPI.getLogs(runId, { offset: rows.length, limit: RUN_LOG_PAGE })
    rows.push(...page.logs)
    if (page.logs.length === 0 || rows.length >= page.total) return rows
  }
}
