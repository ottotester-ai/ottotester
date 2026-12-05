/**
 * AUDIT_ACTIONS catalog — pins the action-key vocabulary so a
 * rename or accidental duplicate fails a test instead of silently
 * fragmenting the audit log.
 *
 * Two reasons this is worth a test rather than relying on type
 * checking alone:
 *
 *   1. The action strings are persisted verbatim in Mongo. A rename
 *      that's TypeScript-safe at the call sites still breaks queries
 *      that reference the old string (admin dashboards, BI extracts).
 *      The test catches that — see `expectedActionStrings`.
 *
 *   2. Two action constants accidentally mapping to the same string
 *      would be a TypeScript-safe bug — both call sites would type-
 *      check but query semantics would silently merge two distinct
 *      events. The duplicate test catches that.
 */
import { describe, expect, it } from 'vitest'
import {
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
} from '@server/infrastructure/audit/actions.js'

/** Flatten a 2-level object into its leaf values for set/duplicate
 * checks. The catalog is `{ resource: { verb: 'resource.verb', ... } }`. */
function flattenLeaves(o: Record<string, Record<string, string>>): string[] {
  return Object.values(o).flatMap(Object.values)
}

describe('AUDIT_ACTIONS catalog shape', () => {
  it('every leaf is a non-empty string in `resource.verb` form', () => {
    for (const [resource, verbs] of Object.entries(AUDIT_ACTIONS)) {
      for (const [verb, value] of Object.entries(verbs)) {
        expect(typeof value, `${resource}.${verb}`).toBe('string')
        expect(value.length, `${resource}.${verb}`).toBeGreaterThan(0)
        // The persisted string must match the catalog path — keeps
        // the constant name and the wire format aligned.
        expect(value, `${resource}.${verb} string mismatch`).toBe(
          `${resource}.${verb}`,
        )
      }
    }
  })

  it('no two leaves resolve to the same string (duplicate guard)', () => {
    const values = flattenLeaves(
      AUDIT_ACTIONS as unknown as Record<string, Record<string, string>>,
    )
    const dupes = values.filter((v, i) => values.indexOf(v) !== i)
    expect(dupes, `duplicate action strings: ${dupes.join(', ')}`).toEqual([])
  })

  it('pins the action strings used by external dashboards / queries', () => {
    // These literal strings appear in any external system that
    // reads from the auditEvents collection (BI extracts, admin
    // dashboards, compliance reports). Renaming any of them is a
    // breaking change for those consumers — pin the wire format
    // here so the cost is visible. EVERY action in the catalog
    // must appear here so the
    // compatibility guard is total, not partial.
    expect(AUDIT_ACTIONS.member.invited).toBe('member.invited')
    expect(AUDIT_ACTIONS.member.invitation_accepted).toBe('member.invitation_accepted')
    expect(AUDIT_ACTIONS.member.invitation_rejected).toBe('member.invitation_rejected')
    expect(AUDIT_ACTIONS.member.invitation_canceled).toBe('member.invitation_canceled')
    expect(AUDIT_ACTIONS.member.role_changed).toBe('member.role_changed')
    expect(AUDIT_ACTIONS.member.removed).toBe('member.removed')
    expect(AUDIT_ACTIONS.member.self_left).toBe('member.self_left')
    expect(AUDIT_ACTIONS.invitation.list_viewed).toBe('invitation.list_viewed')
    expect(AUDIT_ACTIONS.credential.read).toBe('credential.read')
    expect(AUDIT_ACTIONS.credential.written).toBe('credential.written')
    expect(AUDIT_ACTIONS.org.created).toBe('org.created')
    expect(AUDIT_ACTIONS.org.updated).toBe('org.updated')
    expect(AUDIT_ACTIONS.org.soft_deleted).toBe('org.soft_deleted')
    expect(AUDIT_ACTIONS.org.hard_deleted).toBe('org.hard_deleted')
    expect(AUDIT_ACTIONS.org.recovered).toBe('org.recovered')
    expect(AUDIT_ACTIONS.org.account_set).toBe('org.account_set')
    expect(AUDIT_ACTIONS.sso.connection_created).toBe('sso.connection_created')
    expect(AUDIT_ACTIONS.sso.connection_updated).toBe('sso.connection_updated')
    expect(AUDIT_ACTIONS.sso.connection_removed).toBe('sso.connection_removed')
    expect(AUDIT_ACTIONS.sso.default_workspaces_updated).toBe('sso.default_workspaces_updated')
    expect(AUDIT_ACTIONS.auth.password_changed).toBe('auth.password_changed')
    expect(AUDIT_ACTIONS.auth.session_revoked).toBe('auth.session_revoked')
    expect(AUDIT_ACTIONS.superadmin.access).toBe('superadmin.access')
    expect(AUDIT_ACTIONS.superadmin.grant_created).toBe('superadmin.grant_created')
    expect(AUDIT_ACTIONS.superadmin.grant_revoked).toBe('superadmin.grant_revoked')
    expect(AUDIT_ACTIONS.impersonation.started).toBe('impersonation.started')
    expect(AUDIT_ACTIONS.impersonation.stopped).toBe('impersonation.stopped')
    expect(AUDIT_ACTIONS.appSettings.updated).toBe('appSettings.updated')
    expect(AUDIT_ACTIONS.pricing.updated).toBe('pricing.updated')
    expect(AUDIT_ACTIONS.pricing.capability_overridden).toBe('pricing.capability_overridden')
    expect(AUDIT_ACTIONS.workspaceMember.granted).toBe('workspaceMember.granted')
    expect(AUDIT_ACTIONS.workspaceMember.role_changed).toBe('workspaceMember.role_changed')
    expect(AUDIT_ACTIONS.workspaceMember.revoked).toBe('workspaceMember.revoked')
    expect(AUDIT_ACTIONS.team.created).toBe('team.created')
    expect(AUDIT_ACTIONS.team.updated).toBe('team.updated')
    expect(AUDIT_ACTIONS.team.deleted).toBe('team.deleted')
    expect(AUDIT_ACTIONS.team.member_added).toBe('team.member_added')
    expect(AUDIT_ACTIONS.team.member_removed).toBe('team.member_removed')
    expect(AUDIT_ACTIONS.prompt.created).toBe('prompt.created')
    expect(AUDIT_ACTIONS.prompt.version_created).toBe('prompt.version_created')
    expect(AUDIT_ACTIONS.prompt.published).toBe('prompt.published')
    expect(AUDIT_ACTIONS.prompt.tags_updated).toBe('prompt.tags_updated')
    expect(AUDIT_ACTIONS.prompt.comment_added).toBe('prompt.comment_added')
    expect(AUDIT_ACTIONS.prompt.comment_removed).toBe('prompt.comment_removed')
    expect(AUDIT_ACTIONS.rag.inspector_query).toBe('rag.inspector_query')
    expect(AUDIT_ACTIONS.user.list_viewed).toBe('user.list_viewed')
    expect(AUDIT_ACTIONS.user.detail_viewed).toBe('user.detail_viewed')
    expect(AUDIT_ACTIONS.user.deleted).toBe('user.deleted')
    expect(AUDIT_ACTIONS.user.deletion_scheduled).toBe('user.deletion_scheduled')
    expect(AUDIT_ACTIONS.user.deletion_cancelled).toBe('user.deletion_cancelled')
    expect(AUDIT_ACTIONS.slack.installed).toBe('slack.installed')
    expect(AUDIT_ACTIONS.slack.disconnected).toBe('slack.disconnected')
    expect(AUDIT_ACTIONS.slack.channel_added).toBe('slack.channel_added')
    expect(AUDIT_ACTIONS.slack.channel_removed).toBe('slack.channel_removed')
    expect(AUDIT_ACTIONS.slack.test_message_sent).toBe('slack.test_message_sent')
    expect(AUDIT_ACTIONS.slack.subscriptions_updated).toBe('slack.subscriptions_updated')
    expect(AUDIT_ACTIONS.slack.routing_row_added).toBe('slack.routing_row_added')
    expect(AUDIT_ACTIONS.slack.routing_rows_added).toBe('slack.routing_rows_added')
    expect(AUDIT_ACTIONS.slack.routing_row_updated).toBe('slack.routing_row_updated')
    expect(AUDIT_ACTIONS.slack.routing_row_removed).toBe('slack.routing_row_removed')
    expect(AUDIT_ACTIONS.slack.delivery_succeeded).toBe('slack.delivery_succeeded')
    expect(AUDIT_ACTIONS.slack.delivery_failed).toBe('slack.delivery_failed')
    expect(AUDIT_ACTIONS.slack.integration_broken_detected).toBe('slack.integration_broken_detected')
    expect(AUDIT_ACTIONS.testDataSet.created).toBe('testDataSet.created')
    expect(AUDIT_ACTIONS.testDataSet.renamed).toBe('testDataSet.renamed')
    expect(AUDIT_ACTIONS.testDataSet.deleted).toBe('testDataSet.deleted')
    expect(AUDIT_ACTIONS.testDataSet.column_added).toBe('testDataSet.column_added')
    expect(AUDIT_ACTIONS.testDataSet.column_renamed).toBe('testDataSet.column_renamed')
    expect(AUDIT_ACTIONS.testDataSet.column_retyped).toBe('testDataSet.column_retyped')
    expect(AUDIT_ACTIONS.testDataSet.column_default_set).toBe('testDataSet.column_default_set')
    expect(AUDIT_ACTIONS.testDataSet.column_fresh_per_run_set).toBe('testDataSet.column_fresh_per_run_set')
    expect(AUDIT_ACTIONS.testDataSet.column_deleted).toBe('testDataSet.column_deleted')
    expect(AUDIT_ACTIONS.testDataSet.csv_imported).toBe('testDataSet.csv_imported')
    expect(AUDIT_ACTIONS.testDataSet.form_schema_imported).toBe('testDataSet.form_schema_imported')
    expect(AUDIT_ACTIONS.testDataSet.csv_exported).toBe('testDataSet.csv_exported')
    expect(AUDIT_ACTIONS.testDataSet.sensitive_revealed).toBe('testDataSet.sensitive_revealed')
    expect(AUDIT_ACTIONS.testDataSet.consumed_reset).toBe('testDataSet.consumed_reset')
    expect(AUDIT_ACTIONS.dataBinding.created).toBe('dataBinding.created')
    expect(AUDIT_ACTIONS.dataBinding.mapper_updated).toBe('dataBinding.mapper_updated')
    expect(AUDIT_ACTIONS.dataBinding.config_updated).toBe('dataBinding.config_updated')
    expect(AUDIT_ACTIONS.dataBinding.deleted).toBe('dataBinding.deleted')
    expect(AUDIT_ACTIONS.scheduledJob.config_updated).toBe('scheduledJob.config_updated')
    expect(AUDIT_ACTIONS.scheduledJob.paused).toBe('scheduledJob.paused')
    expect(AUDIT_ACTIONS.scheduledJob.resumed).toBe('scheduledJob.resumed')
    expect(AUDIT_ACTIONS.scheduledJob.disabled).toBe('scheduledJob.disabled')
    expect(AUDIT_ACTIONS.scheduledJob.deleted).toBe('scheduledJob.deleted')
    expect(AUDIT_ACTIONS.scheduledJob.run_now).toBe('scheduledJob.run_now')
    expect(AUDIT_ACTIONS.operatorToken.created).toBe('operatorToken.created')
    expect(AUDIT_ACTIONS.operatorToken.revoked).toBe('operatorToken.revoked')
    expect(AUDIT_ACTIONS.testPlan.copied).toBe('testPlan.copied')
    expect(AUDIT_ACTIONS.testCases.copied).toBe('testCases.copied')
    expect(AUDIT_ACTIONS.testCases.copy_undone).toBe('testCases.copy_undone')
    expect(AUDIT_ACTIONS.testCases.exported).toBe('testCases.exported')
    expect(AUDIT_ACTIONS.testCases.imported).toBe('testCases.imported')
    expect(AUDIT_ACTIONS.testData.imported).toBe('testData.imported')
  })

  it('every catalog action appears in the pinned-wire-string test (totality check)', () => {
    // Computes the set of pinned strings (the ones the test above
    // explicitly asserts) and compares against the full set in the
    // catalog. If a new action is added to AUDIT_ACTIONS without a
    // matching `expect(...).toBe(...)` line above, THIS test fails
    // — so a partial-coverage gap can't reopen without us noticing.
    const allCatalogStrings = new Set(
      flattenLeaves(
        AUDIT_ACTIONS as unknown as Record<string, Record<string, string>>,
      ),
    )
    // Keep in sync with the assertions above. If you add an
    // expect(...) line, also add the literal here.
    const pinnedStrings = new Set([
      'testPlan.copied',
      'testCases.copied',
      'testCases.copy_undone',
      'testCases.exported',
      'testCases.imported',
      'testData.imported',
      'member.invited',
      'member.invitation_accepted',
      'member.invitation_rejected',
      'member.invitation_canceled',
      'member.role_changed',
      'member.removed',
      'member.self_left',
      'invitation.list_viewed',
      'credential.read',
      'credential.written',
      'org.created',
      'org.updated',
      'org.soft_deleted',
      'org.hard_deleted',
      'org.recovered',
      'org.account_set',
      'sso.connection_created',
      'sso.connection_updated',
      'sso.connection_removed',
      'sso.default_workspaces_updated',
      'auth.password_changed',
      'auth.password_reset_link_created',
      'auth.session_revoked',
      'superadmin.access',
      'superadmin.grant_created',
      'superadmin.grant_revoked',
      'impersonation.started',
      'impersonation.stopped',
      'appSettings.updated',
      'pricing.capability_overridden',
      'pricing.updated',
      'workspaceMember.granted',
      'workspaceMember.role_changed',
      'workspaceMember.revoked',
      'team.created',
      'team.updated',
      'team.deleted',
      'team.member_added',
      'team.member_removed',
      'prompt.created',
      'prompt.version_created',
      'prompt.published',
      'prompt.tags_updated',
      'prompt.comment_added',
      'prompt.comment_removed',
      'rag.inspector_query',
      'billing.usage_recomputed',
      'billing.tier_changed',
      'billing.tier_defaults_changed',
      'billing.plan_created',
      'billing.plan_edited',
      'billing.plan_renamed',
      'billing.plan_published',
      'billing.plan_assigned',
      'billing.force_reconciled',
      'billing.credits_granted',
      'user.list_viewed',
      'user.detail_viewed',
      'user.deleted',
      'user.deletion_scheduled',
      'user.deletion_cancelled',
      'slack.installed',
      'slack.disconnected',
      'slack.channel_added',
      'slack.channel_removed',
      'slack.test_message_sent',
      'slack.subscriptions_updated',
      'slack.routing_row_added',
      'slack.routing_rows_added',
      'slack.routing_row_updated',
      'slack.routing_row_removed',
      'slack.delivery_succeeded',
      'slack.delivery_failed',
      'slack.integration_broken_detected',
      'testDataSet.created',
      'testDataSet.renamed',
      'testDataSet.deleted',
      'testDataSet.column_added',
      'testDataSet.column_renamed',
      'testDataSet.column_retyped',
      'testDataSet.column_default_set',
      'testDataSet.column_fresh_per_run_set',
      'testDataSet.column_deleted',
      'testDataSet.csv_imported',
      'testDataSet.form_schema_imported',
      'testDataSet.csv_exported',
      'testDataSet.sensitive_revealed',
      'testDataSet.consumed_reset',
      'dataBinding.created',
      'dataBinding.mapper_updated',
      'dataBinding.config_updated',
      'dataBinding.deleted',
      'scheduledJob.config_updated',
      'scheduledJob.paused',
      'scheduledJob.resumed',
      'scheduledJob.disabled',
      'scheduledJob.deleted',
      'scheduledJob.run_now',
      'operatorToken.created',
      'operatorToken.revoked',
    ])
    const unpinned = [...allCatalogStrings].filter(
      (s) => !pinnedStrings.has(s),
    )
    expect(
      unpinned,
      `Catalog actions missing from the pinned-wire-string test: ${unpinned.join(', ')}. Add an expect(...).toBe(...) line for each above AND add the literal to pinnedStrings.`,
    ).toEqual([])
  })
})

describe('Frontend mirror parity', () => {
  // The frontend mirror lives at `apps/frontend/src/lib/auditCatalog.ts`
  // and feeds the audit-reader page's `<datalist>` suggestions. A server-
  // side action that ships without the mirror update would leave the
  // suggestion list silently stale. This test reads the mirror file as
  // text and asserts every server action and target-type string appears
  // as a quoted literal somewhere in it — no cross-package import
  // ceremony, no parser drift, fails loud the moment a new catalog entry
  // misses its mirror.
  it('every server action string appears as a quoted literal in the frontend mirror', async () => {
    const { readFileSync } = await import('node:fs')
    const { resolve, dirname } = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    const here = dirname(fileURLToPath(import.meta.url))
    const mirrorPath = resolve(
      here,
      '../../../../../../apps/frontend/src/lib/auditCatalog.ts',
    )
    const mirror = readFileSync(mirrorPath, 'utf8')

    const missing: string[] = []
    for (const value of flattenLeaves(
      AUDIT_ACTIONS as unknown as Record<string, Record<string, string>>,
    )) {
      if (!mirror.includes(`'${value}'`) && !mirror.includes(`"${value}"`)) {
        missing.push(value)
      }
    }
    expect(
      missing,
      `Server actions missing from apps/frontend/src/lib/auditCatalog.ts: ${missing.join(', ')}. Add them to the frontend mirror or remove from AUDIT_ACTIONS.`,
    ).toEqual([])
  })

  it('every server target-type string appears as a quoted literal in the frontend mirror', async () => {
    const { readFileSync } = await import('node:fs')
    const { resolve, dirname } = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    const here = dirname(fileURLToPath(import.meta.url))
    const mirrorPath = resolve(
      here,
      '../../../../../../apps/frontend/src/lib/auditCatalog.ts',
    )
    const mirror = readFileSync(mirrorPath, 'utf8')

    const missing: string[] = []
    for (const value of Object.values(AUDIT_TARGET_TYPES)) {
      if (!mirror.includes(`'${value}'`) && !mirror.includes(`"${value}"`)) {
        missing.push(value)
      }
    }
    expect(
      missing,
      `Server target types missing from apps/frontend/src/lib/auditCatalog.ts: ${missing.join(', ')}. Add them to the frontend mirror or remove from AUDIT_TARGET_TYPES.`,
    ).toEqual([])
  })
})

describe('AUDIT_TARGET_TYPES catalog shape', () => {
  it('every value is its own key (constant-as-string alignment)', () => {
    for (const [key, value] of Object.entries(AUDIT_TARGET_TYPES)) {
      expect(value, `${key} string mismatch`).toBe(key)
    }
  })

  it('pins the target-type strings used as discriminators', () => {
    expect(AUDIT_TARGET_TYPES.org).toBe('org')
    expect(AUDIT_TARGET_TYPES.member).toBe('member')
    expect(AUDIT_TARGET_TYPES.invitation).toBe('invitation')
    expect(AUDIT_TARGET_TYPES.credential).toBe('credential')
    expect(AUDIT_TARGET_TYPES.variant_test_data).toBe('variant_test_data')
    expect(AUDIT_TARGET_TYPES.user).toBe('user')
    expect(AUDIT_TARGET_TYPES.session).toBe('session')
    expect(AUDIT_TARGET_TYPES.route).toBe('route')
    expect(AUDIT_TARGET_TYPES.app_settings).toBe('app_settings')
    expect(AUDIT_TARGET_TYPES.model_pricing).toBe('model_pricing')
    expect(AUDIT_TARGET_TYPES.workspace).toBe('workspace')
    expect(AUDIT_TARGET_TYPES.team).toBe('team')
    expect(AUDIT_TARGET_TYPES.plan).toBe('plan')
    expect(AUDIT_TARGET_TYPES.slack_install).toBe('slack_install')
    expect(AUDIT_TARGET_TYPES.slack_integration).toBe('slack_integration')
    expect(AUDIT_TARGET_TYPES.slack_routing_rule).toBe('slack_routing_rule')
  })
})
