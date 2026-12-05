/**
 * GitHub's sign-in step: swap the code for a user token, look for the
 * install in the person's list, revoke the token. `fetch` is replaced, so
 * each test states GitHub's answer and checks what was asked and what is
 * concluded. The token must never appear in an error.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  exchangeCodeForUserToken,
  GitHubUserCheckError,
  revokeUserToken,
  userCanReachInstallation,
} from '../userAuthorization.js'

const CLIENT = { clientId: 'Iv1.abc', clientSecret: 'client-secret' }
const TOKEN = 'ghu_secret_user_token'
const REDIRECT = 'https://app.example.test/api/integrations/github/authorized'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function stubFetch(...answers: Array<Response | Error>) {
  const fetchMock = vi.fn(async () => {
    const next = answers.shift()
    if (!next) throw new Error('unexpected fetch')
    if (next instanceof Error) throw next
    return next
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('exchangeCodeForUserToken', () => {
  it('posts the code with the client settings and the return address, and returns the token', async () => {
    const fetchMock = stubFetch(json({ access_token: TOKEN, token_type: 'bearer' }))
    expect(await exchangeCodeForUserToken(CLIENT, 'the-code', REDIRECT)).toBe(TOKEN)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://github.com/login/oauth/access_token')
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({
      client_id: 'Iv1.abc', client_secret: 'client-secret', code: 'the-code', redirect_uri: REDIRECT,
    })
  })

  // GitHub answers a bad or used code with 200 and an error field.
  it('refuses a code GitHub answers with an error, saying nothing of what GitHub sent', async () => {
    stubFetch(json({ error: 'bad_verification_code', error_description: 'The code passed is incorrect or expired.' }))
    const err = await exchangeCodeForUserToken(CLIENT, 'used', REDIRECT).catch((e) => e)
    expect(err).toBeInstanceOf(GitHubUserCheckError)
    expect(err.reason).toBe('code-refused')
    expect(err.message).not.toContain('incorrect')
  })

  it('reports GitHub as unreachable when the request fails', async () => {
    stubFetch(new Error('ECONNRESET'))
    await expect(exchangeCodeForUserToken(CLIENT, 'c', REDIRECT)).rejects.toMatchObject({ reason: 'github-unavailable' })
  })
})

describe('userCanReachInstallation', () => {
  it('finds the install in the person\'s list, sending the token as a bearer', async () => {
    const fetchMock = stubFetch(json({ total_count: 2, installations: [{ id: 1 }, { id: 4242 }] }))
    expect(await userCanReachInstallation(TOKEN, 4242)).toBe(true)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.github.com/user/installations?per_page=100&page=1')
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`)
    // GitHub refuses REST requests without one.
    expect((init.headers as Record<string, string>)['User-Agent']).toBe('OttoTester')
  })

  it('answers false when the install is not in the list', async () => {
    stubFetch(json({ total_count: 1, installations: [{ id: 1 }] }))
    expect(await userCanReachInstallation(TOKEN, 4242)).toBe(false)
  })

  it('reads the next page when a page is full', async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ id: i + 1 }))
    const fetchMock = stubFetch(json({ installations: full }), json({ installations: [{ id: 4242 }] }))
    expect(await userCanReachInstallation(TOKEN, 4242)).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('does not take a string id as the install', async () => {
    stubFetch(json({ installations: [{ id: '4242' }] }))
    expect(await userCanReachInstallation(TOKEN, 4242)).toBe(false)
  })

  it('refuses a token GitHub rejects, without the token in the error', async () => {
    stubFetch(json({ message: 'Bad credentials' }, 401))
    const err = await userCanReachInstallation(TOKEN, 4242).catch((e) => e)
    expect(err).toMatchObject({ reason: 'code-refused' })
    expect(String(err.message)).not.toContain(TOKEN)
  })
})

describe('revokeUserToken', () => {
  it('deletes the token with the client settings as basic auth, and says it was revoked', async () => {
    const fetchMock = stubFetch(new Response(null, { status: 204 }))
    expect(await revokeUserToken(CLIENT, TOKEN)).toEqual({ revoked: true, status: 204 })
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.github.com/applications/Iv1.abc/token')
    expect(init.method).toBe('DELETE')
    expect((init.headers as Record<string, string>).Authorization).toBe(
      `Basic ${Buffer.from('Iv1.abc:client-secret').toString('base64')}`,
    )
    expect((init.headers as Record<string, string>)['User-Agent']).toBe('OttoTester')
    expect(JSON.parse(String(init.body))).toEqual({ access_token: TOKEN })
  })

  it('says it was not revoked when GitHub refuses, with the status', async () => {
    stubFetch(json({ message: 'Bad credentials' }, 401))
    expect(await revokeUserToken(CLIENT, TOKEN)).toEqual({ revoked: false, status: 401 })
  })

  it('says it was not revoked, without throwing, when GitHub is unreachable', async () => {
    stubFetch(new Error('ECONNRESET'))
    expect(await revokeUserToken(CLIENT, TOKEN)).toEqual({ revoked: false })
  })
})
