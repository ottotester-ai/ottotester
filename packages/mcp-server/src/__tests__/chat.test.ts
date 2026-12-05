/**
 * The chat routing tools: what goes out about a channel, how a rule is
 * sent, and what they say when Slack isn't set up.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { APP, fakeApi, seedVariant, VARIANT, WORKSPACE } from './fakeApi.js'

const { routes, sent, call, reset } = fakeApi()
const slack = `/api/workspaces/${WORKSPACE}/slack`
const writes = () => sent.filter(s => s.method !== 'GET')

beforeEach(() => {
  reset()
  seedVariant(routes)
})

describe('list_chat_channels', () => {
  it('names each channel and how its last post went, with nothing secret', async () => {
    routes[`GET ${slack}/integrations`] = () => ({
      body: [
        {
          _id: 'ch-1',
          channelName: 'qa-alerts',
          slackInstallId: 'install-1',
          botToken: 'xoxb-botTokenValue',
          lastDeliveryStatus: 'broken',
          lastError: 'post to https://hooks.slack.com/x?token=abc123 failed',
        },
      ],
    })
    const { data, text } = await call('list_chat_channels', { workspaceId: WORKSPACE })
    expect(data.channels[0]).toMatchObject({ id: 'ch-1', name: 'qa-alerts', lastPost: 'failed' })
    expect(text).not.toContain('xoxb-botTokenValue')
    expect(text).not.toContain('abc123')
    expect(text).not.toContain('install-1')
  })

  it('says Slack is not connected, and where to connect it', async () => {
    routes[`GET ${slack}/integrations`] = () => ({ body: [] })
    routes[`GET ${slack}/installs`] = () => ({ body: [] })
    const { data } = await call('list_chat_channels', { workspaceId: WORKSPACE })
    expect(data.howToConnect).toMatch(/Nobody has connected Slack/)
    expect(data.page).toBe(`/workspaces/${WORKSPACE}/settings/workspace/integrations`)
  })
})

describe('create_chat_routing_rule', () => {
  it("sends the variant's own app and the chosen runs and events", async () => {
    routes[`POST ${slack}/integrations/ch-1/routing-rules`] = s => ({ status: 201, body: { _id: 'rr-1', integrationId: 'ch-1', ...(s.body as object) } })
    const { isError, data } = await call('create_chat_routing_rule', {
      workspaceId: WORKSPACE,
      channelId: 'ch-1',
      variantId: VARIANT,
      runs: ['generation', 'replay'],
      events: ['run.failed', 'run.regressed'],
    })
    expect(isError).toBe(false)
    expect(writes()[0].body).toEqual({
      applicationId: APP,
      variantId: VARIANT,
      runTypes: ['discovery', 'replay'],
      events: { 'run.failed': true, 'run.regressed': true },
    })
    expect(data).toMatchObject({ id: 'rr-1', runs: ['generation', 'replay'], events: ['run.failed', 'run.regressed'] })
  })

  it('refuses a variant the workspace does not have, and sends nothing', async () => {
    const { isError } = await call('create_chat_routing_rule', {
      workspaceId: WORKSPACE,
      channelId: 'ch-1',
      variantId: 'var-other',
      runs: ['replay'],
    })
    expect(isError).toBe(true)
    expect(writes()).toHaveLength(0)
  })

  it("passes on a non-admin's refusal", async () => {
    routes[`POST ${slack}/integrations/ch-1/routing-rules`] = () => ({
      status: 403,
      body: { error: "Workspace role 'tester' cannot perform 'chatIntegrations.write'" },
    })
    const { isError, text } = await call('create_chat_routing_rule', {
      workspaceId: WORKSPACE,
      channelId: 'ch-1',
      variantId: VARIANT,
      runs: ['replay'],
    })
    expect(isError).toBe(true)
    expect(text).toBe("Workspace role 'tester' cannot perform 'chatIntegrations.write'")
  })
})

describe('update and delete', () => {
  it('replaces the events, with the ones left out off', async () => {
    routes[`PUT ${slack}/integrations/ch-1/routing-rules/rr-1`] = s => ({ body: { ok: true, ...(s.body as object) } })
    const { data } = await call('update_chat_routing_rule', {
      workspaceId: WORKSPACE,
      channelId: 'ch-1',
      ruleId: 'rr-1',
      events: ['run.failed'],
    })
    expect(writes()[0].body).toEqual({ events: { 'run.failed': true } })
    expect(data).toEqual({ id: 'rr-1', events: ['run.failed'] })
  })

  it('tells the agent to confirm before deleting', async () => {
    const { tools } = await (await fakeApi().connect()).listTools()
    expect(tools.find(t => t.name === 'delete_chat_routing_rule')?.description).toMatch(/confirm with the person first/)
  })
})
