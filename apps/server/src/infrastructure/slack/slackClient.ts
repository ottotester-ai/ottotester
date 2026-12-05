/**
 * Slack Web API client wrapper — the single audit point for outbound
 * HTTP calls to slack.com.
 *
 * Uses the official `@slack/web-api` package. Each operation is a
 * module-level async function (vs a class) so test mocks can replace
 * a single export at the module boundary
 * (`vi.mock('@server/infrastructure/slack/slackClient.js', ...)`)
 * without having to mock a class instance. Mirrors the shape the rest
 * of `infrastructure/` uses for vendor SDKs.
 *
 * Operations:
 *   - `exchangeOAuthCode`              — `oauth.v2.access` (OAuth callback)
 *   - `listConversations`              — `conversations.list` (picker)
 *   - `postChatMessage`                — `chat.postMessage` (raw post)
 *   - `joinChannel`                    — `conversations.join` (public-channel
 *                                        bot self-join, including default
 *                                        channels like `#all-<workspace>`
 *                                        and `#general` which require an
 *                                        explicit join before posting)
 *   - `postChatMessageWithJoinRetry`   — orchestration: proactive join +
 *                                        post + retry-once on
 *                                        `not_in_channel`. The two
 *                                        outbound post paths
 *                                        (test-message + delivery
 *                                        dispatcher) call this so the
 *                                        join-then-post choreography
 *                                        lives in one place.
 *
 * Errors surface as the raw Slack `SlackApiError` (or `SlackError`)
 * the SDK throws — the routes inspect `error.code` /
 * `error.data?.error` to surface Slack's own remediation strings
 * verbatim (per the design's "surface Slack's reason" affordance).
 */
import { WebClient } from '@slack/web-api'
import { getSlackAppConfig } from './slackAppConfig.js'

/** Subset of the `oauth.v2.access` response shape we depend on. The
 * SDK's full response type carries many additional fields we don't
 * use; narrow here so a future SDK upgrade doesn't surface unused
 * surface area to call sites. */
export interface SlackOAuthAccessResult {
  accessToken: string // bot token (xoxb-...)
  teamId: string
  teamName: string
  /** Team subdomain — the SDK provides this on enterprise installs
   * but not always on the free tier. Optional accordingly. */
  teamDomain?: string
  scope: string // comma-separated
  botUserId: string
}

/** Subset of `conversations.list` channel shape. */
export interface SlackChannelSummary {
  id: string
  name: string
  is_private: boolean
  /** True if the bot user is in the channel. Slack populates this
   * on channels the bot can access; for public channels the bot
   * isn't a member of, it's typically false (but the channel is
   * still listable). */
  is_member: boolean
  num_members?: number
}

/** Exchange the OAuth code returned by Slack's authorize redirect for
 * a bot token + team identity. Throws on any Slack error response so
 * the route handler can surface `error_description` verbatim. */
export async function exchangeOAuthCode(
  code: string,
): Promise<SlackOAuthAccessResult> {
  const { clientId, clientSecret, redirectUri } = getSlackAppConfig()
  // No bot token needed for oauth.v2.access — pass empty WebClient
  // and call with form fields. The SDK accepts the public-client
  // path here.
  const client = new WebClient()
  const response = await client.oauth.v2.access({
    client_id: clientId,
    client_secret: clientSecret,
    code,
    redirect_uri: redirectUri,
  })
  // The SDK throws on `ok: false`; if we got here, the response is
  // ok. Narrow the shape — Slack's response is heavily typed but
  // contains many optional fields, only a few of which we need.
  const botUserId = response.bot_user_id
  const accessToken = response.access_token
  const team = response.team
  if (!accessToken || !botUserId || !team?.id) {
    throw new Error(
      '[slack] oauth.v2.access response missing required fields ' +
        '(access_token / bot_user_id / team.id) — Slack response shape changed?',
    )
  }
  return {
    accessToken,
    teamId: team.id,
    teamName: team.name ?? '',
    teamDomain: (team as { domain?: string }).domain,
    scope: response.scope ?? '',
    botUserId,
  }
}

/** List conversations (channels) the bot can see, given its token.
 * Slack's pagination cursor is followed exhaustively here — for
 * workspaces with hundreds of channels the picker UI is the load-
 * bearing surface so the operator can search-filter; we deliver the
 * full list once and let the frontend filter in-memory.
 *
 * The filter at this layer is by `types` — both public and private
 * channels. Per-channel "include this one?" filtering (e.g. exclude
 * private channels the bot isn't a member of) lives at the route
 * level; this client returns the raw list. */
export async function listConversations(
  botToken: string,
): Promise<SlackChannelSummary[]> {
  const client = new WebClient(botToken)
  const channels: SlackChannelSummary[] = []
  let cursor: string | undefined = undefined
  // Pagination loop bounded by Slack's hard server-side cap. Each
  // page is up to `limit` channels; the SDK's response includes a
  // `next_cursor` when more pages exist.
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const response = await client.conversations.list({
      limit: 200,
      cursor,
      types: 'public_channel,private_channel',
      exclude_archived: true,
    })
    const page = (response.channels ?? []) as Array<{
      id?: string
      name?: string
      is_private?: boolean
      is_member?: boolean
      num_members?: number
    }>
    for (const c of page) {
      if (!c.id || !c.name) continue
      channels.push({
        id: c.id,
        name: c.name,
        is_private: Boolean(c.is_private),
        is_member: Boolean(c.is_member),
        num_members: typeof c.num_members === 'number' ? c.num_members : undefined,
      })
    }
    cursor = response.response_metadata?.next_cursor
    if (!cursor) break
  }
  return channels
}

/** Block Kit message payload accepted by `chat.postMessage`. We pass
 * through a `blocks` array (Slack's structured message format) plus
 * a fallback `text` (used by Slack notification surfaces that can't
 * render Block Kit — mobile push, email digest).
 *
 * `threadTs` opts the post into thread-reply mode — Slack uses the
 * provided timestamp as the parent message id and the new post lands
 * as a reply under it. Slice 3's threading logic resolves the cursor
 * before calling here. */
export interface SlackPostMessageInput {
  channelId: string
  text: string
  blocks: unknown[]
  threadTs?: string
}

/** Post a message to a Slack channel. Returns the message timestamp
 * (`ts`) Slack assigns — Slice 3 stashes it for threading future
 * related events. Throws on any Slack error; the dispatcher maps the
 * error's `data.error` to a `lastDeliveryStatus='broken'` row.
 *
 * `retryConfig: { retries: 0 }` opts out of the SDK's built-in
 * retry-on-429 loop so a 429 surfaces to the outbox dispatcher
 * immediately. The dispatcher's `markFailed(retryAfterSeconds)`
 * path requeues with the Slack-supplied backoff; long retries
 * shouldn't tie up the dispatcher's lease. */
export async function postChatMessage(
  botToken: string,
  input: SlackPostMessageInput,
): Promise<{ ts: string }> {
  const client = new WebClient(botToken, { retryConfig: { retries: 0 } })
  const response = await client.chat.postMessage({
    channel: input.channelId,
    text: input.text,
    blocks: input.blocks as never,
    ...(input.threadTs ? { thread_ts: input.threadTs } : {}),
  })
  if (!response.ts) {
    throw new Error(
      '[slack] chat.postMessage returned no ts — Slack response shape changed?',
    )
  }
  return { ts: response.ts }
}

/** Outcome of a `conversations.join` attempt.
 *   - `joined: true`           — Slack added the bot to the channel
 *                                in response to this call.
 *   - `alreadyMember: true`    — Slack reported the bot was already a
 *                                member (Slack returns `ok: true` with
 *                                `already_in_channel: true` instead of
 *                                throwing an error for this state).
 * Both outcomes are success-ish from the caller's perspective: the bot
 * IS in the channel after the call returns. */
export interface SlackJoinResult {
  joined: boolean
  alreadyMember: boolean
}

/** Self-join a public channel so the bot can post into it. Required
 * for `chat.postMessage` to succeed on channels the bot wasn't
 * invited to; Slack's default workspace channels (`#all-<workspace>`,
 * `#general`) in particular require this explicit join even with the
 * `channels:join` scope.
 *
 * Private channels can only be joined via human `/invite @ottotester`
 * in Slack itself; calling this for a private channel raises a Slack
 * error (`method_not_supported_for_channel_type` or similar). Callers
 * that know the channel is private should not call this helper.
 *
 * `already_in_channel` is NOT thrown by the SDK — Slack returns
 * `ok: true` with the channel object and the boolean flag. We map it
 * to `alreadyMember: true` here so call sites can stop branching on the
 * Slack-specific response shape. */
export async function joinChannel(
  botToken: string,
  channelId: string,
): Promise<SlackJoinResult> {
  const client = new WebClient(botToken, { retryConfig: { retries: 0 } })
  // Slack's `conversations.join` returns `ok: true` regardless of
  // whether the bot was already a member; the `already_in_channel`
  // boolean sits at the top level of the response (NOT on `channel.*`).
  // The SDK does NOT throw for the already-member case.
  const response = await client.conversations.join({ channel: channelId })
  const channel = (response as { channel?: { is_member?: boolean } }).channel
  const alreadyMember = Boolean(
    (response as { already_in_channel?: boolean }).already_in_channel,
  )
  // If neither flag is conclusively true the join still succeeded
  // (ok:true) — Slack just didn't surface a granular signal. Treat
  // that as `joined: true`.
  return {
    joined: !alreadyMember && Boolean(channel?.is_member ?? true),
    alreadyMember,
  }
}

/** Post a message with proactive-join + reactive retry on
 * `not_in_channel`. Single entry point for outbound posts so the
 * "make sure the bot's in the channel first" choreography lives in
 * one place rather than being open-coded at every call site.
 *
 * Flow:
 *   1. If `channelIsPrivate` is false, attempt `conversations.join`
 *      first. A successful join (or `already_in_channel`) is the
 *      happy path. A join failure for a public channel is recorded
 *      but does NOT abort — Slack sometimes lags between scope grant
 *      and the join API picking it up, and we'd rather see the more
 *      specific `chat.postMessage` failure than mask it.
 *   2. Call `chat.postMessage`.
 *   3. If the post fails with `not_in_channel` AND the channel is
 *      public, attempt one more `conversations.join` + retry the
 *      post. Covers the edge case where the first join call returned
 *      a non-error response that didn't actually grant membership.
 *   4. If the retried post also fails with `not_in_channel` (or any
 *      other error), throw — the caller's outcome mapping handles
 *      the surface (test-message inline error, delivery dispatcher
 *      mark-broken).
 *
 * Private channels skip the proactive join entirely (Slack rejects
 * `conversations.join` for them); the post either succeeds or surfaces
 * `not_in_channel`, which the caller translates into the
 * "/invite @ottotester" remediation copy. */
export async function postChatMessageWithJoinRetry(
  botToken: string,
  input: SlackPostMessageInput,
  opts: { channelIsPrivate: boolean },
): Promise<{ ts: string }> {
  // 1) Proactive join — public channels only.
  if (!opts.channelIsPrivate) {
    try {
      await joinChannel(botToken, input.channelId)
    } catch (joinErr) {
      // Swallow the proactive-join failure. The subsequent
      // postChatMessage either succeeds (the bot was already in)
      // or fails with a specific error code (e.g. `channel_not_found`,
      // `not_in_channel`, `is_archived`) that the caller surfaces.
      // Logging at info-level rather than warn so a routine
      // already-member miss-detection doesn't spam the operator's
      // logs.
      console.info(
        `[slack] proactive join for ${input.channelId} did not succeed`,
        joinErr instanceof Error ? joinErr.message : joinErr,
      )
    }
  }

  // 2) Post.
  try {
    return await postChatMessage(botToken, input)
  } catch (postErr) {
    // 3) Reactive retry on not_in_channel (public channels only).
    //    Slack sometimes returns ok=true on conversations.join even
    //    when the bot ended up not-actually-in; one more join +
    //    retry catches that case.
    const slackError =
      (postErr as { data?: { error?: string } } | undefined)?.data?.error
    if (slackError === 'not_in_channel' && !opts.channelIsPrivate) {
      try {
        await joinChannel(botToken, input.channelId)
      } catch (joinErr) {
        // Second join failed — re-throw the ORIGINAL post error so
        // the caller's outcome mapping sees `not_in_channel` (the
        // user-actionable signal), not the join error.
        console.info(
          `[slack] retry join for ${input.channelId} failed`,
          joinErr instanceof Error ? joinErr.message : joinErr,
        )
        throw postErr
      }
      // 4) Retry the post.
      return await postChatMessage(botToken, input)
    }
    throw postErr
  }
}
