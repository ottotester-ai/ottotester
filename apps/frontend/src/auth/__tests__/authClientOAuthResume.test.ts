/**
 * The auth client carries a pending authorization on sign-in.
 *
 * The Login screen tests mock the auth client, so they cannot catch the
 * oauth-provider client plugin being dropped from `authClient` — a silent way
 * to break the cold handoff resume. This exercises the REAL `authClient` (its
 * plugins run) with a per-call transport stub: a sign-in made from a page that
 * carries a signed authorization query attaches `oauth_query`; one from an
 * ordinary page (no query, or an unsigned one) does not. A missing or broken
 * plugin fails this.
 */
import { afterEach, describe, expect, it } from 'vitest'

import { authClient } from '../authClient'

// A search string shaped like the one the provider puts on the login page: a
// signature plus the `ba_param` names that say which params it covers. The
// client plugin forwards exactly these as `oauth_query`.
const SIGNED_SEARCH =
  '?client_id=ottotester-hosted&sig=deadbeef&ba_param=client_id&ba_param=sig&ba_param=ba_param'

const originalLocation = window.location

afterEach(() => {
  Object.defineProperty(window, 'location', { configurable: true, value: originalLocation })
})

/** Sign in from a page with `search` and return the request body the client
 * actually sent, captured through a per-call transport so the production
 * `authClient` (and its plugins) is the thing under test. */
async function bodySentFrom(search: string): Promise<Record<string, unknown> | null> {
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...originalLocation, search },
  })
  let body: Record<string, unknown> | null = null
  await authClient.signIn.email(
    { email: 'dana@example.com', password: 'p@ssw0rd123' },
    {
      customFetchImpl: async (_url, init) => {
        body = typeof init?.body === 'string' ? JSON.parse(init.body) : null
        return new Response(JSON.stringify({ user: { id: 'u1' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      },
    },
  )
  return body
}

describe('authClient — pending authorization on sign-in', () => {
  it('attaches oauth_query when the page carries a signed authorization', async () => {
    const body = await bodySentFrom(SIGNED_SEARCH)
    expect(body).toBeTruthy()
    expect(body).toHaveProperty('oauth_query')
    expect(typeof body!.oauth_query).toBe('string')
  })

  it('does not attach oauth_query on an ordinary sign-in with no page query', async () => {
    const body = await bodySentFrom('')
    expect(body).toBeTruthy()
    expect(body).not.toHaveProperty('oauth_query')
  })

  it('does not attach oauth_query for a page query that is not a signed authorization', async () => {
    const body = await bodySentFrom('?foo=bar')
    expect(body).toBeTruthy()
    expect(body).not.toHaveProperty('oauth_query')
  })
})
