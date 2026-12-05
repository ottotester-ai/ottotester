import { describe, it, expect } from 'vitest'
import {
  AGENT_IDLE_DAYS,
  agentGrantTypesProblem,
  agentReturnAddressProblem,
  codeFromRedirect,
  isAgentTokenMetadata,
  picksIdentifier,
  renewedAgentExpiry,
  shownReturnAddress,
  withApproveScreen,
} from '../agentConnections.js'

const DAY = 24 * 60 * 60 * 1000

describe('agentGrantTypesProblem', () => {
  it.each([
    // What Claude Code 2.1.317 sends when it registers.
    [['authorization_code', 'refresh_token']],
    [['authorization_code']],
    [undefined],
  ])('allows %j', grants => {
    expect(agentGrantTypesProblem(grants)).toBeNull()
  })

  it.each([
    [['client_credentials']],
    [['authorization_code', 'client_credentials']],
    [['refresh_token']],
    [['authorization_code', 'urn:ietf:params:oauth:grant-type:device_code']],
    [[]],
    ['authorization_code'],
  ])('refuses %j', grants => {
    expect(agentGrantTypesProblem(grants)).toBe('A coding agent can only connect by signing in.')
  })
})

describe('withApproveScreen', () => {
  const trusted = new Set(['ottocloud-handoff'])
  const request = { response_type: 'code', client_id: 'agent-client', state: 's' }

  it('asks for the approve screen on an agent sign-in', () => {
    expect(withApproveScreen(request, trusted)).toEqual({ ...request, prompt: 'consent' })
  })

  it('keeps a prompt the agent sent', () => {
    expect(withApproveScreen({ ...request, prompt: 'login' }, trusted)).toMatchObject({ prompt: 'login consent' })
  })

  it.each([
    ['a trusted client', { ...request, client_id: 'ottocloud-handoff' }],
    ['a request that already asks for it', { ...request, prompt: 'consent' }],
    ['prompt=none, which the provider refuses alongside anything else', { ...request, prompt: 'none' }],
    ['a request with no client', { response_type: 'code' }],
    ['a prompt that is not text', { ...request, prompt: ['login'] }],
  ])('leaves %s alone', (_label, params) => {
    expect(withApproveScreen(params, trusted)).toBeNull()
  })
})

describe('agentReturnAddressProblem', () => {
  it.each([
    'http://127.0.0.1:53682/callback',
    'http://localhost:33418/oauth/callback',
    'http://[::1]:9000/cb',
    'https://agent.example.com/oauth/callback',
  ])('allows %s', uri => {
    expect(agentReturnAddressProblem(uri)).toBeNull()
  })

  it.each([
    'http://agent.example.com/callback',
    'http://192.168.1.20:8080/cb',
    'http://host.docker.internal:8090/cb',
    'cursor://anysphere.cursor/callback',
    'javascript:alert(1)',
    'not a url',
    '',
  ])('refuses %s', uri => {
    expect(agentReturnAddressProblem(uri)).not.toBeNull()
  })
})

describe('shownReturnAddress', () => {
  it('drops query values and the fragment', () => {
    expect(shownReturnAddress('http://127.0.0.1:53682/callback?state=abc&code=secret#x')).toBe('http://127.0.0.1:53682/callback')
  })

  it('shows a bare address without a trailing slash', () => {
    expect(shownReturnAddress('http://127.0.0.1:53682/')).toBe('http://127.0.0.1:53682')
  })

  it('cuts a long address to 80 characters', () => {
    const shown = shownReturnAddress(`https://agent.example.com/${'a'.repeat(200)}`)
    expect(shown.length).toBe(80)
    expect(shown.endsWith('…')).toBe(true)
  })
})

describe('renewedAgentExpiry', () => {
  const now = new Date('2026-11-15T12:00:00Z')

  it('moves an expiry more than a day short of 90 days out to 90 days from now', () => {
    const lastMoved = new Date(now.getTime() + (AGENT_IDLE_DAYS - 2) * DAY)
    expect(renewedAgentExpiry(lastMoved, now)?.getTime()).toBe(now.getTime() + AGENT_IDLE_DAYS * DAY)
  })

  it('leaves an expiry moved within the last day alone', () => {
    const justMoved = new Date(now.getTime() + AGENT_IDLE_DAYS * DAY - 60_000)
    expect(renewedAgentExpiry(justMoved, now)).toBeNull()
  })

  it('gives a token with no expiry one', () => {
    expect(renewedAgentExpiry(null, now)?.getTime()).toBe(now.getTime() + AGENT_IDLE_DAYS * DAY)
  })
})

describe('the marker and the picks', () => {
  it('knows an agent token by its marker only', () => {
    expect(isAgentTokenMetadata({ source: 'coding-agent' })).toBe(true)
    expect(isAgentTokenMetadata({ workspaceIds: [] })).toBe(false)
    expect(isAgentTokenMetadata(null)).toBe(false)
  })

  it('keys the picks on a fingerprint of the code, never the code', () => {
    const id = picksIdentifier('the-code')
    expect(id).not.toContain('the-code')
    expect(id).toBe(picksIdentifier('the-code'))
    expect(id).not.toBe(picksIdentifier('another-code'))
  })

  it('reads the code from the agent return address', () => {
    expect(codeFromRedirect('http://127.0.0.1:5/cb?code=abc&state=x')).toBe('abc')
    expect(codeFromRedirect('http://127.0.0.1:5/cb?error=access_denied')).toBeNull()
  })
})
