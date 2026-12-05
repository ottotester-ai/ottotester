/**
 * auditCategories — shared category resolution.
 * Pins the action-prefix → category mapping (admin) and the
 * server-key → category mapping (customer), plus the safe "Other"
 * fallback so a new/unknown action never throws or renders blank.
 */
import { describe, it, expect } from 'vitest'
import { categoryForAction, categoryMetaByKey } from '../auditCategories'

describe('categoryForAction (admin — by action prefix)', () => {
  it.each([
    ['member.role_changed', 'Members'],
    ['org.updated', 'Organization'],
    ['workspaceMember.granted', 'Workspaces'],
    ['team.created', 'Teams'],
    ['credential.read', 'Test data'],
    ['slack.delivery_failed', 'Integrations'],
    ['billing.plan_assigned', 'Billing'],
    ['superadmin.access', 'Security'],
    ['impersonation.started', 'Security'],
    ['auth.password_changed', 'Security'],
    ['user.list_viewed', 'Users'],
    ['pricing.updated', 'System'],
    ['prompt.published', 'System'],
    ['rag.inspector_query', 'System'],
  ])('maps %s → %s', (action, label) => {
    expect(categoryForAction(action).label).toBe(label)
  })

  it('falls back to "Other" for an unknown / malformed prefix', () => {
    expect(categoryForAction('quantum.entangled').label).toBe('Other')
    expect(categoryForAction('').label).toBe('Other')
  })
})

describe('categoryMetaByKey (customer — by server category key)', () => {
  it('maps the server category keys to labels', () => {
    expect(categoryMetaByKey('members').label).toBe('Members')
    expect(categoryMetaByKey('test-data').label).toBe('Test data')
    expect(categoryMetaByKey('integrations').label).toBe('Integrations')
  })

  it('falls back to "Other" for an unknown key', () => {
    expect(categoryMetaByKey('nope').label).toBe('Other')
  })

  it('every customer-visible category has a non-empty badge className', () => {
    for (const k of ['members', 'workspaces', 'teams', 'organization', 'test-data', 'integrations']) {
      expect(categoryMetaByKey(k).className.length).toBeGreaterThan(0)
    }
  })
})
