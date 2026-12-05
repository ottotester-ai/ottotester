/**
 * Action-key catalog for `auditRepo.record()` and `auditedAction()`.
 * Centralized so the action vocabulary lives in
 * one file:
 *
 *   - Greppable: a single `git grep AUDIT_ACTIONS.member.invited`
 *     finds every call site.
 *   - Typo-proof: a renamed action is a TypeScript error, not a
 *     silently-divergent row in the database.
 *   - Discoverable: a new contributor sees the full catalog without
 *     spelunking through routes.
 *
 * Convention: `resource.verb` strings. Verbs are past tense for
 * state-change events (the audit row records what HAPPENED) and
 * present tense for read events (the audit row records what was
 * being DONE at the time of read).
 *
 * Adding a new action: extend the object, then use it via
 * `AUDIT_ACTIONS.<resource>.<verb>`. Keep the literal string in sync
 * with any external dashboards/queries — these strings are persisted
 * verbatim in MongoDB.
 */

export const AUDIT_ACTIONS = {
  /** Org-membership lifecycle. */
  member: {
    /** Invitation created (sent). Target = invitation id. */
    invited: 'member.invited',
    /** Invitation accepted by the invitee. Target = invitation id. */
    invitation_accepted: 'member.invitation_accepted',
    /** Invitation rejected by the invitee. Target = invitation id. */
    invitation_rejected: 'member.invitation_rejected',
    /** Pending invitation canceled by org admin. Target = invitation id. */
    invitation_canceled: 'member.invitation_canceled',
    /** Member's role changed. Target = member id. */
    role_changed: 'member.role_changed',
    /** Member removed by admin/owner. Target = member id. */
    removed: 'member.removed',
    /** Member self-removed via /leave. Target = member's user id. */
    self_left: 'member.self_left',
  },
  /** Cross-org invitation read events. The admin tier
   * Invitations page surfaces pending / accepted / expired invitations
   * across every org so a system owner can audit invitation usage and
   * spot stuck or abandoned invites. The read is audited so the audit
   * log records every cross-tenant invitation directory query — keeping
   * the "who looked at what" trail symmetric with the Audit Log itself.
   * Target = the route path (`AUDIT_TARGET_TYPES.route`). */
  invitation: {
    /** A superadmin viewed the cross-org invitations directory. Target
     * = route path (full `baseUrl + path`). Meta = { status, orgId,
     * inviteeSearch, inviterSearch } — the filter primitives that
     * scoped the query. After = { resultCount } — the post-filter row
     * count, recorded via `captureAfter` so the row carries both
     * "what filter was queried" (meta) and "how many rows the operator
     * actually saw" (after). */
    list_viewed: 'invitation.list_viewed',
  },
  /** Credential lifecycle in the TestData collection. */
  credential: {
    /** Plaintext bearer values returned to the caller. Recorded
     * ONLY when the caller actually receives plaintext (i.e. the
     * role has `credentials.readPlaintext`); redacted reads do not
     * fire an audit event. Target = variantId. Meta includes the
     * list of credential ids and roles returned. */
    read: 'credential.read',
    /** Credentials array replaced (write). Target = variantId. */
    written: 'credential.written',
  },
  /** Org lifecycle. */
  org: {
    /** Org created. Target = org id. */
    created: 'org.created',
    /** Org renamed / metadata updated. Target = org id. */
    updated: 'org.updated',
    /** Org soft-deleted (enters 30-day recovery window). Target = org id. */
    soft_deleted: 'org.soft_deleted',
    /** Org deleted permanently on the spot, no recovery window
     * (RECOVERY_WINDOW_DAYS=0). Target = org id. Distinct from
     * `soft_deleted` so the log shows whether a recovery hold applied. */
    hard_deleted: 'org.hard_deleted',
    /** Org recovered from within the recovery window. Target = org id. */
    recovered: 'org.recovered',
    /** The org was pointed at an OttoCloud account, or unpointed.
     * Target = org id. The snapshot names the account and whether the
     * credential changed, never the credential itself: an audit row is a
     * durable, widely-read place and a bearer secret must not reach it. */
    account_set: 'org.account_set',
  },
  /** Per-customer single sign-on. The org's own owner or
   * admin performs these from their Single sign-on settings tab; the
   * connection row itself is owned by the Better Auth SSO plugin, so
   * these rows are the only durable record of who set one up. */
  sso: {
    /** A company sign-in connection was registered for an org.
     * Target = org id; meta carries the claimed email domain. */
    connection_created: 'sso.connection_created',
    /** A connection's settings were changed. Target = org id. */
    connection_updated: 'sso.connection_updated',
    /** A connection was removed. Target = org id. Recorded even when the
     * org's plan no longer includes single sign-on, because removal is
     * deliberately left available to a lapsed customer. */
    connection_removed: 'sso.connection_removed',
    /** Which workspaces a first-time single-sign-on user may read was
     * changed. Target = org id; meta carries the chosen count. */
    default_workspaces_updated: 'sso.default_workspaces_updated',
  },
  /** Auth-state-changing events tracked via Better Auth databaseHooks.
   * Sign-in / sign-up are NOT here — those are
   * routine and tracked separately via Better Auth's own session
   * table; audit log is for state-changing actions. 2FA is also
   * absent because the twoFactor plugin isn't registered on user
   * accounts in this project (the totp references in the codebase
   * are for target-app credential auto-fill, a different concern). */
  auth: {
    /** User changed their own password. Target = user id. */
    password_changed: 'auth.password_changed',
    /** Someone with access to the server ran the reset command, which
     * prints a password reset link for a user. Target = user id. Meta
     * says where it came from; the link itself is never recorded. */
    password_reset_link_created: 'auth.password_reset_link_created',
    /** A session was revoked (either current via /sign-out OR a
     * specific other session via /revoke-session). Target = session id. */
    session_revoked: 'auth.session_revoked',
  },
  /** Superadmin escalation, impersonation, and grant management.
   * Replaces the earlier console.info stubs in `requireSuperadmin` and
   * `betterAuthAdminGate`; the grant.* events cover the DB-backed
   * grants. */
  superadmin: {
    /** A request hit a `requireSuperadmin`-gated route with the
     * `x-superadmin-mode: on` header. Target = route path. */
    access: 'superadmin.access',
    /** A new superadmin grant was created via the admin UI. Target =
     * the granted user's id. Actor = the grantor. Meta carries the
     * grantee's email (for forensic readability — the audit log
     * shouldn't require joining back to a possibly-deleted User row
     * to identify "who got admin access"). */
    grant_created: 'superadmin.grant_created',
    /** A superadmin grant was revoked via the admin UI. Target = the
     * revoked user's id. Actor = the revoker. Meta carries the
     * revokee's email AND the original grantor + grantedAt so the
     * audit row is self-contained (no join to the now-deleted grant
     * row needed). before = { grantedBy, grantedAt }. */
    grant_revoked: 'superadmin.grant_revoked',
  },
  /** Operator-token lifecycle. Capability-scoped tokens a
   * superadmin mints for headless automation.
   * The token's *use* rides the existing `superadmin.access` row — these
   * cover only the mint/revoke endpoints. Target = the api-key doc id;
   * actor = the minting/revoking superadmin. */
  operatorToken: {
    /** A superadmin minted a capability-scoped operator token. Meta
     * carries the token name + expiry so the audit row identifies which
     * automation credential was created without joining back to the
     * (revocable) api-key doc. */
    created: 'operatorToken.created',
    /** A superadmin revoked an operator token. before = { name } so the
     * row is self-contained after the api-key doc is gone. */
    revoked: 'operatorToken.revoked',
  },
  impersonation: {
    /** A new session was created via /api/auth/admin/impersonate-user.
     * Target = impersonated user id; actor = impersonating superadmin. */
    started: 'impersonation.started',
    /** A /api/auth/admin/stop-impersonating call succeeded. Target =
     * the previously-impersonated user id (best-effort: captured from
     * the active session BEFORE the stop swap). */
    stopped: 'impersonation.stopped',
  },
  /** App-global runtime config (`AppSettings` singleton).
   * Populated when a superadmin edits
   * agent models, feature flags, default run budgets, or email
   * template overrides via `PUT /api/admin/appSettings`. */
  appSettings: {
    /** A successful PUT against the AppSettings singleton. Target =
     * the sentinel singleton id (`'app'`); meta carries the field
     * groups that were touched. Failure rows are recorded by
     * `auditedAction` with `result: 'failure'` automatically. */
    updated: 'appSettings.updated',
  },
  /** Workspace-membership lifecycle. The polymorphic
   * subject lives in `meta.subjectType` (`user` | `team`) and
   * `meta.subjectId`; target is the workspace id so audit queries
   * keyed on workspace pick up every membership event on that
   * workspace. */
  workspaceMember: {
    /** A fresh membership row was written. Target = workspace id.
     * Meta = { subjectType, subjectId, role, grantedOrigin }. */
    granted: 'workspaceMember.granted',
    /** Membership role was changed (no subject identity change).
     * Target = workspace id. Meta = { subjectType, subjectId,
     * previousRole, newRole }. */
    role_changed: 'workspaceMember.role_changed',
    /** Membership row was removed. Target = workspace id. Meta =
     * { subjectType, subjectId, previousRole }. */
    revoked: 'workspaceMember.revoked',
  },
  /** Team lifecycle. Teams are org-scoped groupings of
   * users that can be granted into workspaces with a role (ADR 0010).
   * Target is the team id so audit queries keyed on team pick up
   * every team event regardless of org or subject. */
  team: {
    /** A team was created. Target = team id. Meta = { name, orgId }. */
    created: 'team.created',
    /** A team was renamed / description updated. Target = team id.
     * Meta = { fieldsTouched }. */
    updated: 'team.updated',
    /** A team was deleted. Cascades over WorkspaceMembership (team
     * grants) and TeamMember rows fire as part of the same audited
     * action; cascade counts land in the audit row's `after` field
     * (via `auditedAction`'s `captureAfter` callback). Target =
     * team id. Meta = { orgId, name }. After = { cascadedMembershipRows,
     * cascadedTeamMemberRows }. */
    deleted: 'team.deleted',
    /** A user was added to a team. Target = team id. Meta = { userId }. */
    member_added: 'team.member_added',
    /** A user was removed from a team. Target = team id. Meta =
     * { userId }. */
    member_removed: 'team.member_removed',
  },
  /** Global Users admin surface. Cross-tenant
   * visibility is a privileged superadmin operation, so the list
   * and detail reads are audited like writes (the audit reader's
   * recursion-avoiding read-skip rule doesn't apply here — the
   * Users page doesn't re-query itself on every paint, and the
   * `users.detail_viewed` row is the only auditable signal
   * surfacing "operator X looked up user Y" before any Tier-2
   * suspend / impersonate action lands). Target = user id for
   * detail; target = the literal `'list'` for the list endpoint
   * (no per-row target — meta carries the filter shape). */
  user: {
    /** A superadmin viewed the global Users list. Target = the
     * sentinel string `'list'`. Meta carries the resolved filter
     * + the resulting page's row count so the audit row is
     * self-contained ("what was being investigated when this list
     * was pulled"). */
    list_viewed: 'user.list_viewed',
    /** A superadmin viewed a user's detail / membership graph.
     * Target = the inspected user id. Meta carries the operator's
     * URL for context. */
    detail_viewed: 'user.detail_viewed',
    /** A superadmin hard-deleted an orphan user (zero org
     * memberships). Target = the deleted user id; actor = the
     * operator. `meta` carries the deleted user's email + the request
     * URL (captured at delete time so the row is self-contained after
     * the User row is gone); `before` carries the user's createdAt +
     * providers; the per-collection deleted-row counts land in the
     * `after` snapshot via `auditedAction`'s captureAfter. Refusals
     * (non-orphan / superadmin / self) write NO row — they're
     * precondition violations, not actions the system performed.
     * (A Tier-2 write on the Users admin surface.) */
    deleted: 'user.deleted',
    /** A user scheduled their OWN account for deletion. Actor =
     * target = the user. The 30-day-later hard delete reuses
     * `user.deleted` (Slice 2's sweep → `deleteOrphanUser`). */
    deletion_scheduled: 'user.deletion_scheduled',
    /** A user canceled their pending account deletion by explicitly
     * restoring within the hold. Actor = target = the user. */
    deletion_cancelled: 'user.deletion_cancelled',
  },
  /** Writes against the `modelPricing` catalog.
   *
   * Nobody sets a price by hand any more. The route that did, and the pin
   * it set, were removed. What is left writes a rate only by taking one upstream
   * proposed, or corrects a capability, which is not a price at all. */
  pricing: {
    /** A row's live rates changed. The only way that happens now is
     * an admin approving or rejecting a rate change the daily check held back
     * for review. Target = the row's `_id`; meta carries the namePattern and
     * provider for grep-ability, plus what was touched. Failures are recorded
     * by `auditedAction` with `result: 'failure'` automatically. */
    updated: 'pricing.updated',
    /** An operator correcting what a model is CAPABLE of, as opposed to what
     * it costs. Kept separate from `updated` because the two answer
     * different questions, and a reader asking "who said this model reads
     * images?" should not have to sift rate history to find out. Target =
     * the row's `_id`; meta carries the capability and the value set. */
    capability_overridden: 'pricing.capability_overridden',
  },
  /** Prompt management. Target = Prompt `_id`. Meta carries
   * the prompt name (so audit queries don't have to join back to the
   * live row to identify which prompt was touched). Activation events
   * additionally carry the version numbers in before/after so the
   * audit log doubles as the per-window activation chronology
   * (denormalized timestamps on PromptVersion are the latest-window
   * UI cache; THIS is the source of truth for historical activation). */
  prompt: {
    /** New Prompt row created (always accompanied by a v1 version
     * created + activated in the same handler). Meta = { name, type }. */
    created: 'prompt.created',
    /** New PromptVersion saved (not necessarily published). Meta =
     * { name, version }. */
    version_created: 'prompt.version_created',
    /** Active version flipped. Meta = { name }. before = {
     * activeVersion }. after = { activeVersion }. */
    published: 'prompt.published',
    /** Tag array replaced. Meta = { name }. before/after = { tags }. */
    tags_updated: 'prompt.tags_updated',
    /** Operator comment added. Meta = { name, commentId }. */
    comment_added: 'prompt.comment_added',
    /** Operator comment removed. Meta = { name, commentId }. */
    comment_removed: 'prompt.comment_removed',
  },
  /** RAG inspector. Read-only diagnostic endpoint that runs
   * all four hint retrievers side-by-side for ad-hoc operator
   * inspection. Target = variant `_id` so audit queries keyed on a
   * variant pick up inspector hits. Meta carries the queryText (for
   * forensics) and agentKind. No write actions yet — the inspector
   * doesn't mutate anything. */
  rag: {
    /** An operator submitted an inspector query. Target = variantId.
     * Meta = { agentKind, queryText, kRequested }. */
    inspector_query: 'rag.inspector_query',
  },
  /** Slack notifications integration lifecycle. The OAuth bot-token
   * install is captured at the workspace tier; channel-level
   * destinations are separate events so an audit query keyed on a
   * single channel surfaces its add / remove / test-fired chronology
   * cleanly. Target id for install events = `slack_install` row id;
   * for channel-level events = `slack_integration` row id. */
  slack: {
    /** A workspace-admin completed the OAuth round-trip and bound a
     * Slack workspace to this OttoTester workspace. Target =
     * SlackInstall id; meta carries `slackTeamId` + `slackTeamName`
     * for forensic readability without a join. */
    installed: 'slack.installed',
    /** A workspace-admin disconnected an entire Slack workspace
     * (cascades over its child SlackIntegration rows). Target =
     * SlackInstall id; meta carries the cascaded-channel count. */
    disconnected: 'slack.disconnected',
    /** A channel destination was added under an install. Target =
     * SlackIntegration id; meta carries channelId + channelName +
     * channelIsPrivate. */
    channel_added: 'slack.channel_added',
    /** A channel destination was removed. Target = SlackIntegration
     * id; meta carries channelId + channelName. */
    channel_removed: 'slack.channel_removed',
    /** A test message was fired by the Send-Test affordance. Target
     * = SlackIntegration id; meta carries the success/failure +
     * Slack's `error` string when failed. */
    test_message_sent: 'slack.test_message_sent',
    /** A channel destination's event-subscription map was updated via
     * the Step 05 editor. Target = SlackIntegration id; meta carries
     * the channelName + the counts of toggled-on / toggled-off events
     * for at-a-glance audit-log readability ("operator turned 3 events
     * on / 1 event off"). before/after carry the full subscription
     * map so a forensic query can reconstruct the per-channel state
     * at any point in time.
     *
     * Deprecated as of Slice 2.5 (the Slice 2 per-channel matrix is
     * replaced by per-(channel, app, variant) rule rows tracked via
     * `routing_row_*` actions below). Kept here so historical rows
     * remain greppable; new writes go through the routing actions. */
    subscriptions_updated: 'slack.subscriptions_updated',
    /** A routing rule row was added to a channel destination via the
     * matrix editor's "+ Add (app, variant) row" picker (single tick).
     * Target = SlackChannelRoutingRule row id; meta carries the
     * channelName + (applicationId, variantId) for forensic readability
     * without a join. The bulk-picker write path uses the plural
     * `routing_rows_added` event instead so a single audit row records
     * the operator intent ("added N rows in one save") rather than N
     * isolated row-add events. */
    routing_row_added: 'slack.routing_row_added',
    /** Bulk-create write from the picker's multi-tick save. One audit
     * row per save with meta = { channelName, count, createdRuleIds,
     * skippedPairs } — captures the operator intent in one place
     * rather than fragmenting it across N row-add events. */
    routing_rows_added: 'slack.routing_rows_added',
    /** A routing rule row's events Map was updated via per-row toggles
     * in the matrix editor. Target = SlackChannelRoutingRule row id;
     * before/after carry the full events Map so the audit log lets a
     * forensic query reconstruct the per-row state at any point in
     * time. */
    routing_row_updated: 'slack.routing_row_updated',
    /** A routing rule row was removed via the per-row ✕ button or by
     * cascade (app delete / variant archive). Target =
     * SlackChannelRoutingRule row id; meta carries the channelName +
     * (applicationId, variantId) for forensic readability. */
    routing_row_removed: 'slack.routing_row_removed',
    /** A real Slack post landed via the event-driven delivery path
     * (Slice 3). Target = SlackIntegration id; meta carries the
     * eventType + (applicationId, variantId) + channelName for
     * forensic readability. Distinct from `test_message_sent` which
     * tracks the operator-initiated test post. */
    delivery_succeeded: 'slack.delivery_succeeded',
    /** A Slack post attempt was rejected by Slack OR exhausted the
     * dispatcher's retry budget. Target = SlackIntegration id; meta
     * carries the eventType + (applicationId, variantId) + the Slack
     * `error` code (when present) + `attempts`. */
    delivery_failed: 'slack.delivery_failed',
    /** The transport detected one of the deauthorization error codes
     * (`channel_not_found`, `invalid_auth`, `account_inactive`,
     * `not_in_channel`) and flipped the integration to broken. Target
     * = SlackIntegration id; meta carries the Slack error string. The
     * follow-up admin notification is emitted alongside. */
    integration_broken_detected: 'slack.integration_broken_detected',
  },
  /** TestDataSet lifecycle + editor actions. The
   * Set is the unified test-data primitive — workspace-scoped
   * matrix of rows and columns. Every operator-driven mutation
   * audits so a customer-visible row reveals "who edited what
   * when," and the sensitive-cell reveal action is the gate for
   * the column-level secret-visibility audit trail. Target =
   * `testDataSet` row id throughout. */
  testDataSet: {
    /** Set created. Meta = { name }. */
    created: 'testDataSet.created',
    /** Set renamed. Meta = { from, to }. */
    renamed: 'testDataSet.renamed',
    /** Set deleted. Meta = { name, rowCount, orphanedBindings }. */
    deleted: 'testDataSet.deleted',
    /** User column added. Meta = { name, type, sensitive }. */
    column_added: 'testDataSet.column_added',
    /** User column renamed. Meta = { from, to }. */
    column_renamed: 'testDataSet.column_renamed',
    /** User column retyped. Meta = { name, fromType, toType }. */
    column_retyped: 'testDataSet.column_retyped',
    /** User column's default value changed. Meta = { name,
     * fromDefault, toDefault }. */
    column_default_set: 'testDataSet.column_default_set',
    /** User column's "new value each run" flag toggled.
     * Meta = { name, freshPerRun }. */
    column_fresh_per_run_set: 'testDataSet.column_fresh_per_run_set',
    /** User column deleted. Meta = { name }. */
    column_deleted: 'testDataSet.column_deleted',
    /** CSV imported. Meta = { mode, keyColumn, appended, updated,
     * skipped, totalAfter }. Recorded once per upload regardless
     * of how many rows landed. */
    csv_imported: 'testDataSet.csv_imported',
    /** A Set made or updated from a form's JSON Schema. One row per Set.
     * Meta = { made: 'created' | 'updated', formId, formName, version,
     * fileName, setName }, plus { added, gone } on an update. */
    form_schema_imported: 'testDataSet.form_schema_imported',
    /** CSV exported. Meta = { rowCount, includedSensitive }. The
     * `includedSensitive` flag fires the "exported a column with
     * cleartext secrets" review surface. */
    csv_exported: 'testDataSet.csv_exported',
    /** Operator clicked-to-reveal a masked sensitive cell. Meta =
     * { columnName, rowId }. Every reveal records one row — the
     * reveal-audit trail is the security signal customers will
     * actually query ("who looked at my admin password and
     * when?"). */
    sensitive_revealed: 'testDataSet.sensitive_revealed',
    /** Bulk reset of every row's `$CONSUMED` flag from the header
     * action. Meta = { reset } — the row count that flipped from
     * true to false. */
    consumed_reset: 'testDataSet.consumed_reset',
  },
  /** DataBinding lifecycle + editor actions. One
   * binding ties one TestScript to one TestDataSet with the
   * per-script execution config (mapper, iteration, consumption).
   * Every operator-driven mutation audits so a customer-visible
   * row reveals "who configured this binding" + "what
   * sensitive-column mappings were set" (the mapper creation
   * action is the gate for the sensitive-column audit trail
   * called out in the slice open question). Target = the
   * binding's row id throughout. */
  dataBinding: {
    /** Binding created. Meta = { scriptId, setId, scriptName, setName }. */
    created: 'dataBinding.created',
    /** Field mappings updated. Meta = { changedFields: string[],
     * sensitiveColumnsMapped: string[] }. The
     * `sensitiveColumnsMapped` list is the slice-3 sensitive-
     * column audit signal — every mapping that points at a
     * sensitive column gets named. */
    mapper_updated: 'dataBinding.mapper_updated',
    /** Binding config (e.g. consumption mode) updated. Meta = the
     * delta over the previous shape. */
    config_updated: 'dataBinding.config_updated',
    /** Binding deleted. Meta = { scriptId, setId }. */
    deleted: 'dataBinding.deleted',
  },
  /** Scheduled-jobs admin actions. Every operator
   * mutation on a ScheduledJob row writes one of these. Target id is
   * the row's `jobId` (stable across re-creates, unlike the Mongo
   * `_id`). Meta + before/after carry the field set that changed so
   * forensic queries can reconstruct the cadence-and-status history
   * for a job without joining back to the live row. */
  scheduledJob: {
    /** A PATCH against /api/admin/scheduled-jobs/:jobId edited one or
     * more of cron / timezone / onFailure. Status changes have their
     * own dedicated actions (paused / resumed / disabled) so audit
     * dashboards can answer "when was this job paused?" with a
     * single equality filter. Meta = { fieldsTouched }. */
    config_updated: 'scheduledJob.config_updated',
    /** Operator paused a job. Status: 'active' → 'paused'.
     * `nextRunAt` is preserved (resuming returns to the same cadence). */
    paused: 'scheduledJob.paused',
    /** Operator resumed a paused job. Status: 'paused' → 'active'.
     * Meta = { nextRunAt } (the recomputed value). */
    resumed: 'scheduledJob.resumed',
    /** Operator disabled a job. Status → 'disabled'. `nextRunAt` is
     * cleared. Resuming requires re-enabling via a status update +
     * cadence recompute. */
    disabled: 'scheduledJob.disabled',
    /** Operator deleted a `registered: false` row. The route only
     * permits delete on un-registered rows (registered ones surface
     * a 409 with "pause or disable instead"). */
    deleted: 'scheduledJob.deleted',
    /** Operator triggered a "Run now" via the admin UI. The run goes
     * through the claim path, writes a ScheduledJobRun row, fires
     * alerts on failure, but does NOT recompute `nextRunAt`. Meta =
     * { runId } — the resulting run-row id for forensic correlation. */
    run_now: 'scheduledJob.run_now',
  },
  /** Test-plan operations that are not part of a pipeline run.
   * A run writes plan rows constantly and auditing that would drown the
   * log; this covers the deliberate acts a person performs on a plan. */
  testPlan: {
    /** A reviewed plan's cases were copied into another variant. Target
     * is the NEW plan id. Meta = { sourceVariantId, targetVariantId,
     * expected }; the rows actually copied ride on `after` as
     * { copiedRows }, since that is only known once the copy returns. The
     * source variant is what a reader needs to reconstruct where the
     * content came from once the copy has diverged. */
    copied: 'testPlan.copied',
  },
  /** Tests copied, with their scripts, from one variant of an app to
   * another, and undoing such a copy. Target is the copy's record id. */
  testCases: {
    /** Meta = { sourceVariantId, targetVariantId, beforeVersion,
     * addedTestCaseIds, replacedTestCaseIds }. `beforeVersion` is the git
     * history version saved just before the copy. */
    copied: 'testCases.copied',
    /** Meta = { sourceVariantId, targetVariantId, restoredTestCaseIds,
     * removedTestCaseIds, keptTestCaseIds }. Kept tests were changed after
     * the copy, so Undo left them as they were. */
    copy_undone: 'testCases.copy_undone',
    /** A locked export was downloaded: Export Tests for one variant, or
     * the application download. Target is the variant
     * (`variant`), or the application (`application`) for the application
     * download. Meta = { applicationId, variantId?, kind: 'variant' |
     * 'application' }. The passphrase is never recorded. */
    exported: 'testCases.exported',
    /** Tests imported from an export into a variant, with the Test Data
     * Sets and logins the target lacked. Target is the import's record
     * (`test_copy`), which its Undo uses as a copy's. Meta =
     * { targetVariantId, export: { applicationId, applicationName,
     * variantId, variantName, exportedAt, ottotesterVersion } }; `after`
     * holds the tests added and replaced, the Sets and logins added, and
     * the tests held back. Never the passphrase, a secret or the upload. */
    imported: 'testCases.imported',
  },
  /** Test Data copied between variants of one app. */
  testData: {
    /** Test Data imported from another variant: its own sets, and its
     * credentials for the roles the target lacked. Target = the variant
     * imported into (`variant_test_data`). Meta = { sourceVariantId,
     * targetVariantId, credentialsSkipped }; what was actually saved
     * rides on `after` as { sets, credentials, filesCopied }, with ids,
     * and { stoppedAt } when the import stopped partway. A write saved
     * before a stop is in it. */
    imported: 'testData.imported',
  },
} as const

/** Target-type strings used alongside `AUDIT_ACTIONS`. Same
 * centralization rationale. Targets describe the entity acted on;
 * actions describe the verb. */
export const AUDIT_TARGET_TYPES = {
  org: 'org',
  member: 'member',
  invitation: 'invitation',
  credential: 'credential',
  /** TestData collection row (one per variant). Used as the target
   * for credential reads/writes since credentials live inside the
   * variant's TestData doc. */
  variant_test_data: 'variant_test_data',
  /** A TestPlan document. Target id is the plan's `_id`. */
  test_plan: 'test_plan',
  /** One copy of tests between variants. Target id is its record's `_id`. */
  test_copy: 'test_copy',
  user: 'user',
  session: 'session',
  /** Used for `superadmin.access` events — the "target" is the
   * route path the request was reaching for. */
  route: 'route',
  /** Operator-token identity. Target id is the api-key doc
   * `_id`; meta carries the token name so an audit query keyed on the
   * token reads as self-contained after the (revocable) key is gone. */
  operator_token: 'operator_token',
  /** AppSettings singleton. Always the same
   * sentinel id (`'app'`); the field-group diff lives in `meta`. */
  app_settings: 'app_settings',
  /** ModelPricing row. Target id is the row's
   * `_id`; meta carries the (namePattern, provider) pair so audit
   * queries don't have to join back to the live row to identify
   * which model was edited. */
  model_pricing: 'model_pricing',
  /** The org a company-sign-in connection belongs to. The
   * connection row is plugin-owned and can be deleted through the
   * plugin's own endpoint, so the org is the stable target; the
   * domain and provider id live in `meta`. */
  sso_connection: 'sso_connection',
  /** Workspace identity. Used as the target for
   * workspace-membership events so audit queries keyed on workspace
   * pick up every grant/revoke/role-change on that workspace
   * regardless of subject. */
  workspace: 'workspace',
  /** Team identity. Used as the target for team
   * lifecycle events (create / rename / delete) AND for team-member
   * events (add / remove) so an audit query keyed on team picks up
   * every event touching that team regardless of subject. */
  team: 'team',
  /** Prompt identity. Target id is the Prompt `_id`; meta
   * carries `name` so audit queries don't have to join to the live
   * Prompt row to identify which one was touched. */
  prompt: 'prompt',
  /** Variant identity (RAG inspector). The inspector targets
   * a specific variant; using `variant` as the target type lets
   * audit queries filter by variant pick up inspector hits alongside
   * any other variant-scoped events that future work adds. */
  variant: 'variant',
  /** Application identity. The application download targets the whole
   * application, which holds every variant. */
  application: 'application',
  /** Plan identity. Target id is the Plan UUID;
   * meta carries `name` + `key` (built-in plans only) so audit
   * queries don't have to join to the live Plan row to identify
   * which plan was touched. */
  plan: 'plan',
  /** SlackInstall identity. Target id = SlackInstall row id;
   * meta carries Slack team name + id so audit queries don't have to
   * join the live row (or the row may have been cascade-deleted) to
   * identify which Slack workspace was touched. */
  slack_install: 'slack_install',
  /** SlackIntegration identity. Target id = SlackIntegration
   * row id; meta carries `channelName` + `slackTeamName` for forensic
   * readability without a join. */
  slack_integration: 'slack_integration',
  /** SlackChannelRoutingRule identity. Target id = the routing rule
   * row id; meta carries `channelName` + `(applicationId, variantId)`
   * for forensic readability without a join. */
  slack_routing_rule: 'slack_routing_rule',
  /** TestDataSet identity. Target id = the
   * TestDataSet row id; meta carries the operator-visible Set
   * name so audit queries don't have to join to the live row to
   * identify which Set was touched (especially important post-
   * delete, when the row is gone). */
  test_data_set: 'test_data_set',
  /** DataBinding identity. Target id = the
   * binding's row id; meta carries the scriptId + setId so
   * audit queries can correlate binding actions to the script
   * they configured without a join. */
  data_binding: 'data_binding',
  /** Test Data migration review row. Target id = the
   * review row's `_id`; meta carries both sides' source set
   * names so audit queries don't need to join the (possibly
   * resolved-and-purged) review row to identify which pair was
   * decided. */
  test_data_migration_review: 'test_data_migration_review',
  /** ScheduledJob row. Target id = the row's
   * stable `jobId` (NOT the Mongo `_id` — jobId survives re-
   * creates and matches the in-memory registry's key, so audit
   * queries keyed on a job pick up every event on that job even
   * if the row is deleted and re-seeded on a future boot). */
  scheduledJob: 'scheduledJob',
} as const
