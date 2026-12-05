/**
 * The executing handler marks a recorded sign-in path stale when a run
 * reports it ran wrong.
 *
 * The disposition rides the run result the post-processor filled from the
 * spec's attachment, so these tests feed a `TestResult` carrying a
 * disposition and assert the exact stale write — including AC 10, that the
 * stale write happens even on a run the test PASSED (a lower route signed in
 * while the recording was broken), independent of clearing the block.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SharedRepos } from '@server/application/checkpoint/sharedRepos.js'
import type { CheckpointParams, CheckpointData } from '@server/application/checkpoint/types.js'
import type { SignInRouteDisposition } from '@server/types/index.js'
import { ExecutingHandler } from '../executing/handler.js'

const clearBlockAfterPass = vi.fn()
const recordExecution = vi.fn()
const markSignInNavigationStale = vi.fn()

function makeRepos(): SharedRepos {
  return {
    plan: { clearBlockAfterPass, markSignInNavigationStale },
    script: { recordExecution, findByTestCaseId: vi.fn() },
  } as unknown as SharedRepos
}

const params: CheckpointParams = {
  runId: 'run-1',
  workspaceId: 'ws-1',
  applicationId: 'app-1',
  variantId: 'v-1',
  phase: 'executing',
  testCaseId: 'tc-1',
  status: 'completed',
} as CheckpointParams

function resultWith(
  status: 'passed' | 'failed',
  disposition?: SignInRouteDisposition,
): CheckpointData {
  return { result: { status, signInRouteDisposition: disposition } } as unknown as CheckpointData
}

const invalid: SignInRouteDisposition = {
  role: 'Applicant',
  recordingId: 'rec-abc',
  disposition: 'recording-invalid',
}

beforeEach(() => {
  clearBlockAfterPass.mockReset()
  recordExecution.mockReset()
  markSignInNavigationStale.mockReset()
})

describe('recording stale write from a run-result disposition', () => {
  it('marks the exact recording stale even when the test PASSED (AC 10)', async () => {
    // A lower route signed in, so the overall test passes — but the recording
    // that failed must still be marked stale, keyed on its recordingId.
    await new ExecutingHandler(makeRepos()).onCompleted(params, resultWith('passed', invalid))
    expect(markSignInNavigationStale).toHaveBeenCalledWith('v-1', 'Applicant', 'rec-abc')
    // And clearing the block still happens — the two are independent.
    expect(clearBlockAfterPass).toHaveBeenCalledWith('tc-1')
  })

  it('marks it stale when the test failed too', async () => {
    await new ExecutingHandler(makeRepos()).onCompleted(params, resultWith('failed', invalid))
    expect(markSignInNavigationStale).toHaveBeenCalledWith('v-1', 'Applicant', 'rec-abc')
    expect(clearBlockAfterPass).not.toHaveBeenCalled()
  })

  it('marks nothing on an operational failure', async () => {
    await new ExecutingHandler(makeRepos()).onCompleted(
      params,
      resultWith('failed', { role: 'Applicant', recordingId: 'rec-abc', disposition: 'operational' }),
    )
    expect(markSignInNavigationStale).not.toHaveBeenCalled()
  })

  it('marks nothing when the browser crashed (environment lost)', async () => {
    await new ExecutingHandler(makeRepos()).onCompleted(
      params,
      resultWith('failed', { role: 'Applicant', recordingId: 'rec-abc', disposition: 'environment-lost' }),
    )
    expect(markSignInNavigationStale).not.toHaveBeenCalled()
  })

  it('marks nothing when no disposition was reported', async () => {
    await new ExecutingHandler(makeRepos()).onCompleted(params, resultWith('passed'))
    expect(markSignInNavigationStale).not.toHaveBeenCalled()
  })

  it('also stamps from onFailed when a failed checkpoint carries the disposition', async () => {
    const p = { ...params, data: resultWith('failed', invalid) } as CheckpointParams
    await new ExecutingHandler(makeRepos()).onFailed(p, 'boom')
    expect(markSignInNavigationStale).toHaveBeenCalledWith('v-1', 'Applicant', 'rec-abc')
  })
})
