/**
 * orgAuditView — security + projection tests.
 *
 * These pin the trust-boundary guarantees, not just behavior:
 *   - default-deny (anything not whitelisted → null, including a
 *     made-up "future" key),
 *   - NO whitelisted action ever emits before/after/meta/targetId,
 *   - credential payloads never appear in the rendered row,
 *   - non-member actors render as "System",
 *   - every whitelisted key is a real catalog action and no known
 *     sensitive key is on the whitelist.
 */
import { describe, it, expect } from 'vitest'
import { AUDIT_ACTIONS } from '@server/infrastructure/audit/actions.js'
import type { AuditEvent } from '@server/infrastructure/audit/repo.js'
import {
  ORG_VISIBLE_ACTION_KEYS,
  orgVisibleActionKeysForCategory,
  toOrgAuditRow,
  type OrgAuditViewContext,
} from '../orgAuditView.js'

/** Build a minimal AuditEvent for a given action. */
function ev(action: string, extra: Partial<AuditEvent> = {}): AuditEvent {
  return {
    _id: 'evt_1' as unknown as AuditEvent['_id'],
    ts: new Date('2026-06-02T14:32:00Z'),
    actorUserId: 'u_alice',
    action,
    targetType: 'member',
    targetId: 't_1',
    result: 'success',
    createdAt: new Date('2026-06-02T14:32:00Z'),
    updatedAt: new Date('2026-06-02T14:32:00Z'),
    ...extra,
  } as AuditEvent
}

const ctx: OrgAuditViewContext = {
  // Total resolver: member name, "System" for the automated sentinel,
  // "OttoTester support" for any other (non-member human) actor.
  actorName: (id) =>
    id === 'u_alice'
      ? 'Alice Chen'
      : id === 'u_dana'
        ? 'Dana Lee'
        : id === 'system'
          ? 'System'
          : 'OttoTester support',
  subjectName: (type, id) => {
    if (type === 'member' && id === 'm_dana') return 'Dana Lee'
    if (type === 'workspace' && id === 'w_web') return 'Web App'
    if (type === 'variant' && id === 'v_prod') return 'Checkout / Prod'
    return undefined
  },
}

/** The only keys a rendered row may carry. */
const ALLOWED_ROW_KEYS = ['id', 'ts', 'actor', 'category', 'action', 'description', 'result'].sort()

describe('toOrgAuditRow — default-deny', () => {
  const DENIED = [
    'superadmin.access',
    'superadmin.grant_created',
    'impersonation.started',
    'auth.password_changed',
    'auth.session_revoked',
    'user.list_viewed',
    'invitation.list_viewed',
    'pricing.updated',
    'appSettings.updated',
    'prompt.published',
    'rag.inspector_query',
    'billing.usage_recomputed',
    'billing.plan_published',
    'definitely.not_a_real_future_action', // unknown key → denied by default
  ]
  it.each(DENIED)('returns null for denied/unknown action %s', (action) => {
    expect(toOrgAuditRow(ev(action), ctx)).toBeNull()
  })
})

describe('toOrgAuditRow — no whitelisted action leaks a raw payload', () => {
  it.each([...ORG_VISIBLE_ACTION_KEYS])(
    'row for %s carries only safe fields (no before/after/meta/targetId)',
    (action) => {
      const row = toOrgAuditRow(
        ev(action, {
          targetId: 'RAW_TARGET_ID',
          before: { role: 'tester', secret: 'LEAKVALUE' },
          after: { role: 'admin', secret: 'LEAKVALUE' },
          meta: { channelName: 'qa', credentialIds: ['LEAKVALUE'], secret: 'LEAKVALUE' },
        }),
        ctx,
      )
      expect(row).not.toBeNull()
      // Exactly the allowed key set — nothing else rides along.
      expect(Object.keys(row!).sort()).toEqual(ALLOWED_ROW_KEYS)
      // And no raw payload value / raw target id bleeds into the row.
      expect(JSON.stringify(row)).not.toContain('LEAKVALUE')
      expect(JSON.stringify(row)).not.toContain('RAW_TARGET_ID')
    },
  )
})

describe('toOrgAuditRow — description derivation', () => {
  it('derives a role change from before/after without shipping them', () => {
    const row = toOrgAuditRow(
      ev('member.role_changed', {
        targetId: 'm_dana',
        before: { role: 'tester' },
        after: { role: 'admin' },
      }),
      ctx,
    )
    expect(row?.description).toBe("Changed Dana Lee's role from Tester to Admin")
    // The raw before/after objects are read to derive the sentence but
    // never shipped (the word "role" legitimately appears in the prose;
    // assert structurally instead).
    expect(row).not.toHaveProperty('before')
    expect(row).not.toHaveProperty('after')
  })

  it('surfaces the invitee email on member.invited', () => {
    const row = toOrgAuditRow(ev('member.invited', { meta: { email: 'maria@acme.com' } }), ctx)
    expect(row?.description).toBe('Invited maria@acme.com to the organization')
  })

  it('credential.read names the variant but never the credential payload', () => {
    const row = toOrgAuditRow(
      ev('credential.read', {
        targetType: 'variant_test_data',
        targetId: 'v_prod',
        actorUserId: 'u_dana',
        meta: { credentialIds: ['c1', 'c2'], roles: ['shopper'] },
      }),
      ctx,
    )
    expect(row?.description).toBe('Read credentials for variant Checkout / Prod')
    expect(JSON.stringify(row)).not.toContain('c1')
    expect(JSON.stringify(row)).not.toContain('shopper')
  })

  it('falls back to a generic noun when a name does not resolve', () => {
    const row = toOrgAuditRow(ev('member.removed', { targetId: 'unknown_id' }), ctx)
    expect(row?.description).toBe('Removed a member from the organization')
  })
})

describe('toOrgAuditRow — actor anonymization', () => {
  it('renders a non-member / system actor as "System"', () => {
    const row = toOrgAuditRow(
      ev('slack.delivery_failed', {
        actorUserId: 'system',
        targetType: 'slack_integration',
        result: 'failure',
        meta: { channelName: 'qa-alerts', eventType: 'run.failed', error: 'channel_not_found' },
      }),
      ctx,
    )
    expect(row?.actor).toBe('System')
    expect(row?.description).toBe('Slack delivery failed to #qa-alerts (run failed)')
    expect(row?.result).toBe('failure')
    expect(JSON.stringify(row)).not.toContain('channel_not_found') // raw error not surfaced
  })
})

describe('orgVisibleActionKeysForCategory', () => {
  it('returns the whitelisted keys for a category — always a subset of the whitelist', () => {
    const members = orgVisibleActionKeysForCategory('members')
    expect(members.length).toBeGreaterThan(0)
    expect(members.every((k) => k.startsWith('member.'))).toBe(true)
    expect(members.every((k) => ORG_VISIBLE_ACTION_KEYS.includes(k))).toBe(true)
  })
  it('returns [] for an unknown category (never widens past the whitelist)', () => {
    expect(orgVisibleActionKeysForCategory('bogus')).toEqual([])
  })
})

describe('whitelist integrity', () => {
  // `as const` on AUDIT_ACTIONS makes Object.values infer a literal union;
  // widen to Set<string> so `.has(key: string)` typechecks.
  const ALL_CATALOG_ACTIONS = new Set<string>(
    Object.values(AUDIT_ACTIONS).flatMap((group) => Object.values(group)),
  )

  it('every whitelisted key is a real catalog action (no typos)', () => {
    for (const key of ORG_VISIBLE_ACTION_KEYS) {
      expect(ALL_CATALOG_ACTIONS.has(key), `${key} is not in AUDIT_ACTIONS`).toBe(true)
    }
  })

  it('no known-sensitive action is whitelisted', () => {
    const MUST_BE_HIDDEN = [
      'superadmin.access',
      'superadmin.grant_created',
      'superadmin.grant_revoked',
      'impersonation.started',
      'impersonation.stopped',
      'auth.password_changed',
      'auth.password_reset_link_created',
      'auth.session_revoked',
      'user.list_viewed',
      'user.detail_viewed',
      'invitation.list_viewed',
      'pricing.updated',
      'appSettings.updated',
      'billing.usage_recomputed',
      'billing.tier_defaults_changed',
      'billing.plan_created',
      'billing.plan_edited',
      'billing.plan_renamed',
      'billing.plan_published',
    ]
    const whitelisted = new Set(ORG_VISIBLE_ACTION_KEYS)
    for (const key of MUST_BE_HIDDEN) {
      expect(whitelisted.has(key), `${key} must NOT be whitelisted`).toBe(false)
    }
  })
})
