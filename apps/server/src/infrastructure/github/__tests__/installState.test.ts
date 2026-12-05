/**
 * signInstallState / verifyInstallState — the anti-CSRF token for the
 * GitHub App install flow. Failure modes pinned here since a forgeable
 * token would let an attacker bind their installation to someone
 * else's workspace.
 */
import { afterEach, describe, it, expect, vi } from 'vitest'

import {
  peekInstallStateWorkspaceId,
  signConfirmState,
  signInstallState,
  verifyConfirmState,
  verifyInstallState,
} from '../installState.js'

const SECRET = 'state-secret'

describe('signConfirmState / verifyConfirmState', () => {
  it('round-trips the workspace, person and install, with the nonce and expiry it was issued with', () => {
    const issued = signConfirmState('ws-1', 'u-1', 4242, SECRET)
    const confirm = verifyConfirmState(issued.token, SECRET)
    expect(confirm).toMatchObject({ workspaceId: 'ws-1', userId: 'u-1', installationId: 4242 })
    expect(issued.nonce).toMatch(/^[A-Za-z0-9_-]{16,}$/)
    expect(confirm?.nonce).toBe(issued.nonce)
    expect(confirm?.expiresAt).toEqual(issued.expiresAt)
    expect(issued.expiresAt.getTime()).toBeGreaterThan(Date.now())
  })

  it('gives each connect its own nonce', () => {
    const a = signConfirmState('ws-1', 'u-1', 4242, SECRET)
    const b = signConfirmState('ws-1', 'u-1', 4242, SECRET)
    expect(a.nonce).not.toBe(b.nonce)
  })

  // Each callback accepts only its own token, so neither can stand in for
  // the other: an install state carries no install id, and a confirm
  // state must not skip the sign-in step.
  it('never accepts an install state as a confirm state, or the reverse', () => {
    expect(verifyConfirmState(signInstallState('ws-1', 'u-1', SECRET), SECRET)).toBeNull()
    expect(verifyInstallState(signConfirmState('ws-1', 'u-1', 4242, SECRET).token, SECRET)).toBeNull()
  })

  it('refuses a different secret, an edited install id, and an expired token', () => {
    const { token } = signConfirmState('ws-1', 'u-1', 4242, SECRET)
    expect(verifyConfirmState(token, 'other-secret')).toBeNull()
    const [body, sig] = token.split('.')
    const edited = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
    edited.i = 9999
    expect(verifyConfirmState(`${Buffer.from(JSON.stringify(edited)).toString('base64url')}.${sig}`, SECRET)).toBeNull()
    vi.useFakeTimers()
    vi.setSystemTime(Date.now() + 11 * 60 * 1000)
    expect(verifyConfirmState(token, SECRET)).toBeNull()
  })

  it('still lets the error path find the workspace to land on', () => {
    expect(peekInstallStateWorkspaceId(signConfirmState('ws-1', 'u-1', 4242, SECRET).token)).toBe('ws-1')
  })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('signInstallState / verifyInstallState', () => {
  it('round-trips the workspace + user', () => {
    const token = signInstallState('ws-1', 'u-1', SECRET)
    expect(verifyInstallState(token, SECRET)).toEqual({ workspaceId: 'ws-1', userId: 'u-1' })
  })

  it('rejects a token signed with a different secret', () => {
    const token = signInstallState('ws-1', 'u-1', SECRET)
    expect(verifyInstallState(token, 'other-secret')).toBeNull()
  })

  it('rejects a tampered payload', () => {
    const token = signInstallState('ws-1', 'u-1', SECRET)
    // Swap the payload half for one encoding a different workspace —
    // the signature no longer matches.
    const forgedPayload = Buffer.from(
      JSON.stringify({ w: 'ws-victim', u: 'u-1', e: Date.now() + 60_000 }),
    ).toString('base64url')
    const tampered = `${forgedPayload}.${token.slice(token.indexOf('.') + 1)}`
    expect(verifyInstallState(tampered, SECRET)).toBeNull()
  })

  it('rejects a malformed / missing token', () => {
    expect(verifyInstallState(undefined, SECRET)).toBeNull()
    expect(verifyInstallState('', SECRET)).toBeNull()
    expect(verifyInstallState('no-dot', SECRET)).toBeNull()
    expect(verifyInstallState('ws-1', SECRET)).toBeNull()
  })

  it('rejects an expired token', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-05-20T00:00:00Z'))
    const token = signInstallState('ws-1', 'u-1', SECRET)
    // Advance past the 10-minute TTL.
    vi.setSystemTime(new Date('2026-05-20T00:11:00Z'))
    expect(verifyInstallState(token, SECRET)).toBeNull()
  })
})

describe('peekInstallStateWorkspaceId', () => {
  // The peek helper exists to route OAuth-callback failures back to
  // the workspace's integrations tab even when the state can't be
  // verified. It MUST never grant authorization — only routing.
  it('reads the workspaceId from a freshly minted token', () => {
    const token = signInstallState('ws-1', 'u-1', SECRET)
    expect(peekInstallStateWorkspaceId(token)).toBe('ws-1')
  })

  it('reads the workspaceId from an expired token', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-05-20T00:00:00Z'))
    const token = signInstallState('ws-1', 'u-1', SECRET)
    vi.setSystemTime(new Date('2026-05-20T00:11:00Z'))
    // Verify rejects (expired); peek still returns the workspaceId so
    // the redirect can land in the right workspace.
    expect(verifyInstallState(token, SECRET)).toBeNull()
    expect(peekInstallStateWorkspaceId(token)).toBe('ws-1')
  })

  it('reads the workspaceId from a token signed with a different secret', () => {
    const token = signInstallState('ws-1', 'u-1', 'some-other-secret')
    // Peek doesn't verify the signature — the body is parsed regardless.
    expect(peekInstallStateWorkspaceId(token)).toBe('ws-1')
  })

  it('returns null on missing / malformed tokens', () => {
    expect(peekInstallStateWorkspaceId(undefined)).toBeNull()
    expect(peekInstallStateWorkspaceId('')).toBeNull()
    expect(peekInstallStateWorkspaceId('no-dot')).toBeNull()
    expect(peekInstallStateWorkspaceId('ws-1')).toBeNull()
    expect(peekInstallStateWorkspaceId('not-base64.sig')).toBeNull()
  })

  it('rejects a workspaceId with unsafe characters (defense in depth)', () => {
    // Craft a token whose payload contains a malformed workspaceId —
    // path separators, whitespace, or characters that would break the
    // redirect URL. Peek must reject so the value can never flow into
    // a Location header.
    function craft(w: string): string {
      const body = Buffer.from(
        JSON.stringify({ w, u: 'u-1', e: Date.now() + 60_000 }),
      ).toString('base64url')
      // Signature doesn't matter — peek ignores it.
      return `${body}.anything`
    }
    expect(peekInstallStateWorkspaceId(craft('../etc/passwd'))).toBeNull()
    expect(peekInstallStateWorkspaceId(craft('ws-1 ws-2'))).toBeNull()
    expect(peekInstallStateWorkspaceId(craft('ws-1\r\nLocation: evil'))).toBeNull()
    expect(peekInstallStateWorkspaceId(craft('ws/1'))).toBeNull()
    expect(peekInstallStateWorkspaceId(craft('?foo=bar'))).toBeNull()
    // Plain safe ids still pass.
    expect(peekInstallStateWorkspaceId(craft('ws-1'))).toBe('ws-1')
    expect(peekInstallStateWorkspaceId(craft('507f1f77bcf86cd799439011'))).toBe(
      '507f1f77bcf86cd799439011',
    )
  })
})
