/**
 * `reportFailuresToIssueTracker`: it signs in through the workspace's GitHub
 * Issues connection, opens the issue in the app's picked repository under
 * that repository's current name, files under the same labels with the
 * same duplicate check as before, and words a refusal for the sign-in in use.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  findById: vi.fn(),
  resolveWorkspaceConnection: vi.fn(),
  findOpenIssue: vi.fn(),
  createIssue: vi.fn(),
  repositoryNameById: vi.fn(),
}))

vi.mock('@server/domain/applications/applicationRepository.js', () => ({ findById: h.findById }))
vi.mock('@server/application/issueTracking/index.js', () => ({
  resolveWorkspaceConnection: h.resolveWorkspaceConnection,
}))
vi.mock('@server/infrastructure/issueTracking/index.js', () => ({
  getProvider: () => ({ findOpenIssue: h.findOpenIssue, createIssue: h.createIssue }),
}))
vi.mock('@server/infrastructure/issueTracking/github.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/infrastructure/issueTracking/github.js')>()),
  repositoryNameById: h.repositoryNameById,
}))

import { reportFailuresToIssueTracker, APP_CANNOT_WRITE_ISSUES } from '../issueReporter.js'
import { IssueRateLimitedError, IssueWriteRefusedError } from '@server/infrastructure/issueTracking/github.js'
import { SignInUnavailableError } from '@server/infrastructure/issueTracking/inbound.js'

const failure = { name: 'User signs in', testCaseId: 'tc-1', error: 'boom' }
const APP_CONN = { connectionId: 'c1', provider: 'github', credentials: { token: 'install-token' } }
const TOKEN_CONN = { ...APP_CONN, signIn: 'token', credentials: { token: 'pat' } }

function run(failures = [failure]) {
  const lines: Array<[string, string]> = []
  return reportFailuresToIssueTracker({
    applicationId: 'a',
    runId: 'r',
    failures,
    log: (level, msg) => lines.push([level, msg]),
  }).then((created) => ({ created, lines }))
}

beforeEach(() => {
  vi.clearAllMocks()
  h.findById.mockResolvedValue({ _id: 'a', workspaceId: 'ws1', failedTestRepositoryId: '123' })
  h.resolveWorkspaceConnection.mockResolvedValue(APP_CONN)
  h.repositoryNameById.mockResolvedValue('acme/shop-web')
  h.createIssue.mockResolvedValue({ url: 'https://example.com/1' })
  h.findOpenIssue.mockResolvedValue(null)
})

describe('reportFailuresToIssueTracker', () => {
  it("opens the issue in the picked repository through the workspace's connection", async () => {
    const { created } = await run()

    expect(created).toBe(1)
    expect(h.resolveWorkspaceConnection).toHaveBeenCalledWith('ws1', 'github')
    expect(h.repositoryNameById).toHaveBeenCalledWith('123', 'install-token')
    const [repo, token, title, body, labels] = h.createIssue.mock.calls[0]
    expect(repo).toBe('acme/shop-web')
    expect(token).toBe('install-token')
    expect(title).toBe('Test failure: User signs in')
    expect(labels).toEqual(['ottotester:tc-1', 'ottotester', 'test-failure'])
    expect(body).toMatch(/_Created by OttoTester_$/)
  })

  it('uses the current name of a renamed repository', async () => {
    h.repositoryNameById.mockResolvedValue('acme/storefront')
    await run()
    expect(h.createIssue.mock.calls[0][0]).toBe('acme/storefront')
  })

  it('files nothing when an issue is open under the current label', async () => {
    h.findOpenIssue.mockImplementation(async (_r: string, _t: string, label: string) =>
      label === 'ottotester:tc-1' ? { url: 'https://example.com/9' } : null)

    const { created } = await run()

    expect(created).toBe(0)
    expect(h.createIssue).not.toHaveBeenCalled()
  })

  it('files nothing when an issue is open under the older label', async () => {
    h.findOpenIssue.mockImplementation(async (_r: string, _t: string, label: string) =>
      label === 'asta:tc-1' ? { url: 'https://example.com/8' } : null)

    const { created } = await run()

    expect(created).toBe(0)
    expect(h.createIssue).not.toHaveBeenCalled()
    expect(h.findOpenIssue.mock.calls.map(c => c[2])).toEqual(['ottotester:tc-1', 'asta:tc-1'])
  })

  it('opens nothing when the app has no repository picked', async () => {
    h.findById.mockResolvedValue({ _id: 'a', workspaceId: 'ws1' })
    const { created, lines } = await run()
    expect(created).toBe(0)
    expect(h.resolveWorkspaceConnection).not.toHaveBeenCalled()
    expect(lines[0][1]).toBe("finish · skipped · no repository is picked for failed-test issues in this app's settings, so no issue was opened")
  })

  it('opens nothing when the workspace has no GitHub Issues connection', async () => {
    h.resolveWorkspaceConnection.mockResolvedValue(null)
    const { created, lines } = await run()
    expect(created).toBe(0)
    expect(lines[0][1]).toMatch(/no GitHub Issues connection/)
  })

  it('opens nothing when the App install is gone', async () => {
    h.resolveWorkspaceConnection.mockRejectedValue(new SignInUnavailableError('not_installed'))
    const { created, lines } = await run()
    expect(created).toBe(0)
    expect(lines[0][1]).toMatch(/GitHub App isn't installed/)
  })

  it('opens nothing when the connection no longer sees the repository', async () => {
    h.repositoryNameById.mockResolvedValue(null)
    const { created, lines } = await run()
    expect(created).toBe(0)
    expect(h.createIssue).not.toHaveBeenCalled()
    expect(lines[0][1]).toMatch(/can't see the picked repository/)
  })

  it('says the App needs write permission, once, when GitHub refuses the write', async () => {
    h.createIssue.mockRejectedValue(new IssueWriteRefusedError('acme/shop-web'))
    const { created, lines } = await run([failure, { ...failure, testCaseId: 'tc-2', name: 'Other' }])
    expect(created).toBe(0)
    expect(h.createIssue).toHaveBeenCalledTimes(1)
    expect(lines.filter(([l]) => l === 'warn').map(([, m]) => m)).toEqual([`finish · refused · ${APP_CANNOT_WRITE_ISSUES.replace(/\.$/, '')}`])
  })

  it("names the connection's token when a token sign-in can't write", async () => {
    h.resolveWorkspaceConnection.mockResolvedValue(TOKEN_CONN)
    h.createIssue.mockRejectedValue(new IssueWriteRefusedError('acme/shop-web'))
    const { lines } = await run()
    expect(lines.at(-1)![1]).toBe(
      "finish · refused · The GitHub Issues connection's token can't write issues in acme/shop-web, so no issue was opened. Update the token on the GitHub card in Workspace Settings",
    )
  })

  it('reports a rate limit as a rate limit, not a permission problem', async () => {
    h.createIssue.mockRejectedValue(new IssueRateLimitedError(new Date()))
    const { lines } = await run()
    expect(lines.at(-1)![1]).toMatch(/slow down/)
    expect(lines.at(-1)![1]).not.toMatch(/permission/)
  })

  it('logs, and never throws, when signing in to GitHub fails', async () => {
    h.resolveWorkspaceConnection.mockRejectedValue(new Error('GitHub is down'))
    const { created, lines } = await run()
    expect(created).toBe(0)
    expect(lines[0][1]).toMatch(/Couldn't sign in to GitHub/)
  })
})
