/**
 * `enqueueIssueIngest` — the trigger-agnostic enqueue.
 * Soft-failure policy: dedups on a pending row, maps an E11000 race to
 * `already-queued`, and NEVER throws.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const repo = vi.hoisted(() => ({ enqueueExternalIssueProposal: vi.fn(), hasPendingForIssue: vi.fn() }))
vi.mock('@server/domain/candidateTests/externalIssueProposalOutboxRepository.js', () => ({
  enqueueExternalIssueProposal: (...a: unknown[]) => repo.enqueueExternalIssueProposal(...a),
  hasPendingForIssue: (...a: unknown[]) => repo.hasPendingForIssue(...a),
}))

const { enqueueIssueIngest } = await import('@server/application/externalIssueProposer/enqueue.js')

const INPUT = {
  workspaceId: 'ws-1', applicationId: 'app-1', provider: 'jira', connectionId: 'c-1',
  projectId: 'p-1', externalId: '100', displayKey: 'PROJ-1', issueType: '10', revisionToken: 'rev-1',
}

beforeEach(() => {
  vi.clearAllMocks()
  repo.hasPendingForIssue.mockResolvedValue(false)
  repo.enqueueExternalIssueProposal.mockResolvedValue({})
})

describe('enqueueIssueIngest', () => {
  it('enqueues when no pending row exists', async () => {
    expect(await enqueueIssueIngest(INPUT)).toEqual({ kind: 'enqueued' })
    expect(repo.enqueueExternalIssueProposal).toHaveBeenCalledWith(expect.objectContaining({ externalId: '100', provider: 'jira' }))
  })

  it('returns already-queued (and does not enqueue) when a pending row exists', async () => {
    repo.hasPendingForIssue.mockResolvedValue(true)
    expect(await enqueueIssueIngest(INPUT)).toEqual({ kind: 'already-queued' })
    expect(repo.enqueueExternalIssueProposal).not.toHaveBeenCalled()
  })

  it('maps an E11000 race to already-queued', async () => {
    repo.enqueueExternalIssueProposal.mockRejectedValue({ code: 11000 })
    expect(await enqueueIssueIngest(INPUT)).toEqual({ kind: 'already-queued' })
  })

  it('never throws — returns enqueue-failed on a real error', async () => {
    repo.enqueueExternalIssueProposal.mockRejectedValue(new Error('mongo down'))
    const r = await enqueueIssueIngest(INPUT)
    expect(r.kind).toBe('enqueue-failed')
    expect(r.reason).toContain('mongo down')
  })
})
