/**
 * Tools for chat routing: which connected Slack channel hears about which
 * variant's runs, and for which events.
 *
 * Named for what it is, not for Slack, so a second chat tool lands here
 * without a rename; the routes it calls are Slack's today. Every role can
 * read; only a workspace admin can change routing (the `chatIntegrations`
 * permission), and the API refuses anyone else.
 *
 * Connecting Slack needs a person signed in at Slack, and adding a channel
 * means listing the Slack workspace's channels live, which can take a long
 * time. So these tools work with channels already connected, and name the
 * screen when there are none. Sending a test message is left out too: it
 * posts a real message, and the screen has a button for it.
 *
 * The routing rules route stores the app and variant ids it is sent
 * without checking them, so `create_chat_routing_rule` looks the variant up
 * in the workspace and takes the app id from it.
 */
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { ToolContext } from './index.js'
import { variantInWorkspace } from './apps.js'
import { variantId, workspaceId, ws } from './inputs.js'
import { capped, cleanOptional, cleanText, compact, list, MAX_NAME, obj, refusal, reply, str, when } from './output.js'

/** The most channels or rules one reply lists. */
const MAX_LISTED = 200

/** The kinds of run a rule can cover, as the agent names them, and as the
 * API stores them. */
const RUN_KINDS = { generation: 'discovery', replay: 'replay' } as const
type RunKind = keyof typeof RUN_KINDS

const channelId = z.string().min(1).describe('The connected channel id, from list_chat_channels.')
const ruleId = z.string().min(1).describe('The routing rule id, from list_chat_routing_rules.')
const runKinds = z
  .array(z.enum(['generation', 'replay']))
  .min(1)
  .max(2)
  .describe('Which runs to post about: "generation" (writing new tests), "replay" (running saved tests), or both.')
const events = z
  .array(z.string().min(1).max(100))
  .max(50)
  .describe('The events to post, by type, from list_chat_routing_rules. Only these are posted; any left out are not.')

const slack = (workspace: string) => `${ws(workspace)}/slack`
const rules = (workspace: string, channel: string, rule?: string) =>
  `${slack(workspace)}/integrations/${encodeURIComponent(channel)}/routing-rules${rule ? `/${encodeURIComponent(rule)}` : ''}`

/** The events a rule posts, as a list of the ones that are on. */
function eventsOn(value: unknown): string[] {
  return Object.entries(obj(value))
    .filter(([, on]) => on === true)
    .map(([type]) => type)
    .filter(type => /^[a-z][a-z0-9._-]*$/i.test(type))
}

/** The API's run types, back in the agent's words. */
function runKindsOf(value: unknown): RunKind[] {
  return (Object.keys(RUN_KINDS) as RunKind[]).filter(kind => list(value).includes(RUN_KINDS[kind]))
}

/** The fields of a routing rule that go out. */
function ruleSummary(raw: unknown) {
  const rule = obj(raw)
  return compact({
    id: str(rule._id),
    channelId: str(rule.integrationId),
    appId: str(rule.applicationId),
    variantId: str(rule.variantId),
    runs: runKindsOf(rule.runTypes),
    events: eventsOn(rule.events),
    updatedAt: when(rule.updatedAt),
  })
}

/** `{ type: true }` for each chosen event: the shape the route takes, where
 * an event left out is off. */
const eventsMap = (chosen: readonly string[]) => Object.fromEntries([...new Set(chosen)].map(type => [type, true]))

export function registerChatTools(server: McpServer, ctx: ToolContext): void {
  const { api, secrets } = ctx

  const integrationsPage = (workspace: string) => {
    const page = `/workspaces/${encodeURIComponent(workspace)}/settings/workspace/integrations`
    return ctx.appUrl ? new URL(page, ctx.appUrl).toString() : page
  }

  server.registerTool(
    'list_chat_channels',
    {
      title: 'List chat channels',
      description:
        'Lists the Slack channels connected to the workspace, and whether the last post to each got through. ' +
        'A person connects Slack and adds channels in Settings, Workspace, Integrations.',
      inputSchema: { workspaceId },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async args => {
      const res = await api.get<unknown[]>(`${slack(args.workspaceId)}/integrations`)
      if (!res.ok) return refusal(res.message, secrets)
      const channels = list(res.data)
      if (channels.length === 0) {
        const installs = await api.get<unknown[]>(`${slack(args.workspaceId)}/installs`)
        const connected = installs.ok && list(installs.data).length > 0
        return reply({
          channels: [],
          howToConnect: connected
            ? 'Slack is connected, but no channel is added yet. A person adds channels in Settings, Workspace, Integrations.'
            : 'Nobody has connected Slack to this workspace. A person connects it in Settings, Workspace, Integrations, signing in at Slack.',
          page: integrationsPage(args.workspaceId),
        })
      }
      const { shown, notShown } = capped(channels, MAX_LISTED)
      return reply(
        compact({
          channels: shown.map(raw => {
            const c = obj(raw)
            return compact({
              id: str(c._id),
              name: cleanText(c.channelName, secrets, MAX_NAME),
              private: c.channelIsPrivate === true ? true : undefined,
              lastPostAt: when(c.lastDeliveryAt),
              lastPost: c.lastDeliveryStatus === 'broken' ? 'failed' : str(c.lastDeliveryStatus),
              lastError: cleanOptional(c.lastError, secrets),
            })
          }),
          channelsNotShown: notShown,
        }),
      )
    },
  )

  server.registerTool(
    'list_chat_routing_rules',
    {
      title: 'List chat routing rules',
      description:
        "Lists a channel's routing rules: for each variant, which runs and which events it posts. Also lists the events " +
        'a rule can choose from.',
      inputSchema: { workspaceId, channelId },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async args => {
      const res = await api.get(rules(args.workspaceId, args.channelId))
      if (!res.ok) return refusal(res.message, secrets)
      const catalog = await api.get(`${slack(args.workspaceId)}/events`)
      const { shown, notShown } = capped(list(obj(res.data).rules), MAX_LISTED)
      return reply(
        compact({
          rules: shown.map(ruleSummary),
          rulesNotShown: notShown,
          eventsYouCanChoose: catalog.ok
            ? list(obj(catalog.data).events).map(raw => {
                const e = obj(raw)
                return compact({
                  type: str(e.type),
                  label: cleanText(e.label, secrets, MAX_NAME),
                  onByDefault: e.defaultOn === true ? true : undefined,
                })
              })
            : undefined,
        }),
      )
    },
  )

  server.registerTool(
    'create_chat_routing_rule',
    {
      title: 'Post a variant\'s runs to a channel',
      description:
        "Adds a routing rule: this channel hears about this variant's runs. Without events, it posts the ones that are on by " +
        'default (see list_chat_routing_rules). One rule per channel and variant. Workspace admins only.',
      inputSchema: {
        workspaceId,
        channelId,
        variantId,
        runs: runKinds,
        events: events.optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async args => {
      const variant = await variantInWorkspace(api, args.workspaceId, args.variantId)
      if (!variant.ok) return refusal(variant.message, secrets)
      const res = await api.post(
        rules(args.workspaceId, args.channelId),
        compact({
          applicationId: variant.appId,
          variantId: args.variantId,
          runTypes: [...new Set(args.runs)].map(kind => RUN_KINDS[kind]),
          events: args.events ? eventsMap(args.events) : undefined,
        }),
      )
      if (!res.ok) return refusal(res.message, secrets)
      return reply(ruleSummary(res.data))
    },
  )

  server.registerTool(
    'update_chat_routing_rule',
    {
      title: 'Change a chat routing rule',
      description:
        'Changes which runs or which events a routing rule posts. Each list you give replaces the old one. Workspace admins only.',
      inputSchema: {
        workspaceId,
        channelId,
        ruleId,
        runs: runKinds.optional(),
        events: events.optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async args => {
      if (!args.runs && !args.events) return refusal('Give the runs or the events to post.', secrets)
      const res = await api.put(
        rules(args.workspaceId, args.channelId, args.ruleId),
        compact({
          runTypes: args.runs ? [...new Set(args.runs)].map(kind => RUN_KINDS[kind]) : undefined,
          events: args.events ? eventsMap(args.events) : undefined,
        }),
      )
      if (!res.ok) return refusal(res.message, secrets)
      // The route answers with what it saved, not the whole rule.
      const saved = obj(res.data)
      return reply(
        compact({
          id: args.ruleId,
          runs: saved.runTypes !== undefined ? runKindsOf(saved.runTypes) : undefined,
          events: saved.events !== undefined ? eventsOn(saved.events) : undefined,
        }),
      )
    },
  )

  server.registerTool(
    'delete_chat_routing_rule',
    {
      title: 'Delete a chat routing rule',
      description:
        "Deletes a routing rule for good, so the channel stops hearing about that variant's runs. It cannot be undone, so " +
        'confirm with the person first. Workspace admins only.',
      inputSchema: { workspaceId, channelId, ruleId },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async args => {
      const res = await api.delete(rules(args.workspaceId, args.channelId, args.ruleId))
      if (!res.ok) return refusal(res.message, secrets)
      return reply({ deleted: true, ruleId: args.ruleId })
    },
  )
}
