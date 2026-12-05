/**
 * orgAuditReader — read use-case wiring tests.
 *
 * Mocks the audit repo + the three name resolvers; uses the REAL
 * orgAuditView (policy + projection) so this also covers the integration
 * between the reader and Slice 1. Pins: the org scope + whitelist are
 * pushed into the query, names resolve into rows, the automated sentinel
 * renders "System", payloads never leak, and pagination clamps.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ORG_VISIBLE_ACTION_KEYS } from '../orgAuditView.js'

const auditState = vi.hoisted(() => ({ query: vi.fn() }))
vi.mock('@server/infrastructure/audit/repo.js', () => ({
  auditRepo: { query: auditState.query, record: vi.fn(), count: vi.fn() },
}))

const usersState = vi.hoisted(() => ({ resolveUsersByIds: vi.fn() }))
vi.mock('@server/infrastructure/users/index.js', () => ({
  resolveUsersByIds: usersState.resolveUsersByIds,
}))

const wsState = vi.hoisted(() => ({ get: vi.fn() }))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  getWorkspacesByIdsIncludingDeleted: wsState.get,
}))

const variantState = vi.hoisted(() => ({ findManyByIds: vi.fn() }))
vi.mock('@server/domain/variants/variantRepository.js', () => ({
  findManyByIds: variantState.findManyByIds,
}))

const memberState = vi.hoisted(() => ({ listMemberUserIdsForOrg: vi.fn() }))
vi.mock('@server/domain/orgs/orgRepository.js', () => ({
  listMemberUserIdsForOrg: memberState.listMemberUserIdsForOrg,
}))

const { readOrgAuditLog } = await import('../orgAuditReader.js')

function event(overrides: Record<string, unknown>) {
  return {
    _id: 'evt_1',
    ts: new Date('2026-06-03T10:00:00Z'),
    actorUserId: 'u_alice',
    action: 'org.updated',
    targetType: 'org',
    targetId: 'org-1',
    result: 'success',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }
}

beforeEach(() => {
  auditState.query.mockReset().mockResolvedValue([])
  usersState.resolveUsersByIds.mockReset().mockResolvedValue({})
  wsState.get.mockReset().mockResolvedValue([])
  variantState.findManyByIds.mockReset().mockResolvedValue([])
  memberState.listMemberUserIdsForOrg.mockReset().mockResolvedValue([])
})

describe('readOrgAuditLog — scope + whitelist + pagination', () => {
  it('scopes by actorOrgId and pushes the whitelist into the query', async () => {
    await readOrgAuditLog('org-1')
    const [filter, opts] = auditState.query.mock.calls[0]
    expect(filter.actorOrgId).toBe('org-1')
    expect(filter.actionIn).toEqual(ORG_VISIBLE_ACTION_KEYS)
    expect(opts).toMatchObject({ limit: 50, offset: 0, sortDir: 'desc' })
  })

  it('clamps limit to the max and floors a negative offset', async () => {
    const page = await readOrgAuditLog('org-1', { limit: 9999, offset: -5 })
    const [, opts] = auditState.query.mock.calls[0]
    expect(opts.limit).toBe(200)
    expect(opts.offset).toBe(0)
    expect(page).toMatchObject({ limit: 200, offset: 0 })
  })

  it('passes since/until through', async () => {
    const since = new Date('2026-06-01T00:00:00Z')
    await readOrgAuditLog('org-1', { since })
    expect(auditState.query.mock.calls[0][0].since).toBe(since)
  })

  it('narrows actionIn to a category\'s keys', async () => {
    await readOrgAuditLog('org-1', { category: 'members' })
    const [filter] = auditState.query.mock.calls[0]
    expect(filter.actionIn.length).toBeLessThan(ORG_VISIBLE_ACTION_KEYS.length)
    expect(filter.actionIn.every((k: string) => k.startsWith('member.'))).toBe(true)
  })

  it('ignores an unknown category — falls back to the full whitelist', async () => {
    await readOrgAuditLog('org-1', { category: 'bogus' })
    expect(auditState.query.mock.calls[0][0].actionIn).toEqual(ORG_VISIBLE_ACTION_KEYS)
  })

  it('passes actorUserIds through as actorUserIdIn', async () => {
    await readOrgAuditLog('org-1', { actorUserIds: ['u_x', 'u_y'] })
    expect(auditState.query.mock.calls[0][0].actorUserIdIn).toEqual(['u_x', 'u_y'])
  })

  it('short-circuits to an empty (clamped) page without querying when actorUserIds is empty', async () => {
    const page = await readOrgAuditLog('org-1', { actorUserIds: [], limit: 0 })
    expect(page.rows).toEqual([])
    expect(page.limit).toBe(1) // clamping still applied (0 → min 1)
    expect(auditState.query).not.toHaveBeenCalled()
  })
})

describe('readOrgAuditLog — resolution + redaction', () => {
  it('resolves actor + subject names into a member.role_changed row', async () => {
    auditState.query.mockResolvedValue([
      event({
        action: 'member.role_changed',
        actorUserId: 'u_alice',
        targetType: 'member',
        targetId: 'm_dana',
        before: { role: 'tester' },
        after: { role: 'admin' },
      }),
    ])
    usersState.resolveUsersByIds.mockResolvedValue({
      u_alice: { name: 'Alice Chen' },
      m_dana: { name: 'Dana Lee' },
    })
    memberState.listMemberUserIdsForOrg.mockResolvedValue(['u_alice']) // actor is a member
    const { rows } = await readOrgAuditLog('org-1')
    expect(rows[0].actor).toBe('Alice Chen')
    expect(rows[0].description).toBe("Changed Dana Lee's role from Tester to Admin")
    expect(rows[0]).not.toHaveProperty('before')
    expect(rows[0]).not.toHaveProperty('after')
  })

  it('anonymizes a resolvable NON-member actor (e.g. a superadmin) as "OttoTester support"', async () => {
    auditState.query.mockResolvedValue([
      event({ action: 'org.created', actorUserId: 'u_super', targetType: 'org', targetId: 'org-1' }),
    ])
    // The superadmin's user record resolves a real name/email...
    usersState.resolveUsersByIds.mockResolvedValue({
      u_super: { name: 'Sam Superadmin', email: 'sam@ottotester.ai' },
    })
    // ...but they are NOT a member of this org.
    memberState.listMemberUserIdsForOrg.mockResolvedValue([])
    const { rows } = await readOrgAuditLog('org-1')
    expect(rows[0].actor).toBe('OttoTester support')
    expect(JSON.stringify(rows[0])).not.toContain('Sam Superadmin')
    expect(JSON.stringify(rows[0])).not.toContain('sam@ottotester.ai')
  })

  it('renders the automated sentinel as "System" and leaks no Slack internals', async () => {
    auditState.query.mockResolvedValue([
      event({
        action: 'slack.delivery_failed',
        actorUserId: 'system',
        targetType: 'slack_integration',
        targetId: 'si_1',
        result: 'failure',
        meta: { channelName: 'qa-alerts', eventType: 'run.failed', error: 'channel_not_found' },
      }),
    ])
    const { rows } = await readOrgAuditLog('org-1')
    expect(rows[0].actor).toBe('System')
    expect(rows[0].description).toBe('Slack delivery failed to #qa-alerts (run failed)')
    expect(JSON.stringify(rows[0])).not.toContain('channel_not_found')
    // No org-member actor / system actor → no user lookup needed.
    expect(usersState.resolveUsersByIds).not.toHaveBeenCalled()
  })

  it('names the variant on credential.read without leaking the credential payload', async () => {
    auditState.query.mockResolvedValue([
      event({
        action: 'credential.read',
        actorUserId: 'u_dana',
        targetType: 'variant_test_data',
        targetId: 'v_prod',
        meta: { credentialIds: ['c1', 'c2'], roles: ['shopper'] },
      }),
    ])
    usersState.resolveUsersByIds.mockResolvedValue({ u_dana: { name: 'Dana Lee' } })
    variantState.findManyByIds.mockResolvedValue([{ _id: 'v_prod', name: 'Checkout / Prod' }])
    const { rows } = await readOrgAuditLog('org-1')
    expect(rows[0].description).toBe('Read credentials for variant Checkout / Prod')
    expect(variantState.findManyByIds).toHaveBeenCalledWith(['v_prod'])
    expect(JSON.stringify(rows[0])).not.toContain('c1')
    expect(JSON.stringify(rows[0])).not.toContain('shopper')
  })
})
