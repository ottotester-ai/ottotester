/**
 * The CI/CD tools: what a connection's reply leaves out, and how a trigger
 * rule picks its connection.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { fakeApi, WORKSPACE } from './fakeApi.js'

const { routes, sent, call, reset } = fakeApi({ appUrl: 'https://app.example.com' })
const base = `/api/workspaces/${WORKSPACE}`
const writes = () => sent.filter(s => s.method !== 'GET')

/** A GitHub connection as the API lists it, with the fields no reply may
 * carry: a callback address with a token in its path and query, and
 * provider settings beyond the account name. */
const githubConnection = {
  id: 'ci-1',
  provider: 'github',
  callbackUrl: 'https://hooks.example.com/T0/B0/hookSecretInPath?token=queryValueSecret',
  secretSet: true,
  providerConfig: { installationId: 4242, accountLogin: 'acme', accessToken: 'ghs_providerTokenValue' },
  lastUsedAt: '2026-11-14T10:00:00.000Z',
  createdAt: '2026-10-01T10:00:00.000Z',
}

function seedGitHub(connectionsList: unknown[] = [githubConnection]) {
  routes[`GET ${base}/ci-integrations`] = () => ({ body: connectionsList })
  routes[`GET ${base}/github/installations/4242/details`] = () => ({
    body: { account: { login: 'acme' }, repos: [{ owner: 'acme', name: 'shop' }, { owner: 'acme', name: 'api' }] },
  })
}

beforeEach(reset)

describe('list_ci_connections', () => {
  it('names the account and its repositories, and nothing secret', async () => {
    seedGitHub()
    const { data, text } = await call('list_ci_connections', { workspaceId: WORKSPACE })
    expect(data).toEqual({
      connections: [
        {
          id: 'ci-1',
          provider: 'github',
          account: 'acme',
          repositories: ['acme/shop', 'acme/api'],
          lastUsedAt: '2026-11-14T10:00:00.000Z',
          connectedAt: '2026-10-01T10:00:00.000Z',
        },
      ],
    })
    for (const leak of ['hookSecretInPath', 'queryValueSecret', 'ghs_providerTokenValue', 'callback', 'secretSet', 'installationId']) {
      expect(text).not.toContain(leak)
    }
  })

  it('says where a person connects GitHub when nothing is connected', async () => {
    seedGitHub([])
    const { data } = await call('list_ci_connections', { workspaceId: WORKSPACE })
    expect(data.connections).toEqual([])
    expect(data.page).toBe(`https://app.example.com/workspaces/${WORKSPACE}/settings/workspace/integrations`)
  })

  it("passes on a non-admin's refusal", async () => {
    routes[`GET ${base}/ci-integrations`] = () => ({
      status: 403,
      body: { error: "Workspace role 'tester' cannot perform 'ciIntegrations.read'" },
    })
    const { isError, text } = await call('list_ci_connections', { workspaceId: WORKSPACE })
    expect(isError).toBe(true)
    expect(text).toBe("Workspace role 'tester' cannot perform 'ciIntegrations.read'")
  })
})

describe('create_trigger_rule', () => {
  const rule = { workspaceId: WORKSPACE, repository: 'acme/shop', environment: 'Preview', runSetupId: 'rs-ci' }

  it("saves one rule on the workspace's own GitHub connection", async () => {
    seedGitHub()
    routes[`POST ${base}/trigger-rules`] = s => ({ status: 201, body: { _id: 'rule-1', ...(s.body as object) } })
    const { isError, data } = await call('create_trigger_rule', rule)
    expect(isError).toBe(false)
    expect(writes()).toHaveLength(1)
    expect(writes()[0].body).toEqual({
      provider: 'github',
      integrationId: 'ci-1',
      repoIdentifier: 'acme/shop',
      environment: 'Preview',
      templateId: 'rs-ci',
      eventType: 'deployment_status',
    })
    expect(data).toMatchObject({ id: 'rule-1', repository: 'acme/shop', environment: 'Preview', runSetupId: 'rs-ci' })
  })

  it('refuses, naming the Integrations screen, when there is no GitHub connection', async () => {
    seedGitHub([{ id: 'ci-2', provider: 'webhook' }])
    const { isError, text } = await call('create_trigger_rule', rule)
    expect(isError).toBe(true)
    expect(text).toContain('Settings, Workspace, Integrations')
    expect(text).toContain(`https://app.example.com/workspaces/${WORKSPACE}/settings/workspace/integrations`)
    expect(writes()).toHaveLength(0)
  })

  it('refuses a connection id from somewhere else', async () => {
    seedGitHub()
    const { isError } = await call('create_trigger_rule', { ...rule, connectionId: 'ci-other' })
    expect(isError).toBe(true)
    expect(writes()).toHaveLength(0)
  })

  it("refuses a repository the GitHub app can't see", async () => {
    seedGitHub()
    const { isError, text } = await call('create_trigger_rule', { ...rule, repository: 'acme/secret-project' })
    expect(isError).toBe(true)
    expect(text).toMatch(/can't see acme\/secret-project/)
    expect(writes()).toHaveLength(0)
  })

  it("saves the repository as GitHub spells it, so deployment events match it", async () => {
    seedGitHub()
    routes[`GET ${base}/github/installations/4242/details`] = () => ({ body: { repos: [{ owner: 'Acme', name: 'Shop' }] } })
    routes[`POST ${base}/trigger-rules`] = s => ({ status: 201, body: { _id: 'rule-2', ...(s.body as object) } })
    const { data } = await call('create_trigger_rule', { ...rule, repository: 'acme/shop' })
    expect((writes()[0].body as { repoIdentifier: string }).repoIdentifier).toBe('Acme/Shop')
    expect(data.repository).toBe('Acme/Shop')
  })

  it("saves nothing when the repositories the app can see can't be read", async () => {
    seedGitHub()
    routes[`GET ${base}/github/installations/4242/details`] = () => ({ status: 502, body: { error: 'GitHub did not answer.' } })
    const { isError, text } = await call('create_trigger_rule', rule)
    expect(isError).toBe(true)
    expect(text).toBe(
      "OttoTester couldn't read which repositories the GitHub app can see (GitHub did not answer), so nothing was saved. Try again.",
    )
    expect(writes()).toHaveLength(0)
  })

  it("passes on the API's refusal of a setup from another list", async () => {
    seedGitHub()
    const why = "Pick a run setting from this connection's list. This one belongs somewhere else."
    routes[`POST ${base}/trigger-rules`] = () => ({ status: 400, body: { error: why } })
    const { isError, text } = await call('create_trigger_rule', { ...rule, runSetupId: 'rs-manual' })
    expect(isError).toBe(true)
    expect(text).toBe(why)
  })
})

describe('update_trigger_rule and delete_trigger_rule', () => {
  it('sends only what changes, and an empty environment clears the filter', async () => {
    routes[`PUT ${base}/trigger-rules/rule-1`] = s => ({ body: { _id: 'rule-1', repoIdentifier: 'acme/shop', ...(s.body as object) } })
    const { data } = await call('update_trigger_rule', { workspaceId: WORKSPACE, ruleId: 'rule-1', environment: '' })
    expect(writes()[0].body).toEqual({ environment: '' })
    expect(data.environment).toBe('any')
  })

  it("saves a changed repository as GitHub spells it, and refuses one the app can't see", async () => {
    seedGitHub()
    routes[`GET ${base}/github/installations/4242/details`] = () => ({ body: { repos: [{ owner: 'Acme', name: 'Shop' }] } })
    routes[`GET ${base}/trigger-rules/rule-1`] = () => ({ body: { _id: 'rule-1', integrationId: 'ci-1' } })
    routes[`PUT ${base}/trigger-rules/rule-1`] = s => ({ body: { _id: 'rule-1', ...(s.body as object) } })

    await call('update_trigger_rule', { workspaceId: WORKSPACE, ruleId: 'rule-1', repository: 'ACME/SHOP' })
    expect(writes()[0].body).toEqual({ repoIdentifier: 'Acme/Shop' })

    const { isError } = await call('update_trigger_rule', { workspaceId: WORKSPACE, ruleId: 'rule-1', repository: 'acme/other' })
    expect(isError).toBe(true)
    expect(writes()).toHaveLength(1)
  })

  it('tells the agent to confirm before deleting', async () => {
    const { tools } = await (await fakeApi().connect()).listTools()
    expect(tools.find(t => t.name === 'delete_trigger_rule')?.description).toMatch(/confirm with the person first/)
  })
})
