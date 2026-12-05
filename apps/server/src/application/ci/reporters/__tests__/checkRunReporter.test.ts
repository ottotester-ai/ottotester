/**
 * Unit tests for the GitHub Check Run reporter.
 *
 * Mocks the GitHub API client at the SDK boundary
 * (`infrastructure/github/index.js`), the integrations repo, the
 * TestRun repo, and the TestRun model. The two reporter hooks
 * (`onRunStart`, `dispatch`) are exercised independently. The
 * `buildCheckRunPayload` + `buildInProgressCheckRunPayload` helpers
 * are unit-tested directly so callers can pin the payload shape
 * without exercising the API call.
 *
 * What's NOT tested here: the Octokit retry policy itself — that
 * lives in `infrastructure/github/githubApiClient.ts` and would be
 * covered by an integration test of `createCheckRun` / `updateCheckRun`
 * with a faked HTTP client. The reporter only sees the success /
 * eventual-failure outcome of that retry loop.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const createCheckRun = vi.fn<(installationId: number, input: unknown) => Promise<number>>()
const updateCheckRun = vi.fn<(installationId: number, input: unknown) => Promise<void>>()
const findOneByWorkspaceAndProvider = vi.fn<(workspaceId: string, provider: string) => Promise<unknown>>()
const setExternalCheckRunId = vi.fn<(runId: string, ref: unknown) => Promise<void>>()
const findById = vi.fn<(runId: string) => unknown>()

vi.mock('@server/infrastructure/github/index.js', () => ({
  createCheckRun: (installationId: number, input: unknown) => createCheckRun(installationId, input),
  updateCheckRun: (installationId: number, input: unknown) => updateCheckRun(installationId, input),
}))

vi.mock('@server/domain/ci/integrations/index.js', () => ({
  findOneByWorkspaceAndProvider: (workspaceId: string, provider: string) =>
    findOneByWorkspaceAndProvider(workspaceId, provider),
}))

vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  setExternalCheckRunId: (runId: string, ref: unknown) => setExternalCheckRunId(runId, ref),
}))

// `dispatch` reads `externalCheckRunId` directly off the TestRun
// model (dynamic import so the test has to mock the model too).
vi.mock('@server/db/models/TestRun.js', () => ({
  TestRun: {
    findById: (runId: string) => ({
      select: (_proj: string) => ({
        lean: () => Promise.resolve(findById(runId)),
      }),
    }),
  },
}))

import {
  checkRunReporter,
  buildCheckRunPayload,
  buildInProgressCheckRunPayload,
  statusToConclusion,
  RERUN_FAILED_IDENTIFIER,
  RERUN_ALL_IDENTIFIER,
} from '@server/application/ci/reporters/checkRunReporter.js'

function integration(over: Partial<{
  _id: string
  providerConfig: { installationId?: number }
}> = {}): unknown {
  return {
    _id: 'i-gh',
    workspaceId: 'ws-1',
    provider: 'github',
    providerConfig: { installationId: 1234 },
    ...over,
  }
}

beforeEach(() => {
  createCheckRun.mockReset().mockResolvedValue(0)
  updateCheckRun.mockReset().mockResolvedValue(undefined)
  findOneByWorkspaceAndProvider.mockReset().mockResolvedValue(null)
  setExternalCheckRunId.mockReset().mockResolvedValue(undefined)
  findById.mockReset().mockResolvedValue(null)
})

// ── statusToConclusion ──────────────────────────────────────────────────

describe('statusToConclusion', () => {
  it('maps completed → success', () => {
    expect(statusToConclusion('completed')).toBe('success')
  })
  it('maps failed → failure', () => {
    expect(statusToConclusion('failed')).toBe('failure')
  })
  it('maps canceled → canceled', () => {
    expect(statusToConclusion('cancelled')).toBe('cancelled')
  })
})

// ── buildCheckRunPayload (terminal) ─────────────────────────────────────

describe('buildCheckRunPayload (terminal)', () => {
  it('returns null when buildMetadata is absent', () => {
    expect(buildCheckRunPayload({
      workspaceId: 'ws-1', applicationId: 'app-1', runId: 'run-1',
      templateId: 'tpl-1', status: 'failed', runUrl: 'https://app/x',
      buildMetadata: undefined,
    })).toBeNull()
  })

  it('returns null when commitSha is missing', () => {
    expect(buildCheckRunPayload({
      workspaceId: 'ws-1', applicationId: 'app-1', runId: 'run-1',
      templateId: 'tpl-1', status: 'failed', runUrl: 'https://app/x',
      buildMetadata: { repo: 'org/repo' },
    })).toBeNull()
  })

  it('returns null when repo is missing', () => {
    expect(buildCheckRunPayload({
      workspaceId: 'ws-1', applicationId: 'app-1', runId: 'run-1',
      templateId: 'tpl-1', status: 'failed', runUrl: 'https://app/x',
      buildMetadata: { commitSha: 'abc' },
    })).toBeNull()
  })

  it('builds a failure payload with both action buttons when there are failed tests', () => {
    const result = buildCheckRunPayload({
      workspaceId: 'ws-1', applicationId: 'app-1', runId: 'run-1',
      templateId: 'tpl-1', status: 'failed',
      runUrl: 'https://app/runs/run-1',
      summary: { passed: 2, failed: 3, skipped: 0, total: 5 },
      buildMetadata: { commitSha: 'abc123', repo: 'org/repo' },
    })
    expect(result).not.toBeNull()
    expect(result!.conclusion).toBe('failure')
    expect(result!.repo).toBe('org/repo')
    expect(result!.headSha).toBe('abc123')
    expect(result!.output.title).toBe('3 of 5 tests failed')
    expect(result!.actions).toHaveLength(2)
    expect(result!.actions![0].identifier).toBe(RERUN_FAILED_IDENTIFIER)
    expect(result!.actions![1].identifier).toBe(RERUN_ALL_IDENTIFIER)
    // Vendor-neutral labels — no "Playwright", no "GitHub App".
    for (const action of result!.actions!) {
      expect(action.label.toLowerCase()).not.toContain('playwright')
      expect(action.label.toLowerCase()).not.toContain('github')
    }
  })

  it('hides "Re-run failed only" when failed = 0 on a failure conclusion', () => {
    const result = buildCheckRunPayload({
      workspaceId: 'ws-1', applicationId: 'app-1', runId: 'run-1',
      templateId: 'tpl-1', status: 'failed',
      runUrl: 'https://app/runs/run-1',
      // total > 0 but no failures (e.g. setup failure with no per-test counts)
      summary: { passed: 0, failed: 0, skipped: 0, total: 0 },
      buildMetadata: { commitSha: 'abc', repo: 'org/repo' },
    })
    expect(result!.actions).toHaveLength(1)
    expect(result!.actions![0].identifier).toBe(RERUN_ALL_IDENTIFIER)
  })

  it('omits actions on a success conclusion', () => {
    const result = buildCheckRunPayload({
      workspaceId: 'ws-1', applicationId: 'app-1', runId: 'run-1',
      templateId: 'tpl-1', status: 'completed',
      runUrl: 'https://app/runs/run-1',
      summary: { passed: 5, failed: 0, skipped: 0, total: 5 },
      buildMetadata: { commitSha: 'abc', repo: 'org/repo' },
    })
    expect(result!.conclusion).toBe('success')
    expect(result!.actions).toBeUndefined()
  })

  it('omits actions on a canceled conclusion', () => {
    const result = buildCheckRunPayload({
      workspaceId: 'ws-1', applicationId: 'app-1', runId: 'run-1',
      templateId: 'tpl-1', status: 'cancelled',
      runUrl: 'https://app/runs/run-1',
      buildMetadata: { commitSha: 'abc', repo: 'org/repo' },
    })
    expect(result!.conclusion).toBe('cancelled')
    expect(result!.actions).toBeUndefined()
  })

  it('uses vendor-neutral summary text on success', () => {
    const result = buildCheckRunPayload({
      workspaceId: 'ws-1', applicationId: 'app-1', runId: 'run-1',
      templateId: 'tpl-1', status: 'completed',
      runUrl: 'https://app/runs/run-1',
      summary: { passed: 5, failed: 0, skipped: 0, total: 5 },
      buildMetadata: { commitSha: 'abc', repo: 'org/repo' },
    })
    expect(result!.output.summary.toLowerCase()).not.toContain('playwright')
    expect(result!.output.summary.toLowerCase()).not.toContain('github app')
    expect(result!.output.summary.toLowerCase()).not.toContain('octokit')
  })
})

// ── buildInProgressCheckRunPayload ──────────────────────────────────────

describe('buildInProgressCheckRunPayload', () => {
  it('returns null when buildMetadata is absent', () => {
    expect(buildInProgressCheckRunPayload({
      workspaceId: 'ws-1', applicationId: 'app-1', runId: 'run-1',
      templateId: 'tpl-1', runUrl: 'https://app/x',
    })).toBeNull()
  })

  it('returns null when commitSha is missing', () => {
    expect(buildInProgressCheckRunPayload({
      workspaceId: 'ws-1', applicationId: 'app-1', runId: 'run-1',
      templateId: 'tpl-1', runUrl: 'https://app/x',
      buildMetadata: { repo: 'org/repo' },
    })).toBeNull()
  })

  it('stamps the runId as the externalId', () => {
    const result = buildInProgressCheckRunPayload({
      workspaceId: 'ws-1', applicationId: 'app-1', runId: 'run-xyz',
      templateId: 'tpl-1', runUrl: 'https://app/x',
      buildMetadata: { commitSha: 'abc', repo: 'org/repo' },
    })
    expect(result!.externalId).toBe('run-xyz')
    expect(result!.repo).toBe('org/repo')
    expect(result!.headSha).toBe('abc')
    // The in-progress title is vendor-neutral.
    expect(result!.output.title.toLowerCase()).not.toContain('playwright')
  })
})

// ── reporter.onRunStart ─────────────────────────────────────────────────

describe('checkRunReporter.onRunStart', () => {
  it('POSTs an in-progress Check Run and stamps externalCheckRunId on the run', async () => {
    findOneByWorkspaceAndProvider.mockResolvedValueOnce(integration())
    createCheckRun.mockResolvedValueOnce(98765)

    await checkRunReporter.onRunStart!({
      workspaceId: 'ws-1', applicationId: 'app-1', runId: 'run-1',
      templateId: 'tpl-1', runUrl: 'https://app/runs/run-1',
      buildMetadata: { commitSha: 'abc123', repo: 'org/repo' },
    })

    expect(createCheckRun).toHaveBeenCalledOnce()
    const [installationId, input] = createCheckRun.mock.calls[0] as [number, Record<string, unknown>]
    expect(installationId).toBe(1234)
    expect(input.repoFullName).toBe('org/repo')
    expect(input.headSha).toBe('abc123')
    expect(input.status).toBe('in_progress')
    expect(input.externalId).toBe('run-1')

    expect(setExternalCheckRunId).toHaveBeenCalledWith('run-1', { provider: 'github', id: 98765 })
  })

  it('skips silently when the workspace has no GitHub integration', async () => {
    findOneByWorkspaceAndProvider.mockResolvedValueOnce(null)
    await checkRunReporter.onRunStart!({
      workspaceId: 'ws-1', applicationId: 'app-1', runId: 'run-1',
      templateId: 'tpl-1', runUrl: 'https://app/x',
      buildMetadata: { commitSha: 'abc', repo: 'org/repo' },
    })
    expect(createCheckRun).not.toHaveBeenCalled()
    expect(setExternalCheckRunId).not.toHaveBeenCalled()
  })

  it('skips silently when buildMetadata lacks commitSha/repo', async () => {
    findOneByWorkspaceAndProvider.mockResolvedValueOnce(integration())
    await checkRunReporter.onRunStart!({
      workspaceId: 'ws-1', applicationId: 'app-1', runId: 'run-1',
      templateId: 'tpl-1', runUrl: 'https://app/x',
      buildMetadata: { repo: 'org/repo' }, // no commitSha
    })
    expect(createCheckRun).not.toHaveBeenCalled()
  })

  it('does not throw when createCheckRun rejects (best-effort)', async () => {
    findOneByWorkspaceAndProvider.mockResolvedValueOnce(integration())
    createCheckRun.mockRejectedValueOnce(new Error('GitHub API down'))
    await expect(checkRunReporter.onRunStart!({
      workspaceId: 'ws-1', applicationId: 'app-1', runId: 'run-1',
      templateId: 'tpl-1', runUrl: 'https://app/x',
      buildMetadata: { commitSha: 'abc', repo: 'org/repo' },
    })).resolves.toBeUndefined()
    expect(setExternalCheckRunId).not.toHaveBeenCalled()
  })

  it('does not throw when persisting externalCheckRunId rejects (best-effort)', async () => {
    findOneByWorkspaceAndProvider.mockResolvedValueOnce(integration())
    createCheckRun.mockResolvedValueOnce(7)
    setExternalCheckRunId.mockRejectedValueOnce(new Error('DB down'))
    await expect(checkRunReporter.onRunStart!({
      workspaceId: 'ws-1', applicationId: 'app-1', runId: 'run-1',
      templateId: 'tpl-1', runUrl: 'https://app/x',
      buildMetadata: { commitSha: 'abc', repo: 'org/repo' },
    })).resolves.toBeUndefined()
  })
})

// ── reporter.dispatch ───────────────────────────────────────────────────

describe('checkRunReporter.dispatch', () => {
  it('PATCHes the Check Run anchored at run-start with the terminal conclusion', async () => {
    findOneByWorkspaceAndProvider.mockResolvedValueOnce(integration())
    findById.mockResolvedValueOnce({ externalCheckRunId: { provider: 'github', id: 555 } })

    await checkRunReporter.dispatch({
      workspaceId: 'ws-1', applicationId: 'app-1', runId: 'run-1',
      templateId: 'tpl-1', status: 'failed',
      runUrl: 'https://app/x',
      summary: { passed: 1, failed: 2, skipped: 0, total: 3 },
      buildMetadata: { commitSha: 'abc', repo: 'org/repo' },
    })

    expect(updateCheckRun).toHaveBeenCalledOnce()
    const [installationId, input] = updateCheckRun.mock.calls[0] as [number, Record<string, unknown>]
    expect(installationId).toBe(1234)
    expect(input.repoFullName).toBe('org/repo')
    expect(input.checkRunId).toBe(555)
    expect(input.status).toBe('completed')
    expect(input.conclusion).toBe('failure')
    expect(Array.isArray(input.actions)).toBe(true)
  })

  it('skips silently when externalCheckRunId was never stamped (onRunStart did not land)', async () => {
    findOneByWorkspaceAndProvider.mockResolvedValueOnce(integration())
    findById.mockResolvedValueOnce({}) // no externalCheckRunId

    await checkRunReporter.dispatch({
      workspaceId: 'ws-1', applicationId: 'app-1', runId: 'run-1',
      templateId: 'tpl-1', status: 'failed', runUrl: 'https://app/x',
      buildMetadata: { commitSha: 'abc', repo: 'org/repo' },
    })

    expect(updateCheckRun).not.toHaveBeenCalled()
  })

  it('does not throw when updateCheckRun rejects (best-effort)', async () => {
    findOneByWorkspaceAndProvider.mockResolvedValueOnce(integration())
    findById.mockResolvedValueOnce({ externalCheckRunId: { provider: 'github', id: 1 } })
    updateCheckRun.mockRejectedValueOnce(new Error('GitHub API down'))

    await expect(checkRunReporter.dispatch({
      workspaceId: 'ws-1', applicationId: 'app-1', runId: 'run-1',
      templateId: 'tpl-1', status: 'failed', runUrl: 'https://app/x',
      buildMetadata: { commitSha: 'abc', repo: 'org/repo' },
    })).resolves.toBeUndefined()
  })

  it('skips silently when buildMetadata is absent', async () => {
    findOneByWorkspaceAndProvider.mockResolvedValueOnce(integration())
    await checkRunReporter.dispatch({
      workspaceId: 'ws-1', applicationId: 'app-1', runId: 'run-1',
      templateId: 'tpl-1', status: 'failed', runUrl: 'https://app/x',
      buildMetadata: undefined,
    })
    expect(updateCheckRun).not.toHaveBeenCalled()
  })

  it('passes the success conclusion through without action buttons', async () => {
    findOneByWorkspaceAndProvider.mockResolvedValueOnce(integration())
    findById.mockResolvedValueOnce({ externalCheckRunId: { provider: 'github', id: 9 } })

    await checkRunReporter.dispatch({
      workspaceId: 'ws-1', applicationId: 'app-1', runId: 'run-1',
      templateId: 'tpl-1', status: 'completed', runUrl: 'https://app/x',
      summary: { passed: 5, failed: 0, skipped: 0, total: 5 },
      buildMetadata: { commitSha: 'abc', repo: 'org/repo' },
    })

    expect(updateCheckRun).toHaveBeenCalledOnce()
    const [, input] = updateCheckRun.mock.calls[0] as [number, Record<string, unknown>]
    expect(input.conclusion).toBe('success')
    expect(input.actions).toBeUndefined()
  })
})
