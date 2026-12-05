/**
 * The token step for a coding agent (ADR 0042): the provider's own token
 * is swapped for a personal access token, and on every path, failures
 * included, the provider's stored token and its record of the Allow are
 * deleted, so no working token and no reusable approval is left behind.
 * The stores are stand-ins; `finishAgentTokenStep` is the real logic the
 * hook runs.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { AGENT_TOKEN_SECONDS, finishAgentTokenStep, type AgentTokenStepDeps, type ProviderTokenFacts } from '../agentConnections.js'

const NOW = new Date('2026-11-15T12:00:00Z')

const picks = {
  userId: 'user-1',
  clientId: 'agent-client',
  agentName: 'Claude Code',
  returnAddress: 'http://127.0.0.1:53682/callback',
  workspaceIds: ['ws-payments'],
}

let deleted: string[]
let consentCleared: string[]
let created: Array<{ userId: string; name: string; metadata: unknown }>
let facts: ProviderTokenFacts
let saved: { value: string; expiresAt: Date } | null
let createFails: boolean

function deps(): AgentTokenStepDeps {
  return {
    trustedClientIds: new Set(['ottocloud-handoff']),
    readProviderToken: async () => facts,
    deleteProviderToken: async (token) => {
      deleted.push(token)
    },
    deleteProviderConsent: async (clientId) => {
      consentCleared.push(clientId)
    },
    consumePicks: async () => {
      const value = saved
      saved = null
      return value
    },
    createToken: async (input) => {
      if (createFails) throw new Error('database down')
      created.push(input)
      return { key: 'otto_pat_new', expiresAt: new Date(NOW.getTime() + AGENT_TOKEN_SECONDS * 1000) }
    },
    now: () => NOW,
  }
}

beforeEach(() => {
  deleted = []
  consentCleared = []
  created = []
  createFails = false
  facts = { userId: 'user-1', clientId: 'agent-client' }
  saved = { value: JSON.stringify(picks), expiresAt: new Date(NOW.getTime() + 60_000) }
})

describe('finishAgentTokenStep', () => {
  it('hands out a personal access token for the person in the provider row, and deletes the provider token', async () => {
    const reply = await finishAgentTokenStep('code', 'provider-token', deps())
    expect(reply).toEqual({ access_token: 'otto_pat_new', token_type: 'Bearer', expires_in: AGENT_TOKEN_SECONDS })
    expect(created).toEqual([
      {
        userId: 'user-1',
        name: 'Claude Code',
        metadata: {
          source: 'coding-agent',
          agentName: 'Claude Code',
          returnAddress: 'http://127.0.0.1:53682/callback',
          clientId: 'agent-client',
          workspaceIds: ['ws-payments'],
        },
      },
    ])
    expect(deleted).toEqual(['provider-token'])
    expect(consentCleared).toEqual(['agent-client'])
  })

  it('says how long the token really lasts', async () => {
    const reply = await finishAgentTokenStep('code', 'provider-token', {
      ...deps(),
      createToken: async () => ({ key: 'otto_pat_new', expiresAt: new Date(NOW.getTime() + 1_000_000) }),
    })
    expect(reply).toMatchObject({ expires_in: 1000 })
  })

  it('leaves the handoff and other trusted clients alone', async () => {
    facts = { userId: 'user-1', clientId: 'ottocloud-handoff' }
    expect(await finishAgentTokenStep('code', 'provider-token', deps())).toBe('pass')
    expect(deleted).toEqual([])
    expect(consentCleared).toEqual([])
    expect(created).toEqual([])
  })

  it('still knows a trusted client by the request when the provider record cannot be read', async () => {
    facts = { userId: null, clientId: null }
    const reply = await finishAgentTokenStep('code', 'provider-token', { ...deps(), requestClientId: 'ottocloud-handoff' })
    expect(reply).toBe('pass')
    expect(created).toEqual([])
  })

  it.each([
    ['no approval was saved', () => { saved = null }],
    ['the approval expired', () => { saved = { value: JSON.stringify(picks), expiresAt: new Date(NOW.getTime() - 1) } }],
    ['the provider row names another person', () => { facts = { ...facts, userId: 'someone-else' } }],
    ['the provider row names another agent', () => { facts = { ...facts, clientId: 'other-client' } }],
    ['the provider row has no person', () => { facts = { ...facts, userId: null } }],
  ])('refuses when %s, makes no token, and deletes the provider token and its Allow', async (_label, arrange) => {
    arrange()
    await expect(finishAgentTokenStep('code', 'provider-token', deps())).rejects.toMatchObject({
      body: { error: 'invalid_grant' },
    })
    expect(created).toEqual([])
    expect(deleted).toEqual(['provider-token'])
    expect(consentCleared).toEqual([facts.clientId])
  })

  it('deletes the provider token and the Allow even when reading its record fails', async () => {
    await expect(
      finishAgentTokenStep('code', 'provider-token', {
        ...deps(),
        requestClientId: 'agent-client',
        readProviderToken: async () => {
          throw new Error('adapter down')
        },
      }),
    ).rejects.toThrow('adapter down')
    expect(deleted).toEqual(['provider-token'])
    expect(consentCleared).toEqual(['agent-client'])
    expect(created).toEqual([])
  })

  it('never clears the approvals of a trusted client, even when its record cannot be read', async () => {
    await expect(
      finishAgentTokenStep('code', 'provider-token', {
        ...deps(),
        requestClientId: 'ottocloud-handoff',
        readProviderToken: async () => {
          throw new Error('adapter down')
        },
      }),
    ).rejects.toThrow('adapter down')
    expect(consentCleared).toEqual([])
  })

  it('deletes the provider token and the Allow even when making ours fails', async () => {
    createFails = true
    await expect(finishAgentTokenStep('code', 'provider-token', deps())).rejects.toThrow('database down')
    expect(deleted).toEqual(['provider-token'])
    expect(consentCleared).toEqual(['agent-client'])
  })

  it('still clears the Allow when deleting the provider token fails', async () => {
    await expect(
      finishAgentTokenStep('code', 'provider-token', {
        ...deps(),
        deleteProviderToken: async () => {
          throw new Error('adapter down')
        },
      }),
    ).rejects.toThrow('adapter down')
    expect(consentCleared).toEqual(['agent-client'])
  })

  it('uses the approval once', async () => {
    await finishAgentTokenStep('code', 'provider-token', deps())
    await expect(finishAgentTokenStep('code', 'provider-token', deps())).rejects.toMatchObject({ body: { error: 'invalid_grant' } })
    expect(created).toHaveLength(1)
  })
})
