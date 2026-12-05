/**
 * Public surface for the `slack/routingRules` domain module.
 *
 * Mirrors the Slack-install / Slack-integration barrels: re-exports the
 * repository's API. Routes and application code import from here, never
 * from `db/models/SlackChannelRoutingRule.ts` (ADR 0008 "Domain object
 * isolation").
 */
export * from './slackChannelRoutingRuleRepository.js'
