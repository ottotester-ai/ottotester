/**
 * Outbound GitHub issues: a 403 is a rate limit only when the shared rule
 * says so (`retry-after`, or no requests left), and a write refusal
 * otherwise, even with quota left. Repository ids resolve to current names.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  githubProvider,
  repositoryNameById,
  repositoryIdByName,
  IssueRateLimitedError,
  IssueWriteRefusedError,
} from '@server/infrastructure/issueTracking/github.js'

const fetchMock = vi.fn()

function reply(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers })
}

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => vi.unstubAllGlobals())

const create = () => githubProvider.createIssue('acme/web', 't', 'title', 'body', ['x'])

describe('createIssue on a 403', () => {
  it('is a write refusal when quota headers show quota left', async () => {
    fetchMock.mockResolvedValue(reply(403, { message: 'Resource not accessible by integration' }, {
      'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': '1900000000',
    }))
    await expect(create()).rejects.toBeInstanceOf(IssueWriteRefusedError)
  })

  it('is a write refusal with no quota headers at all', async () => {
    fetchMock.mockResolvedValue(reply(403, { message: 'Resource not accessible by personal access token' }))
    await expect(create()).rejects.toBeInstanceOf(IssueWriteRefusedError)
  })

  it('is a rate limit when no requests are left', async () => {
    fetchMock.mockResolvedValue(reply(403, {}, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1900000000' }))
    await expect(create()).rejects.toBeInstanceOf(IssueRateLimitedError)
  })

  it('is a rate limit on a secondary limit (retry-after)', async () => {
    fetchMock.mockResolvedValue(reply(403, {}, { 'retry-after': '60', 'x-ratelimit-remaining': '4000' }))
    await expect(create()).rejects.toBeInstanceOf(IssueRateLimitedError)
  })
})

describe('repository lookups', () => {
  it('resolves an id to its current name', async () => {
    fetchMock.mockResolvedValue(reply(200, { id: 123, full_name: 'acme/storefront' }))
    await expect(repositoryNameById('123', 't')).resolves.toBe('acme/storefront')
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.github.com/repositories/123')
  })

  it("returns null for an id the sign-in can't see", async () => {
    fetchMock.mockResolvedValue(reply(404, {}))
    await expect(repositoryNameById('123', 't')).resolves.toBeNull()
  })

  it('refuses a non-numeric id without calling GitHub', async () => {
    await expect(repositoryNameById('acme/web', 't')).resolves.toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('resolves a name to its id', async () => {
    fetchMock.mockResolvedValue(reply(200, { id: 123, full_name: 'acme/web' }))
    await expect(repositoryIdByName('acme/web', 't')).resolves.toBe('123')
  })
})
