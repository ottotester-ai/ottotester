/**
 * Unit tests for the pure HTTP-projection of an issue-tracker
 * connection. The schema constraints + encryption-at-
 * rest live in the sibling `*.integration.test.ts` (real Mongoose).
 *
 * The one invariant worth a fast, DB-free test: `toRedactedView` must
 * never carry the secret credential off the server.
 */
import { describe, it, expect } from 'vitest'
import { toRedactedView, type IIssueTrackerConnection } from '@server/domain/issueTrackers/index.js'

function fakeDoc(over: Partial<IIssueTrackerConnection> = {}): IIssueTrackerConnection {
  return {
    _id: 'conn-1',
    workspaceId: 'ws-1',
    provider: 'jira',
    secret: 'enc:v1:ciphertext',
    providerConfig: { baseUrl: 'https://acme.atlassian.net', email: 'ci@acme.com' },
    lastValidatedAt: new Date('2026-07-22T00:00:00.000Z'),
    createdAt: new Date('2026-07-20T00:00:00.000Z'),
    updatedAt: new Date('2026-07-21T00:00:00.000Z'),
    ...over,
  } as unknown as IIssueTrackerConnection
}

describe('toRedactedView', () => {
  it('never exposes the secret, and reports hasSecret instead', () => {
    const v = toRedactedView(fakeDoc())
    expect('secret' in v).toBe(false)
    expect(v.hasSecret).toBe(true)
    expect(v.id).toBe('conn-1')
    expect(v.provider).toBe('jira')
    expect(v.providerConfig).toEqual({ baseUrl: 'https://acme.atlassian.net', email: 'ci@acme.com' })
    expect(v.lastValidatedAt).toBeInstanceOf(Date)
  })

  it('reports hasSecret=false when no secret is set', () => {
    expect(toRedactedView(fakeDoc({ secret: '' as unknown as string })).hasSecret).toBe(false)
  })

  it('does not leak workspaceId (the view is scoped by the request, not the body)', () => {
    const v = toRedactedView(fakeDoc())
    expect('workspaceId' in v).toBe(false)
  })
})
