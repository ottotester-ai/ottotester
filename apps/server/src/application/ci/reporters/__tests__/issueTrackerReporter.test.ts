/**
 * The CI path's issue reporter writes what the helper says (an issue
 * opened, or why none was) to the run's own log, not the server console.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ report: vi.fn(), append: vi.fn() }))

vi.mock('@server/application/pipeline/issueReporter.js', () => ({ reportFailuresToIssueTracker: h.report }))
vi.mock('@server/domain/testRuns/runLogRepository.js', () => ({ testRunLogRepo: { append: h.append } }))

import { issueTrackerReporter } from '../issueTrackerReporter.js'

beforeEach(() => {
  vi.clearAllMocks()
  h.append.mockResolvedValue(undefined)
})

describe('issueTrackerReporter', () => {
  it("writes the helper's messages to the run log", async () => {
    h.report.mockImplementation(async ({ log }) => {
      log('warn', 'The GitHub App needs permission to write issues, so no issue was opened.')
      return 0
    })
    await issueTrackerReporter.dispatch({
      workspaceId: 'ws1', applicationId: 'a', runId: 'r1', templateId: 't', status: 'failed',
      summary: { total: 2, passed: 1, failed: 1 },
    } as never)
    expect(h.append).toHaveBeenCalledWith('r1', 'ws1', 'warn', 'The GitHub App needs permission to write issues, so no issue was opened.')
  })

  it('opens nothing when no test failed', async () => {
    await issueTrackerReporter.dispatch({
      workspaceId: 'ws1', applicationId: 'a', runId: 'r1', templateId: 't', status: 'failed',
      summary: { total: 1, passed: 1, failed: 0 },
    } as never)
    expect(h.report).not.toHaveBeenCalled()
  })
})
