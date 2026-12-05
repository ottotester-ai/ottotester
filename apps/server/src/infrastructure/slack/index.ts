/**
 * `infrastructure/slack/` — Slack OAuth + Web API primitives.
 *
 * Thin barrel: config + state token + Web API client. The Slack
 * delivery layer in `application/notifications/` composes Block Kit
 * payloads and posts them through this client.
 */
export {
  isSlackConfigured,
  getSlackAppConfig,
  buildSlackAuthorizeUrl,
  SLACK_BOT_SCOPES,
  type SlackAppConfig,
} from './slackAppConfig.js'
export {
  signSlackOAuthState,
  verifySlackOAuthState,
  peekSlackOAuthStateWorkspaceId,
  type SlackOAuthState,
} from './oauthState.js'
export {
  exchangeOAuthCode,
  listConversations,
  postChatMessage,
  postChatMessageWithJoinRetry,
  joinChannel,
  type SlackOAuthAccessResult,
  type SlackChannelSummary,
  type SlackPostMessageInput,
  type SlackJoinResult,
} from './slackClient.js'
