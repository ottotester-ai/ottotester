/**
 * Public surface for the `slack/outbox` domain module.
 *
 * Mirrors the `notificationOutbox` / `ci/webhookOutbox` barrels:
 * re-exports the repository's API + the persisted row shape. The
 * Slack dispatcher and the application-layer enqueue helper import
 * from here; routes never touch this module directly (Slack delivery
 * is fired by event-driven enqueue, not by request handlers).
 */
export * from './slackOutboxRepository.js'
