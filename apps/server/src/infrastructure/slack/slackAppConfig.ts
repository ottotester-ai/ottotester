/**
 * Slack app configuration — reads the `SLACK_*` env vars and exposes
 * a helper to build the authorize URL the frontend redirects to.
 *
 * The integration is opt-in: an environment with the vars unset
 * simply doesn't offer Slack OAuth. Callers on a path that must
 * degrade gracefully check `isSlackConfigured()` first;
 * `getSlackAppConfig()` throws when the config is incomplete.
 *
 * Bot-token scopes the OAuth flow requests:
 *   - `chat:write`     — post messages as the bot
 *   - `channels:read`  — list public channels for the picker UI
 *   - `channels:join`  — let the bot self-join a public channel when
 *                        the customer adds it as a destination
 *   - `groups:read`    — list private channels the bot is a member of
 *                        (private channels the bot has NOT been
 *                        invited to are not visible to Slack's
 *                        `conversations.list` for the bot at all)
 */

/** The bot-token scopes the OAuth flow requests. Pinned in code so a
 * future scope addition is visible in the diff (the customer will
 * have to reauthorize when scopes change). */
export const SLACK_BOT_SCOPES = [
  'chat:write',
  'channels:read',
  'channels:join',
  'groups:read',
] as const

export interface SlackAppConfig {
  clientId: string
  clientSecret: string
  redirectUri: string
}

/** True when all three `SLACK_*` vars are present. */
export function isSlackConfigured(): boolean {
  return Boolean(
    process.env.SLACK_CLIENT_ID?.trim() &&
    process.env.SLACK_CLIENT_SECRET?.trim() &&
    process.env.SLACK_REDIRECT_URI?.trim(),
  )
}

/** Resolve the Slack app config, or throw if it's not fully set.
 * Guard graceful-degradation paths with `isSlackConfigured()`. */
export function getSlackAppConfig(): SlackAppConfig {
  const clientId = process.env.SLACK_CLIENT_ID?.trim()
  const clientSecret = process.env.SLACK_CLIENT_SECRET?.trim()
  const redirectUri = process.env.SLACK_REDIRECT_URI?.trim()
  if (!clientId || !clientSecret || !redirectUri) {
    throw new Error(
      '[slack] Slack OAuth is not configured — set SLACK_CLIENT_ID, ' +
        'SLACK_CLIENT_SECRET, SLACK_REDIRECT_URI',
    )
  }
  return { clientId, clientSecret, redirectUri }
}

/** Build the Slack authorize URL the frontend redirects the browser
 * to. `state` is the signed CSRF token (see `oauthState.ts`); Slack
 * echoes it back to our callback verbatim. */
export function buildSlackAuthorizeUrl(
  clientId: string,
  redirectUri: string,
  state: string,
): string {
  const url = new URL('https://slack.com/oauth/v2/authorize')
  url.searchParams.set('client_id', clientId)
  url.searchParams.set('scope', SLACK_BOT_SCOPES.join(','))
  url.searchParams.set('redirect_uri', redirectUri)
  url.searchParams.set('state', state)
  return url.toString()
}
