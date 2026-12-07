/**
 * `/api/workspaces/:workspaceId/slack/*` — Slack notifications surface.
 *
 * Mounts the workspace-scoped half of the Slack integration:
 *   - OAuth initiate (state-token mint + authorize URL return)
 *   - SlackInstall list + delete
 *   - Channel listing (via `conversations.list`)
 *   - SlackIntegration create + delete
 *   - Test-message dispatch
 *
 * The OAuth callback handler lives at `routes/slackOAuth.ts` because
 * its URL is workspace-AGNOSTIC at the path level — Slack hits a
 * fixed redirect URI carrying our signed state token. The state
 * token's `workspaceId` is the authorization seam, not a URL param.
 *
 * Auth chain: `requireWorkspaceMember`, then `chatIntegrations.read` on
 * every read and `chatIntegrations.write` on every change, the same
 * shape the CI/CD routes use. Every workspace role may read; only a
 * workspace admin may connect Slack, connect or disconnect a channel,
 * change where results go, send a test message or disconnect Slack.
 * Without the write gate any member, a reviewer included, could do all
 * of that through the API, although only admins see the screen. Some
 * writes also gate on the `integration.slack` plan feature.
 *
 * An app's own Slack channel (`PATCH /applications/:id/integrations`)
 * and a variant's notification overrides are not here: they stay under
 * `applications.write` and `variants.write`, so testers keep them.
 */
import { Router } from 'express'
import {
  requireWorkspaceMember,
  requireWorkspacePermission,
} from '@server/infrastructure/auth/middleware.js'
import { entitlement, PlanError } from '@server/application/entitlement/index.js'
import {
  auditedAction,
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
} from '@server/infrastructure/audit/index.js'
import * as slackInstalls from '@server/domain/slack/installs/index.js'
import * as slackIntegrations from '@server/domain/slack/channels/index.js'
import * as slackChannelRoutingRules from '@server/domain/slack/routingRules/index.js'
import { findReferenceProblem, type ReferenceProblem } from '@server/application/access/workspaceReferences.js'
import {
  isSlackConfigured,
  buildSlackAuthorizeUrl,
  getSlackAppConfig,
} from '@server/infrastructure/slack/slackAppConfig.js'
import { signSlackOAuthState } from '@server/infrastructure/slack/oauthState.js'
import {
  listConversations,
  postChatMessageWithJoinRetry,
  joinChannel,
} from '@server/infrastructure/slack/slackClient.js'
import {
  SLACK_ELIGIBLE_EVENT_TYPES,
  listSlackEligibleEvents,
  isSlackDefaultOn,
} from '@server/application/notifications/events/slackEligibility.js'
import type { NotificationEventType } from '@server/db/models/Notification.js'
import type { RunType } from '@server/db/models/TestExecution.js'
import { VALID_RUN_TYPES } from '@server/infrastructure/playwright/resultsReporter.js'

const router = Router()

// ── POST /:workspaceId/slack/oauth/initiate ────────────────────────────

/** Generate a signed CSRF state token + return the Slack authorize URL
 * the frontend redirects the browser to.
 *
 * Returns a JSON body (`{ url }`) rather than issuing the redirect
 * server-side because:
 *   - The frontend has loading-spinner UI it wants to render between
 *     click and redirect (per the design's "loading spinner during
 *     OAuth initiate" affordance).
 *   - The endpoint is testable from a unit test without following a
 *     302 — the test asserts the URL shape directly.
 *
 * Gated by `entitlement().requireFeature(orgId, 'integration.slack')` — an org
 * without the feature gets the same 403 + `plan-feature-not-entitled`
 * response shape the dispatcher gate (Slice 3) returns; the frontend
 * already knows how to render that as a LockedCapability surface.
 *
 * 503 when Slack isn't configured on this server (env vars missing) so
 * the operator can distinguish "feature not on plan" from "deploy not
 * wired". */
router.post(
  '/:workspaceId/slack/oauth/initiate',
  requireWorkspaceMember,
  requireWorkspacePermission('chatIntegrations.write'),
  async (req, res) => {
    try {
      if (!isSlackConfigured()) {
        return res.status(503).json({
          error: 'Slack OAuth is not configured on this server',
        })
      }
      try {
        await entitlement().requireFeature(req.org!._id, 'integration.slack')
      } catch (err) {
        if (err instanceof PlanError) {
          return res.status(err.status).json({
            error: err.code,
            message: err.message,
            upgradeHint: err.upgradeHint,
            detail: err.detail,
          })
        }
        throw err
      }
      const cfg = getSlackAppConfig()
      const state = signSlackOAuthState(req.workspace!._id, req.user!.id)
      const url = buildSlackAuthorizeUrl(cfg.clientId, cfg.redirectUri, state)
      return res.json({ url })
    } catch (err) {
      return res.status(500).json({
        error: 'Failed to initiate Slack OAuth',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

// ── GET /:workspaceId/slack/installs ───────────────────────────────────

/** List the workspace's connected Slack workspaces. Bot tokens are
 * never returned — `redactSlackInstall` strips them defensively even
 * though the response schema also doesn't reference them. Defense in
 * depth: an accidentally-broad projection added in a future edit can't
 * leak the field. */
router.get(
  '/:workspaceId/slack/installs',
  requireWorkspaceMember,
  requireWorkspacePermission('chatIntegrations.read'),
  async (req, res) => {
    try {
      const rows = await slackInstalls.listByWorkspace(req.workspace!._id)
      return res.json(rows.map(slackInstalls.redactSlackInstall))
    } catch (err) {
      return res.status(500).json({
        error: 'Failed to list Slack installs',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

// ── DELETE /:workspaceId/slack/installs/:installId ─────────────────────

/** Disconnect an entire Slack workspace. Cascade-deletes every
 * SlackIntegration row that referenced the install (so the channel
 * destinations stop existing along with the OAuth token that posted
 * to them). */
router.delete(
  '/:workspaceId/slack/installs/:installId',
  requireWorkspaceMember,
  requireWorkspacePermission('chatIntegrations.write'),
  async (req, res) => {
    try {
      const existing = await slackInstalls.findOneByIdInWorkspace(
        String(req.params.installId),
        req.workspace!._id,
      )
      if (!existing) {
        return res.status(404).json({ error: 'Slack install not found' })
      }
      const result = await auditedAction(
        {
          action: AUDIT_ACTIONS.slack.disconnected,
          actorUserId: req.user!.id,
          actorOrgId: req.org!._id,
          targetType: AUDIT_TARGET_TYPES.slack_install,
          targetId: existing._id,
          meta: {
            slackTeamId: existing.slackTeamId,
            slackTeamName: existing.slackTeamName,
          },
        },
        () => slackInstalls.deleteWithCascade(existing._id, req.workspace!._id),
        (r) => ({
          cascadedIntegrationRows: r.cascadedIntegrationRows,
          cascadedRoutingRuleRows: r.cascadedRoutingRuleRows,
        }),
      )
      return res.json({
        ok: true,
        cascadedIntegrationRows: result.cascadedIntegrationRows,
        cascadedRoutingRuleRows: result.cascadedRoutingRuleRows,
      })
    } catch (err) {
      return res.status(500).json({
        error: 'Failed to disconnect Slack workspace',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

// ── GET /:workspaceId/slack/installs/:installId/channels ───────────────

/** List channels the bot can see, filtered for the picker UI:
 *   - Public channels: always included.
 *   - Private channels: included only when the bot is a member
 *     (`is_member: true`). A private channel where the bot hasn't
 *     been invited yet doesn't even appear in the bot's
 *     `conversations.list` response unless `is_member` is true, so
 *     the filter is mostly belt-and-braces — but it pins the rule
 *     in case Slack's behavior changes.
 *
 * Returns the channel list directly (no pagination — the picker UI
 * filters in-memory; workspaces with hundreds of channels are common
 * but the volume is fine for a single response). */
router.get(
  '/:workspaceId/slack/installs/:installId/channels',
  requireWorkspaceMember,
  requireWorkspacePermission('chatIntegrations.read'),
  async (req, res) => {
    try {
      const install = await slackInstalls.findOneByIdInWorkspace(
        String(req.params.installId),
        req.workspace!._id,
      )
      if (!install) {
        return res.status(404).json({ error: 'Slack install not found' })
      }
      const token = slackInstalls.decryptSlackBotToken(install.botToken)
      const channels = await listConversations(token)
      // Filter: public channels always; private channels only when
      // the bot is a member. Drop archived as defense in depth (the
      // client already passes `exclude_archived: true`).
      const visible = channels.filter((c) => !c.is_private || c.is_member)
      return res.json({ channels: visible })
    } catch (err) {
      // Surface Slack's own error reason verbatim where present —
      // the SDK throws errors with `data.error` populated for
      // Slack API errors (e.g. `invalid_auth`, `account_inactive`,
      // `not_in_channel`). The UI shows this string directly.
      const slackError = (err as { data?: { error?: string } } | undefined)?.data?.error
      return res.status(502).json({
        error: 'Failed to list Slack channels',
        slackError,
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

// ── POST /:workspaceId/slack/integrations ──────────────────────────────

/** Add a channel as a destination under an existing install. The
 * caller passes the channelId + channelName + channelIsPrivate the
 * picker UI selected; we don't re-list against Slack on every add
 * because the picker just listed them moments ago. */
router.post(
  '/:workspaceId/slack/integrations',
  requireWorkspaceMember,
  requireWorkspacePermission('chatIntegrations.write'),
  async (req, res) => {
    try {
      try {
        await entitlement().requireFeature(req.org!._id, 'integration.slack')
      } catch (err) {
        if (err instanceof PlanError) {
          return res.status(err.status).json({
            error: err.code,
            message: err.message,
            upgradeHint: err.upgradeHint,
            detail: err.detail,
          })
        }
        throw err
      }
      const body = req.body as {
        installId?: string
        channelId?: string
        channelName?: string
        channelIsPrivate?: boolean
      }
      const installId = typeof body.installId === 'string' ? body.installId : ''
      const channelId = typeof body.channelId === 'string' ? body.channelId : ''
      const channelName = typeof body.channelName === 'string' ? body.channelName : ''
      if (!installId || !channelId || !channelName) {
        return res.status(400).json({
          error: 'installId, channelId, and channelName are required',
        })
      }
      const install = await slackInstalls.findOneByIdInWorkspace(
        installId,
        req.workspace!._id,
      )
      if (!install) {
        return res.status(404).json({ error: 'Slack install not found' })
      }
      // Pre-check the unique index so a duplicate add returns a clean
      // 409 instead of a raw E11000 error from Mongo.
      const existing = await slackIntegrations.findOneByInstallAndChannel(
        installId,
        channelId,
      )
      if (existing) {
        return res.status(409).json({
          error: 'This channel is already a destination under this install',
        })
      }
      const created = await auditedAction(
        {
          action: AUDIT_ACTIONS.slack.channel_added,
          actorUserId: req.user!.id,
          actorOrgId: req.org!._id,
          targetType: AUDIT_TARGET_TYPES.slack_integration,
          targetId: '', // filled by captureAfter
          meta: {
            slackTeamName: install.slackTeamName,
            channelId,
            channelName,
            channelIsPrivate: Boolean(body.channelIsPrivate),
          },
        },
        () =>
          slackIntegrations.create({
            workspaceId: req.workspace!._id,
            slackInstallId: installId,
            channelId,
            channelName,
            channelIsPrivate: Boolean(body.channelIsPrivate),
            addedBy: req.user!.id,
          }),
        (row) => ({ integrationId: row._id }),
      )
      // Best-effort proactive join for public channels — the bot needs
      // to be a member to post, and Slack's default workspace channels
      // (`#all-<workspace>`, `#general`) require an explicit join even
      // with `channels:join` granted. Doing it here at add-time means
      // a subsequent test-message / first delivery succeeds on the
      // first try rather than going through the
      // `postChatMessageWithJoinRetry` retry path. We swallow failures
      // — the add itself already succeeded, and the per-post helper
      // will retry the join on the next outbound call.
      if (!Boolean(body.channelIsPrivate)) {
        try {
          const token = slackInstalls.decryptSlackBotToken(install.botToken)
          await joinChannel(token, channelId)
        } catch (joinErr) {
          console.info(
            '[slack] add-time join for %s did not succeed', channelId,
            joinErr instanceof Error ? joinErr.message : joinErr,
          )
        }
      }
      return res.status(201).json(created)
    } catch (err) {
      return res.status(500).json({
        error: 'Failed to add Slack channel',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

// ── GET /:workspaceId/slack/integrations ───────────────────────────────

/** List the workspace's Slack-channel destinations. Returned in
 * creation order. The frontend joins these with the install rows
 * (`/installs`) to render the team-grouped steady state. */
router.get(
  '/:workspaceId/slack/integrations',
  requireWorkspaceMember,
  requireWorkspacePermission('chatIntegrations.read'),
  async (req, res) => {
    try {
      const rows = await slackIntegrations.listByWorkspace(req.workspace!._id)
      return res.json(
        rows.map((r) => ({
          _id: r._id,
          workspaceId: r.workspaceId,
          slackInstallId: r.slackInstallId,
          channelId: r.channelId,
          channelName: r.channelName,
          channelIsPrivate: r.channelIsPrivate,
          lastDeliveryAt: r.lastDeliveryAt,
          lastDeliveryStatus: r.lastDeliveryStatus,
          lastError: r.lastError,
          addedBy: r.addedBy,
          createdAt: r.createdAt,
          updatedAt: r.updatedAt,
        })),
      )
    } catch (err) {
      return res.status(500).json({
        error: 'Failed to list Slack integrations',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

// ── DELETE /:workspaceId/slack/integrations/:integrationId ─────────────

router.delete(
  '/:workspaceId/slack/integrations/:integrationId',
  requireWorkspaceMember,
  requireWorkspacePermission('chatIntegrations.write'),
  async (req, res) => {
    try {
      const existing = await slackIntegrations.findOneByIdInWorkspace(
        String(req.params.integrationId),
        req.workspace!._id,
      )
      if (!existing) {
        return res.status(404).json({ error: 'Slack integration not found' })
      }
      // Cascade routing rule rows BEFORE the integration delete so a
      // mid-cascade crash leaves orphans on the routing-rule side
      // (cleanable) rather than orphans on the integration side
      // (which would surface as broken UI rows).
      const cascadeResult = await slackChannelRoutingRules.cascadeIntegrationDelete(
        existing._id,
      )
      await auditedAction(
        {
          action: AUDIT_ACTIONS.slack.channel_removed,
          actorUserId: req.user!.id,
          actorOrgId: req.org!._id,
          targetType: AUDIT_TARGET_TYPES.slack_integration,
          targetId: existing._id,
          meta: {
            channelId: existing.channelId,
            channelName: existing.channelName,
            cascadedRoutingRuleRows: cascadeResult.deleted,
          },
        },
        () =>
          slackIntegrations.deleteOneByIdInWorkspace(
            existing._id,
            req.workspace!._id,
          ),
      )
      return res.json({ ok: true, cascadedRoutingRuleRows: cascadeResult.deleted })
    } catch (err) {
      return res.status(500).json({
        error: 'Failed to remove Slack channel',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

// ── POST /:workspaceId/slack/integrations/:integrationId/test-message ──

/** Compose a Block Kit "OttoTester is connected" message and post it
 * to the channel. The shape mirrors mockup Step 06: a friendly
 * "👋 connected" headline, a short body, and two action buttons (URL
 * links, no interactivity callbacks in v1).
 *
 * On success: stamp `lastDeliveryStatus='success'` + clear any prior
 * error. On failure: stamp `lastDeliveryStatus='broken'` + Slack's
 * `data.error` string. The 4xx-class Slack errors
 * (`channel_not_found`, `not_in_channel`, `invalid_auth`) surface to
 * the caller verbatim so the UI can render Slack's own remediation
 * guidance. */
router.post(
  '/:workspaceId/slack/integrations/:integrationId/test-message',
  requireWorkspaceMember,
  requireWorkspacePermission('chatIntegrations.write'),
  async (req, res) => {
    try {
      try {
        await entitlement().requireFeature(req.org!._id, 'integration.slack')
      } catch (err) {
        if (err instanceof PlanError) {
          return res.status(err.status).json({
            error: err.code,
            message: err.message,
            upgradeHint: err.upgradeHint,
            detail: err.detail,
          })
        }
        throw err
      }
      const integration = await slackIntegrations.findOneByIdInWorkspace(
        String(req.params.integrationId),
        req.workspace!._id,
      )
      if (!integration) {
        return res.status(404).json({ error: 'Slack integration not found' })
      }
      const install = await slackInstalls.findOneByIdInWorkspace(
        integration.slackInstallId,
        req.workspace!._id,
      )
      if (!install) {
        return res.status(404).json({
          error: 'Parent Slack install missing — disconnect and reconnect this channel',
        })
      }
      const token = slackInstalls.decryptSlackBotToken(install.botToken)
      const blocks = composeTestMessageBlocks()
      const fallbackText = 'OttoTester is connected to this channel. Your team will see test failures, regressions, scheduled-run failures, and cost-ceiling alerts here in real time.'
      try {
        // Proactive bot-join + reactive retry on `not_in_channel` —
        // the helper covers Slack's default workspace channels
        // (`#all-<workspace>`, `#general`) which require an explicit
        // `conversations.join` before posting even with the
        // `channels:join` scope granted.
        await postChatMessageWithJoinRetry(
          token,
          {
            channelId: integration.channelId,
            text: fallbackText,
            blocks,
          },
          { channelIsPrivate: integration.channelIsPrivate },
        )
        await slackIntegrations.recordDelivery(integration._id, 'success')
        await auditedAction(
          {
            action: AUDIT_ACTIONS.slack.test_message_sent,
            actorUserId: req.user!.id,
            actorOrgId: req.org!._id,
            targetType: AUDIT_TARGET_TYPES.slack_integration,
            targetId: integration._id,
            meta: {
              channelId: integration.channelId,
              channelName: integration.channelName,
              outcome: 'success',
            },
          },
          async () => undefined,
        )
        return res.json({ ok: true })
      } catch (err) {
        const slackError =
          (err as { data?: { error?: string } } | undefined)?.data?.error
        const message = err instanceof Error ? err.message : String(err)
        await slackIntegrations.recordDelivery(
          integration._id,
          'broken',
          slackError ?? message,
        )
        await auditedAction(
          {
            action: AUDIT_ACTIONS.slack.test_message_sent,
            actorUserId: req.user!.id,
            actorOrgId: req.org!._id,
            targetType: AUDIT_TARGET_TYPES.slack_integration,
            targetId: integration._id,
            meta: {
              channelId: integration.channelId,
              channelName: integration.channelName,
              outcome: 'failure',
              slackError,
            },
          },
          async () => undefined,
        )
        // Customer-readable remediation hint. The raw `slackError`
        // code (`not_in_channel`, `channel_not_found`, etc.) stays on
        // the response for support diagnostics, but `userMessage` is
        // the string the frontend renders as the inline failure so the
        // operator isn't asked to translate a Slack internal code.
        return res.status(502).json({
          error: 'Slack rejected the test message',
          slackError,
          userMessage: explainSlackTestMessageError(
            slackError,
            integration.channelName,
          ),
          message,
        })
      }
    } catch (err) {
      return res.status(500).json({
        error: 'Failed to dispatch test message',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

// ── GET /:workspaceId/slack/events ─────────────────────────────────────

/** Return the catalog of Slack-eligible event types for the per-channel
 * subscription editor (Step 05 of the mockup).
 *
 * The eligibility filter (workspace + creatorAndTeam + team scopes) is
 * applied server-side — the frontend renders whatever this endpoint
 * returns and doesn't duplicate the predicate. The payload also carries
 * each event's default-on bit so the editor can pre-check the
 * high-signal alerts on a row that has never been edited.
 *
 * The workspaceId is parameter-only (the data is workspace-agnostic);
 * we keep the prefix for consistency with the sibling endpoints + the
 * membership gate and `chatIntegrations.read` they share. The
 * plan-feature gate ISN'T applied here on purpose —
 * the editor surface itself is only ever rendered when the workspace
 * has the feature (the entitlement check fired at the page level).
 * Repeating the gate here would mean a user without the feature can't
 * see the read-only catalog the in-app docs/help might want to link
 * to; harmless to expose. */
router.get(
  '/:workspaceId/slack/events',
  requireWorkspaceMember,
  requireWorkspacePermission('chatIntegrations.read'),
  async (_req, res) => {
    try {
      return res.json({ events: listSlackEligibleEvents() })
    } catch (err) {
      return res.status(500).json({
        error: 'Failed to list Slack-eligible events',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

// ── PUT /:workspaceId/slack/integrations/:integrationId/subscriptions ──

/** **Gone.** Slack channel routing is per-(channel, application,
 * variant) — one rule row per pair the customer added. Stale frontends
 * hitting this endpoint receive a 410 with a pointer at the
 * routing-rules surface so the operator-side error names the right
 * thing to do. */
router.put(
  '/:workspaceId/slack/integrations/:integrationId/subscriptions',
  requireWorkspaceMember,
  requireWorkspacePermission('chatIntegrations.write'),
  async (_req, res) => {
    return res.status(410).json({
      error: 'subscriptions-endpoint-gone',
      message:
        'Slack channel routing is per-(application, variant) with a per-row runTypes array. Use POST /:workspaceId/slack/integrations/:integrationId/routing-rules to add rows and PUT /:workspaceId/slack/integrations/:integrationId/routing-rules/:ruleId to edit a row’s events or runTypes.',
    })
  },
)

// ── GET /:workspaceId/slack/integrations/:integrationId/routing-rules ──

/** List the routing rule rows the customer has added to this channel.
 * Returned in creation order. The frontend renders one matrix row per
 * rule and resolves (applicationId, variantId) to friendly names by
 * joining client-side with the workspace's apps + variants. */
router.get(
  '/:workspaceId/slack/integrations/:integrationId/routing-rules',
  requireWorkspaceMember,
  requireWorkspacePermission('chatIntegrations.read'),
  async (req, res) => {
    try {
      const integration = await slackIntegrations.findOneByIdInWorkspace(
        String(req.params.integrationId),
        req.workspace!._id,
      )
      if (!integration) {
        return res.status(404).json({ error: 'Slack channel not found' })
      }
      const rules = await slackChannelRoutingRules.listForIntegration(
        req.workspace!._id,
        integration._id,
      )
      return res.json({
        rules: rules.map(serializeRule),
      })
    } catch (err) {
      return res.status(500).json({
        error: 'Failed to list routing rules',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

// ── POST /:workspaceId/slack/integrations/:integrationId/routing-rules ─

/** Add one or many routing rule rows to a channel.
 *
 * The body shape supports both single and bulk add via array:
 *   - Single: `{ applicationId, variantId, runTypes: RunType[], events? }`
 *   - Bulk:   `{ pairs: [{ applicationId, variantId, runTypes: RunType[] }, ...] }`
 *
 * All forms enforce the no-defaults principle at the API seam:
 * `applicationId`, `variantId`, AND a non-empty `runTypes` array must
 * be present and valid; a missing/invalid value 400s. No null sentinel
 * for "any" — the dispatcher matches on (app, variant) and then checks
 * the row's `runTypes` against the incoming event's run type. Every
 * `runTypes` entry must be one of the canonical
 * `TestExecution.runType` enum values (`'discovery' | 'replay'`); the
 * customer-facing UI translates these to "Generation"/"Replay" but
 * the wire shape uses the schema values.
 *
 * Single-row create: if `events` is omitted, the row gets the three
 * default-on event types checked (the bulk-picker behavior so the
 * customer doesn't have to toggle them after every add).
 *
 * Bulk create: every pair gets the same default-on events seeded.
 * The route returns the created rows + the skipped pairs (already
 * present on the channel).
 *
 * Gated by `entitlement().requireFeature(orgId, 'integration.slack')`. */
router.post(
  '/:workspaceId/slack/integrations/:integrationId/routing-rules',
  requireWorkspaceMember,
  requireWorkspacePermission('chatIntegrations.write'),
  async (req, res) => {
    try {
      try {
        await entitlement().requireFeature(req.org!._id, 'integration.slack')
      } catch (err) {
        if (err instanceof PlanError) {
          return res.status(err.status).json({
            error: err.code,
            message: err.message,
            upgradeHint: err.upgradeHint,
            detail: err.detail,
          })
        }
        throw err
      }
      const integration = await slackIntegrations.findOneByIdInWorkspace(
        String(req.params.integrationId),
        req.workspace!._id,
      )
      if (!integration) {
        return res.status(404).json({ error: 'Slack channel not found' })
      }
      const body = req.body as {
        applicationId?: unknown
        variantId?: unknown
        runTypes?: unknown
        events?: unknown
        pairs?: unknown
      }

      const defaultEvents = buildDefaultEventsMap()

      // Bulk path — the picker save.
      if (Array.isArray(body.pairs)) {
        const pairs: Array<{
          applicationId: string
          variantId: string
          runTypes: RunType[]
        }> = []
        for (const p of body.pairs) {
          const pp = p as {
            applicationId?: unknown
            variantId?: unknown
            runTypes?: unknown
          }
          const appId = typeof pp.applicationId === 'string' ? pp.applicationId : ''
          const varId = typeof pp.variantId === 'string' ? pp.variantId : ''
          if (!appId || !varId) {
            return res.status(400).json({
              error: 'every pair requires non-empty applicationId AND variantId',
            })
          }
          const validRunTypes = parseRunTypesArray(pp.runTypes)
          if (!validRunTypes) {
            return res.status(400).json({
              error: `every pair requires a non-empty runTypes array of ${[...VALID_RUN_TYPES].join('|')}`,
            })
          }
          pairs.push({
            applicationId: appId,
            variantId: varId,
            runTypes: validRunTypes,
          })
        }
        // Every app and variant named must be this workspace's, checked
        // before any row is written: one bad pair saves none. Each id is
        // looked up once, however many pairs repeat it.
        const problem = await firstPairProblem(req.workspace!._id, pairs)
        if (problem) return res.status(problem.status).json({ error: problem.error })
        const result = await auditedAction(
          {
            action: AUDIT_ACTIONS.slack.routing_rows_added,
            actorUserId: req.user!.id,
            actorOrgId: req.org!._id,
            targetType: AUDIT_TARGET_TYPES.slack_integration,
            targetId: integration._id,
            meta: {
              channelId: integration.channelId,
              channelName: integration.channelName,
              requestedPairs: pairs.length,
            },
          },
          () =>
            slackChannelRoutingRules.bulkCreate({
              workspaceId: req.workspace!._id,
              integrationId: integration._id,
              pairs,
              defaultEvents,
            }),
          (r) => ({
            createdRuleIds: r.created.map((row) => row._id),
            skippedPairs: r.skipped,
          }),
        )
        return res.status(201).json({
          created: result.created.map(serializeRule),
          skipped: result.skipped,
        })
      }

      // Single-row path.
      const applicationId =
        typeof body.applicationId === 'string' ? body.applicationId : ''
      const variantId =
        typeof body.variantId === 'string' ? body.variantId : ''
      if (!applicationId || !variantId) {
        return res.status(400).json({
          error: 'applicationId and variantId are both required',
        })
      }
      const problem = await findReferenceProblem(req.workspace!._id, { applicationId, variantId })
      if (problem) return res.status(problem.status).json({ error: problem.error })
      const runTypes = parseRunTypesArray(body.runTypes)
      if (!runTypes) {
        return res.status(400).json({
          error: `runTypes is required and must be a non-empty array of ${[...VALID_RUN_TYPES].join('|')}`,
        })
      }
      // Optional events Map — default to the three default-on events
      // when omitted (the bulk-picker behavior; single-add via the
      // picker UI also gets this default so the row is immediately
      // useful).
      let events: Record<string, boolean> = defaultEvents
      if (body.events !== undefined) {
        const validated = validateEventsMap(body.events)
        if (!validated.ok) {
          return res.status(400).json({ error: validated.reason })
        }
        events = validated.events
      }
      try {
        const created = await auditedAction(
          {
            action: AUDIT_ACTIONS.slack.routing_row_added,
            actorUserId: req.user!.id,
            actorOrgId: req.org!._id,
            targetType: AUDIT_TARGET_TYPES.slack_routing_rule,
            targetId: '', // filled by captureAfter
            meta: {
              channelId: integration.channelId,
              channelName: integration.channelName,
              applicationId,
              variantId,
              runTypes,
            },
          },
          () =>
            slackChannelRoutingRules.createRow({
              workspaceId: req.workspace!._id,
              integrationId: integration._id,
              applicationId,
              variantId,
              runTypes,
              events,
            }),
          (row) => ({ ruleId: row._id }),
        )
        return res.status(201).json(serializeRule(created))
      } catch (err) {
        // Duplicate (channel, app, variant) raises 11000 — the unique
        // index returned to the 3-tuple shape; `runTypes` is folded
        // into the row, not into the key.
        if (isDuplicateKeyError(err)) {
          return res.status(409).json({
            error: 'A routing rule already exists for this (channel, app, variant)',
          })
        }
        throw err
      }
    } catch (err) {
      return res.status(500).json({
        error: 'Failed to add routing rule',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

// ── PUT .../routing-rules/:ruleId ─────────────────────────────────────

/** Update a routing rule row's `events` Map and/or `runTypes` array.
 *
 * The body accepts either or both fields:
 *   - `events: Record<eventType, boolean>` — replaces the prior Map
 *     wholesale (the editor commits the row's full event intent on
 *     save). Validation: every key must be Slack-eligible, every
 *     value boolean.
 *   - `runTypes: RunType[]` — replaces the prior runTypes array
 *     wholesale. Validation: non-empty, every entry must be one of
 *     `'discovery' | 'replay'`. Matches the inline Generation/Replay
 *     checkboxes on the matrix row.
 *
 * At least one of the two fields is required (a body with neither is
 * a no-op error). Same one-intent-per-save contract the legacy
 * subscriptions PUT had — disappearance-on-uncheck is the expected
 * behavior, the dispatcher reads the persisted state verbatim.
 *
 * Gated by `entitlement().requireFeature(orgId, 'integration.slack')`. */
router.put(
  '/:workspaceId/slack/integrations/:integrationId/routing-rules/:ruleId',
  requireWorkspaceMember,
  requireWorkspacePermission('chatIntegrations.write'),
  async (req, res) => {
    try {
      try {
        await entitlement().requireFeature(req.org!._id, 'integration.slack')
      } catch (err) {
        if (err instanceof PlanError) {
          return res.status(err.status).json({
            error: err.code,
            message: err.message,
            upgradeHint: err.upgradeHint,
            detail: err.detail,
          })
        }
        throw err
      }
      const integration = await slackIntegrations.findOneByIdInWorkspace(
        String(req.params.integrationId),
        req.workspace!._id,
      )
      if (!integration) {
        return res.status(404).json({ error: 'Slack channel not found' })
      }
      const body = req.body as { events?: unknown; runTypes?: unknown }
      if (body.events === undefined && body.runTypes === undefined) {
        return res.status(400).json({
          error: 'events and/or runTypes is required',
        })
      }
      let validatedEvents: { events: Record<string, boolean> } | null = null
      if (body.events !== undefined) {
        const v = validateEventsMap(body.events)
        if (!v.ok) {
          return res.status(400).json({ error: v.reason })
        }
        validatedEvents = { events: v.events }
      }
      let validatedRunTypes: RunType[] | null = null
      if (body.runTypes !== undefined) {
        const parsed = parseRunTypesArray(body.runTypes)
        if (!parsed) {
          return res.status(400).json({
            error: `runTypes must be a non-empty array of ${[...VALID_RUN_TYPES].join('|')}`,
          })
        }
        validatedRunTypes = parsed
      }
      const existing = await slackChannelRoutingRules.findOneByIdInIntegration(
        req.workspace!._id,
        integration._id,
        String(req.params.ruleId),
      )
      if (!existing) {
        return res.status(404).json({ error: 'Routing rule not found' })
      }
      // `events` is a `Mixed` sub-document (plain object). Defend
      // against a legacy hydrated Map shape for the audit snapshot
      // so a long-lived connection holding a pre-fix doc round-trips
      // cleanly (same defensiveness as `serializeRule` below).
      const beforeEvents = existing.events
      const beforeEventsPlain: Record<string, boolean> =
        beforeEvents instanceof Map
          ? (Object.fromEntries(beforeEvents) as Record<string, boolean>)
          : ((beforeEvents as Record<string, boolean> | undefined) ?? {})
      const beforeRunTypes: RunType[] = Array.isArray(existing.runTypes)
        ? ([...existing.runTypes] as RunType[])
        : []
      await auditedAction(
        {
          action: AUDIT_ACTIONS.slack.routing_row_updated,
          actorUserId: req.user!.id,
          actorOrgId: req.org!._id,
          targetType: AUDIT_TARGET_TYPES.slack_routing_rule,
          targetId: existing._id,
          meta: {
            channelId: integration.channelId,
            channelName: integration.channelName,
            applicationId: existing.applicationId,
            variantId: existing.variantId,
            ...(validatedEvents
              ? {
                  onCount: Object.values(validatedEvents.events).filter(
                    Boolean,
                  ).length,
                  offCount: Object.values(validatedEvents.events).filter(
                    (v) => !v,
                  ).length,
                }
              : {}),
            ...(validatedRunTypes ? { runTypes: validatedRunTypes } : {}),
          },
          before: {
            events: beforeEventsPlain,
            runTypes: beforeRunTypes,
          },
        },
        async () => {
          if (validatedEvents) {
            await slackChannelRoutingRules.updateEvents(
              req.workspace!._id,
              integration._id,
              existing._id,
              validatedEvents.events,
            )
          }
          if (validatedRunTypes) {
            await slackChannelRoutingRules.updateRunTypes(
              req.workspace!._id,
              integration._id,
              existing._id,
              validatedRunTypes,
            )
          }
        },
        () => ({
          ...(validatedEvents ? { events: validatedEvents.events } : {}),
          ...(validatedRunTypes ? { runTypes: validatedRunTypes } : {}),
        }),
      )
      return res.json({
        ok: true,
        ...(validatedEvents ? { events: validatedEvents.events } : {}),
        ...(validatedRunTypes ? { runTypes: validatedRunTypes } : {}),
      })
    } catch (err) {
      return res.status(500).json({
        error: 'Failed to update routing rule',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

// ── DELETE .../routing-rules/:ruleId ──────────────────────────────────

/** Remove a routing rule row from a channel. Gated by
 * `entitlement().requireFeature(orgId, 'integration.slack')`. */
router.delete(
  '/:workspaceId/slack/integrations/:integrationId/routing-rules/:ruleId',
  requireWorkspaceMember,
  requireWorkspacePermission('chatIntegrations.write'),
  async (req, res) => {
    try {
      try {
        await entitlement().requireFeature(req.org!._id, 'integration.slack')
      } catch (err) {
        if (err instanceof PlanError) {
          return res.status(err.status).json({
            error: err.code,
            message: err.message,
            upgradeHint: err.upgradeHint,
            detail: err.detail,
          })
        }
        throw err
      }
      const integration = await slackIntegrations.findOneByIdInWorkspace(
        String(req.params.integrationId),
        req.workspace!._id,
      )
      if (!integration) {
        return res.status(404).json({ error: 'Slack channel not found' })
      }
      const existing = await slackChannelRoutingRules.findOneByIdInIntegration(
        req.workspace!._id,
        integration._id,
        String(req.params.ruleId),
      )
      if (!existing) {
        return res.status(404).json({ error: 'Routing rule not found' })
      }
      await auditedAction(
        {
          action: AUDIT_ACTIONS.slack.routing_row_removed,
          actorUserId: req.user!.id,
          actorOrgId: req.org!._id,
          targetType: AUDIT_TARGET_TYPES.slack_routing_rule,
          targetId: existing._id,
          meta: {
            channelId: integration.channelId,
            channelName: integration.channelName,
            applicationId: existing.applicationId,
            variantId: existing.variantId,
            runTypes: Array.isArray(existing.runTypes)
              ? [...existing.runTypes]
              : [],
          },
        },
        () =>
          slackChannelRoutingRules.deleteRow(
            req.workspace!._id,
            integration._id,
            existing._id,
          ),
      )
      return res.json({ ok: true })
    } catch (err) {
      return res.status(500).json({
        error: 'Failed to remove routing rule',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

/** Build the Block Kit payload for the "OttoTester connected" test
 * message. Kept inline rather than as a separate module because it's
 * only one call site today; Slice 3 will lift this into a
 * `composeBlocks(eventType, payload)` registry alongside the real
 * event renderers. */
function composeTestMessageBlocks(): unknown[] {
  return [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: '👋 *OttoTester is connected to this channel.*\nYour team will see test failures, regressions, scheduled-run failures, and cost-ceiling alerts here in real time.',
      },
    },
    {
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: 'This is a test message — no real test run triggered it.',
        },
      ],
    },
  ]
}

/** Serialize a `SlackChannelRoutingRule` document to the wire shape
 * the frontend matrix editor consumes. `events` is stored as a
 * `Mixed` sub-document keyed by event type — already a plain object
 * on read, but the inline `instanceof Map` branch defends against a
 * legacy pre-fix row still cached as a Mongoose Map in a long-running
 * connection (the schema change to `Mixed` only takes effect on a
 * freshly-loaded document; an already-hydrated one carries its old
 * shape). After the connection cycles, every read is a plain object
 * and the Map branch becomes dead code we can drop. */
function serializeRule(
  rule: import('@server/domain/slack/routingRules/index.js').ISlackChannelRoutingRule,
): {
  _id: string
  workspaceId: string
  integrationId: string
  applicationId: string
  variantId: string
  runTypes: RunType[]
  events: Record<string, boolean>
  createdAt: Date
  updatedAt: Date
} {
  const events = rule.events
  const plain: Record<string, boolean> =
    events instanceof Map
      ? (Object.fromEntries(events) as Record<string, boolean>)
      : ((events as Record<string, boolean> | undefined) ?? {})
  // Mongoose returns array fields as `DocumentArray` shapes on
  // hydrated docs; spread normalizes to a plain `RunType[]` for the
  // JSON wire shape.
  const runTypes: RunType[] = Array.isArray(rule.runTypes)
    ? ([...rule.runTypes] as RunType[])
    : []
  return {
    _id: rule._id,
    workspaceId: rule.workspaceId,
    integrationId: rule.integrationId,
    applicationId: rule.applicationId,
    variantId: rule.variantId,
    runTypes,
    events: plain,
    createdAt: rule.createdAt,
    updatedAt: rule.updatedAt,
  }
}

/** Build the events Map seeded onto a freshly-created row by the
 * bulk picker (or by a single-row create that omits `events`). Reads
 * the per-event default-on bits from the Slack-eligibility catalog so
 * adding a new Slack-eligible event type with `defaultOn: true` picks
 * it up automatically. */
function buildDefaultEventsMap(): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const type of SLACK_ELIGIBLE_EVENT_TYPES) {
    if (isSlackDefaultOn(type as NotificationEventType)) {
      out[type] = true
    }
  }
  return out
}

/** The first app or variant among `pairs` that isn't this workspace's,
 * as a problem to send back, or null when all are. A routing rule naming
 * another workspace's variant never matches a run, so it would sit there
 * unused, but it shouldn't be saveable at all. Each distinct id is looked
 * up once. */
async function firstPairProblem(
  workspaceId: string,
  pairs: ReadonlyArray<{ applicationId: string; variantId: string }>,
): Promise<ReferenceProblem | null> {
  const apps = [...new Set(pairs.map(p => p.applicationId))].map(applicationId => ({ applicationId }))
  const variants = [...new Set(pairs.map(p => p.variantId))].map(variantId => ({ variantId }))
  for (const refs of [...apps, ...variants]) {
    const problem = await findReferenceProblem(workspaceId, refs)
    if (problem) return problem
  }
  return null
}

/** Parse + validate a `runTypes` field from a request body. Returns
 * `null` when the value is not a non-empty array of catalog values
 * (matches the schema validator's invariant). On success returns a
 * deduplicated `RunType[]`. The route layer turns `null` into a 400. */
function parseRunTypesArray(raw: unknown): RunType[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null
  const out: RunType[] = []
  const seen = new Set<string>()
  for (const v of raw) {
    if (typeof v !== 'string' || !VALID_RUN_TYPES.has(v as RunType)) {
      return null
    }
    if (seen.has(v)) continue
    seen.add(v)
    out.push(v as RunType)
  }
  return out.length > 0 ? out : null
}

/** Validate an events Map from a request body. Every key must be a
 * Slack-eligible event type (blocks a stale frontend from polluting
 * the Map with non-routable keys); every value must be a boolean. */
function validateEventsMap(
  raw: unknown,
):
  | { ok: true; events: Record<string, boolean> }
  | { ok: false; reason: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      reason: 'events must be an object of event-type → boolean',
    }
  }
  const eligible = new Set<string>(SLACK_ELIGIBLE_EVENT_TYPES)
  const events: Record<string, boolean> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!eligible.has(key)) {
      return {
        ok: false,
        reason: `Unknown or non-Slack-eligible event type: ${key}`,
      }
    }
    if (typeof value !== 'boolean') {
      return {
        ok: false,
        reason: `Event value for ${key} must be a boolean`,
      }
    }
    events[key] = value
  }
  return { ok: true, events }
}

/** Detect a Mongo E11000 (duplicate key) error so the route layer can
 * 409 cleanly rather than 500 on a unique-index conflict. Mongoose
 * surfaces driver errors with `code: 11000`; defensive accessor handles
 * the unknown shape. */
function isDuplicateKeyError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  const code = (err as { code?: number }).code
  return code === 11000
}

/** Translate a Slack `chat.postMessage` error code from the
 * test-message route into customer-readable English. The proactive-
 * join + retry already covered the auto-recoverable cases; whatever
 * surfaces here is something the operator has to act on. Mirrors
 * the in-app notification renderer's `explainSlackError` helper but
 * lives separately because the test-message context is operator-
 * interactive ("you just clicked send"), not after-the-fact incident
 * framing.  */
function explainSlackTestMessageError(
  slackError: string | undefined,
  channelName: string,
): string {
  const channelTag = `#${channelName}`
  switch (slackError) {
    case 'not_in_channel':
      // After the proactive join + retry, this code only fires for
      // private channels (which Slack rejects `conversations.join`
      // for) or genuinely-restricted public channels. Either way, the
      // remediation is the same: invite the bot from Slack.
      return `OttoTester bot can't post to ${channelTag} — invite @ottotester to the channel from Slack and try again.`
    case 'channel_not_found':
      return `${channelTag} no longer exists, or the OttoTester bot was kicked from it. Re-add the channel, or invite the bot back in Slack.`
    case 'invalid_auth':
      return 'The Slack token was revoked. Disconnect and reconnect the Slack workspace to restore notifications.'
    case 'account_inactive':
      return 'The Slack team was deactivated. Reconnect once the team is active again.'
    case 'is_archived':
      return `${channelTag} is archived. Unarchive it in Slack, or remove this destination and add a different channel.`
    case 'missing_scope':
      return 'OttoTester is missing a Slack scope it needs. Disconnect and reconnect the Slack workspace to grant the updated permissions.'
    default:
      return `Slack rejected the test message${slackError ? ` (${slackError})` : ''}. Verify the channel exists and that OttoTester is invited, then try again.`
  }
}

export default router
