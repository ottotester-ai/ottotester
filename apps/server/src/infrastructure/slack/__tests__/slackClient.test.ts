/**
 * Tests for `joinChannel` (normalization of the `already_in_channel`
 * top-level boolean) and `postChatMessageWithJoinRetry` (the
 * join + post + retry-on-not_in_channel choreography). Mocking
 * `@slack/web-api` `WebClient` at the module boundary lets us drive
 * every branch without hitting real Slack.
 *
 * Coverage:
 *   - `joinChannel` maps `already_in_channel: true` → `alreadyMember: true`
 *   - `joinChannel` maps a successful join (no flag) → `joined: true`
 *   - Public channel + proactive join succeeds → post proceeds → ok
 *   - Public channel + proactive join returns `already_in_channel` → ok
 *   - Public channel + post errors `not_in_channel` first time →
 *     second join attempt → post retries → ok
 *   - Public channel + all join attempts fail → first post is still
 *     attempted; if post errors, the post error surfaces
 *   - Private channel → no proactive join, no retry → first
 *     `not_in_channel` from the post surfaces verbatim
 *   - Public channel + post errors with non-`not_in_channel` Slack
 *     code → no retry, error propagates
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Mock @slack/web-api's WebClient before importing the module under
// test. The constructor is called per-method in the wrapper, so the
// mock returns a fresh object exposing the methods the wrapper uses.
// Declared via vi.hoisted so the mock factory below can close over the
// same fn instances at module-eval time (vi.mock is hoisted to top).
const { postChatMessageMock, joinMock } = vi.hoisted(() => ({
  postChatMessageMock: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  joinMock: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
}))

vi.mock('@slack/web-api', () => {
  // Use a class so `new WebClient(...)` works. Methods come off
  // `this` per a normal instance shape.
  class WebClientMock {
    chat = { postMessage: postChatMessageMock }
    conversations = { join: joinMock }
  }
  return { WebClient: WebClientMock }
})

const { postChatMessageWithJoinRetry, joinChannel } = await import('../slackClient.js')

beforeEach(() => {
  postChatMessageMock.mockReset()
  joinMock.mockReset()
})

describe('joinChannel', () => {
  it('reports alreadyMember when Slack returns already_in_channel: true', async () => {
    joinMock.mockResolvedValueOnce({
      ok: true,
      already_in_channel: true,
      channel: { id: 'C1', is_member: true },
    })

    const result = await joinChannel('xoxb-x', 'C1')

    expect(result).toEqual({ joined: false, alreadyMember: true })
  })

  it('reports joined when Slack adds the bot fresh', async () => {
    joinMock.mockResolvedValueOnce({
      ok: true,
      channel: { id: 'C1', is_member: true },
    })

    const result = await joinChannel('xoxb-x', 'C1')

    expect(result).toEqual({ joined: true, alreadyMember: false })
  })
})

describe('postChatMessageWithJoinRetry — public channel', () => {
  const input = {
    channelId: 'C1',
    text: 'hi',
    blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'hi' } }],
  }

  it('proactively joins, then posts, on the happy path', async () => {
    joinMock.mockResolvedValueOnce({
      ok: true,
      channel: { id: 'C1', is_member: true },
    })
    postChatMessageMock.mockResolvedValueOnce({ ok: true, ts: '111.222' })

    const result = await postChatMessageWithJoinRetry(
      'xoxb-x',
      input,
      { channelIsPrivate: false },
    )

    expect(joinMock).toHaveBeenCalledTimes(1)
    expect(postChatMessageMock).toHaveBeenCalledTimes(1)
    expect(result).toEqual({ ts: '111.222' })
  })

  it('proceeds to post when proactive join returns already_in_channel', async () => {
    joinMock.mockResolvedValueOnce({
      ok: true,
      already_in_channel: true,
      channel: { id: 'C1', is_member: true },
    })
    postChatMessageMock.mockResolvedValueOnce({ ok: true, ts: '111.333' })

    const result = await postChatMessageWithJoinRetry(
      'xoxb-x',
      input,
      { channelIsPrivate: false },
    )

    expect(joinMock).toHaveBeenCalledTimes(1)
    expect(postChatMessageMock).toHaveBeenCalledTimes(1)
    expect(result).toEqual({ ts: '111.333' })
  })

  it('retries the post once after a not_in_channel error (second join + retried post)', async () => {
    // First join: succeeds (but apparently didn't grant membership;
    // Slack's response was misleading or the membership was lost
    // between calls). Then post fails with not_in_channel. Second
    // join attempt succeeds. Retried post succeeds.
    joinMock
      .mockResolvedValueOnce({ ok: true, channel: { id: 'C1', is_member: true } })
      .mockResolvedValueOnce({ ok: true, channel: { id: 'C1', is_member: true } })
    postChatMessageMock
      .mockRejectedValueOnce(
        Object.assign(new Error('not_in_channel'), { data: { error: 'not_in_channel' } }),
      )
      .mockResolvedValueOnce({ ok: true, ts: '111.444' })

    const result = await postChatMessageWithJoinRetry(
      'xoxb-x',
      input,
      { channelIsPrivate: false },
    )

    expect(joinMock).toHaveBeenCalledTimes(2)
    expect(postChatMessageMock).toHaveBeenCalledTimes(2)
    expect(result).toEqual({ ts: '111.444' })
  })

  it('surfaces the original post error when the retry join fails', async () => {
    joinMock
      .mockResolvedValueOnce({ ok: true, channel: { id: 'C1', is_member: true } })
      .mockRejectedValueOnce(
        Object.assign(new Error('channel_not_found'), { data: { error: 'channel_not_found' } }),
      )
    postChatMessageMock.mockRejectedValueOnce(
      Object.assign(new Error('not_in_channel'), { data: { error: 'not_in_channel' } }),
    )

    await expect(
      postChatMessageWithJoinRetry('xoxb-x', input, { channelIsPrivate: false }),
    ).rejects.toMatchObject({ data: { error: 'not_in_channel' } })

    // No second post attempt — the retry join failed.
    expect(postChatMessageMock).toHaveBeenCalledTimes(1)
  })

  it('does NOT retry on non-not_in_channel errors', async () => {
    joinMock.mockResolvedValueOnce({ ok: true, channel: { id: 'C1', is_member: true } })
    postChatMessageMock.mockRejectedValueOnce(
      Object.assign(new Error('channel_not_found'), { data: { error: 'channel_not_found' } }),
    )

    await expect(
      postChatMessageWithJoinRetry('xoxb-x', input, { channelIsPrivate: false }),
    ).rejects.toMatchObject({ data: { error: 'channel_not_found' } })

    expect(joinMock).toHaveBeenCalledTimes(1) // only the proactive join
    expect(postChatMessageMock).toHaveBeenCalledTimes(1)
  })

  it('swallows a proactive-join failure and still attempts the post', async () => {
    joinMock.mockRejectedValueOnce(
      Object.assign(new Error('missing_scope'), { data: { error: 'missing_scope' } }),
    )
    postChatMessageMock.mockResolvedValueOnce({ ok: true, ts: '111.555' })

    const result = await postChatMessageWithJoinRetry(
      'xoxb-x',
      input,
      { channelIsPrivate: false },
    )

    expect(result).toEqual({ ts: '111.555' })
    expect(postChatMessageMock).toHaveBeenCalledTimes(1)
  })
})

describe('postChatMessageWithJoinRetry — private channel', () => {
  const input = {
    channelId: 'CPRIV',
    text: 'hi',
    blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'hi' } }],
  }

  it('does NOT attempt proactive join for private channels', async () => {
    postChatMessageMock.mockResolvedValueOnce({ ok: true, ts: '222.111' })

    const result = await postChatMessageWithJoinRetry(
      'xoxb-x',
      input,
      { channelIsPrivate: true },
    )

    expect(joinMock).not.toHaveBeenCalled()
    expect(postChatMessageMock).toHaveBeenCalledTimes(1)
    expect(result).toEqual({ ts: '222.111' })
  })

  it('does NOT retry post on not_in_channel for private channels', async () => {
    postChatMessageMock.mockRejectedValueOnce(
      Object.assign(new Error('not_in_channel'), { data: { error: 'not_in_channel' } }),
    )

    await expect(
      postChatMessageWithJoinRetry('xoxb-x', input, { channelIsPrivate: true }),
    ).rejects.toMatchObject({ data: { error: 'not_in_channel' } })

    // No join call (private), no retry post call.
    expect(joinMock).not.toHaveBeenCalled()
    expect(postChatMessageMock).toHaveBeenCalledTimes(1)
  })
})
