/**
 * Tools for CI/CD: the workspace's CI connections, read only, and the
 * trigger rules that run tests when GitHub reports a deployment.
 *
 * The API lets only workspace admins read or change any of this, because a
 * connection holds a webhook secret and provider tokens. The tools never
 * create a connection or make it a new secret: both send the secret back
 * once, and a tool never passes a secret on. Installing the GitHub app
 * needs a person signed in at GitHub, so when there is no GitHub connection
 * the tool names the screen instead.
 *
 * A connection's reply is built field by field: its id, its provider, the
 * GitHub account it is installed on, and the repositories that account
 * lets OttoTester see. Never its callback address, which can carry a
 * token, or the rest of its provider settings.
 *
 * The rules route stores the connection id it is sent without checking it
 * belongs to the workspace, so `create_trigger_rule` picks the connection
 * from the workspace's own list. The route checks that the run setup is on
 * the CI list.
 */
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { ToolContext } from './index.js'
import { workspaceId, ws } from './inputs.js'
import { capped, cleanText, compact, list, MAX_NAME, num, obj, refusal, reply, str, when } from './output.js'

/** The most rules one reply lists, and the most repositories per connection. */
const MAX_RULES = 200
const MAX_REPOS = 100

const ruleId = z.string().min(1).describe('The trigger rule id, from list_trigger_rules.')
const runSetupId = z
  .string()
  .min(1)
  .describe('A run setup on the "ci" list, from list_run_setups with list "ci". Make one with create_run_setup.')
const repository = z
  .string()
  .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'A GitHub repository as owner/name.')
  .describe('The GitHub repository as owner/name, from list_ci_connections.')
const environment = z
  .string()
  .max(MAX_NAME)
  .describe('Only deployments to this GitHub environment, such as "Preview" or "Production". Empty means any.')

const connections = (workspace: string) => `${ws(workspace)}/ci-integrations`
const rules = (workspace: string, rule?: string) =>
  `${ws(workspace)}/trigger-rules${rule ? `/${encodeURIComponent(rule)}` : ''}`

/** The refusal for a repository the GitHub app can't see: a rule for it
 * would never run. */
function cantSee(account: string | undefined, repo: string): string {
  return (
    `The GitHub app on ${account ?? 'this connection'} can't see ${repo}. ` +
    'Use a repository from list_ci_connections, or ask a person to give the app access to it on GitHub.'
  )
}

/** `asked` as GitHub spells it, from the connection's own repository list,
 * or the refusal to give instead. A deployment event names its repository
 * in GitHub's spelling and rules are matched exactly, so `acme/shop` saved
 * for `Acme/Shop` would never run. When the list can't be read nothing is
 * saved either: a rule for a repository nobody checked may never run. */
function asGitHubSpellsIt(
  repos: { names?: readonly string[]; note?: string } | undefined,
  account: string | undefined,
  asked: string,
): { name: string } | { refused: string } {
  if (!repos?.names) {
    const why = repos?.note ? ` (${repos.note.replace(/\.$/, '')})` : ''
    return { refused: `OttoTester couldn't read which repositories the GitHub app can see${why}, so nothing was saved. Try again.` }
  }
  const name = repos.names.find(n => n.toLowerCase() === asked.toLowerCase())
  return name ? { name } : { refused: cantSee(account, asked) }
}

/** The fields of a trigger rule that go out. */
function ruleSummary(raw: unknown, secrets: readonly string[]) {
  const rule = obj(raw)
  return compact({
    id: str(rule._id) ?? str(rule.id),
    connectionId: str(rule.integrationId),
    repository: cleanText(rule.repoIdentifier, secrets, MAX_NAME),
    environment: str(rule.environment) ? cleanText(rule.environment, secrets, MAX_NAME) : 'any',
    when: rule.eventType === 'deployment_status' ? 'a deployment finishes' : str(rule.eventType),
    runSetupId: str(rule.templateId),
    createdAt: when(rule.createdAt),
  })
}

export function registerCiTools(server: McpServer, ctx: ToolContext): void {
  const { api, secrets } = ctx

  /** Where a person connects GitHub, as a link when the agent knows the
   * screens' address. */
  const integrationsPage = (workspace: string) => {
    const page = `/workspaces/${encodeURIComponent(workspace)}/settings/workspace/integrations`
    return ctx.appUrl ? new URL(page, ctx.appUrl).toString() : page
  }

  /** The workspace's GitHub connections, as `{ id, installationId, account }`. */
  async function githubConnections(workspace: string) {
    const res = await api.get<unknown[]>(connections(workspace))
    if (!res.ok) return res
    const found = list(res.data)
      .map(obj)
      .filter(c => c.provider === 'github')
      .map(c => ({
        id: str(c.id),
        installationId: num(obj(c.providerConfig).installationId),
        account: str(obj(c.providerConfig).accountLogin),
      }))
      .filter((c): c is { id: string; installationId: number | undefined; account: string | undefined } => Boolean(c.id))
    return { ok: true as const, found }
  }

  /** The repositories a GitHub connection lets OttoTester see, as
   * owner/name, or why they can't be listed. */
  async function repositories(workspace: string, installationId: number | undefined) {
    if (installationId === undefined) return { note: 'This connection does not say which GitHub install it is.' }
    const res = await api.get(`${ws(workspace)}/github/installations/${encodeURIComponent(String(installationId))}/details`)
    if (!res.ok) return { note: cleanText(res.message, secrets) }
    const names = list(obj(res.data).repos)
      .map(obj)
      .map(r => (str(r.owner) && str(r.name) ? `${str(r.owner)}/${str(r.name)}` : undefined))
      .filter((n): n is string => Boolean(n))
    return { names }
  }

  server.registerTool(
    'list_ci_connections',
    {
      title: 'List CI connections',
      description:
        "Lists the workspace's CI connections and, for GitHub, the repositories it can see. Read only: a person connects " +
        'GitHub in Settings, Workspace, Integrations. Workspace admins only.',
      inputSchema: { workspaceId },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async args => {
      const res = await api.get<unknown[]>(connections(args.workspaceId))
      if (!res.ok) return refusal(res.message, secrets)
      const out = []
      for (const raw of list(res.data)) {
        const c = obj(raw)
        const github = c.provider === 'github'
        const config = obj(c.providerConfig)
        const repos = github ? await repositories(args.workspaceId, num(config.installationId)) : undefined
        const shown = repos?.names ? capped(repos.names, MAX_REPOS) : undefined
        out.push(
          compact({
            id: str(c.id),
            provider: str(c.provider),
            account: github ? str(config.accountLogin) : undefined,
            repositories: shown?.shown,
            repositoriesNotShown: shown?.notShown,
            repositoriesNote: repos?.note,
            lastUsedAt: when(c.lastUsedAt),
            connectedAt: when(c.createdAt),
          }),
        )
      }
      if (out.length === 0) {
        return reply({
          connections: [],
          howToConnect: 'Nobody has connected CI to this workspace. A person installs the GitHub app in Settings, Workspace, Integrations, signing in at GitHub.',
          page: integrationsPage(args.workspaceId),
        })
      }
      return reply({ connections: out })
    },
  )

  server.registerTool(
    'list_trigger_rules',
    {
      title: 'List CI trigger rules',
      description:
        'Lists the rules that start a run when GitHub reports a finished deployment: which repository, which environment, ' +
        'and which run setup runs. Workspace admins only.',
      inputSchema: {
        workspaceId,
        repository: repository.optional().describe('Only rules for this repository, as owner/name.'),
        runSetupId: runSetupId.optional().describe('Only rules that use this run setup.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async args => {
      const res = await api.get<unknown[]>(rules(args.workspaceId), {
        provider: args.repository ? 'github' : undefined,
        repoIdentifier: args.repository,
        templateId: args.runSetupId,
      })
      if (!res.ok) return refusal(res.message, secrets)
      const { shown, notShown } = capped(list(res.data), MAX_RULES)
      return reply(compact({ rules: shown.map(r => ruleSummary(r, secrets)), rulesNotShown: notShown }))
    },
  )

  server.registerTool(
    'create_trigger_rule',
    {
      title: 'Run tests on a deployment',
      description:
        'Adds a rule: when GitHub reports a finished deployment of this repository, to this environment, OttoTester runs ' +
        'this run setup. The run setup must be on the "ci" list. Needs a GitHub connection; a person installs the GitHub app ' +
        'in Settings, Workspace, Integrations. Workspace admins only.',
      inputSchema: {
        workspaceId,
        repository,
        environment: environment.optional(),
        runSetupId,
        connectionId: z
          .string()
          .min(1)
          .optional()
          .describe('The GitHub connection, from list_ci_connections. Needed only when the workspace has more than one.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async args => {
      const github = await githubConnections(args.workspaceId)
      if (!github.ok) return refusal(github.message, secrets)
      if (github.found.length === 0) {
        return refusal(
          'This workspace has no GitHub connection, so there is nothing to start a run from. A person installs the GitHub ' +
            `app in Settings, Workspace, Integrations: ${integrationsPage(args.workspaceId)}`,
          secrets,
        )
      }
      const connection = args.connectionId
        ? github.found.find(c => c.id === args.connectionId)
        : github.found.length === 1
          ? github.found[0]
          : undefined
      if (!connection) {
        return refusal(
          args.connectionId
            ? 'That is not one of this workspace\'s GitHub connections. Use an id from list_ci_connections.'
            : 'This workspace has more than one GitHub connection. Say which with connectionId, from list_ci_connections.',
          secrets,
        )
      }
      // A rule for a repository the connection can't see would never run.
      const repos = await repositories(args.workspaceId, connection.installationId)
      const repo = asGitHubSpellsIt(repos, connection.account, args.repository)
      if ('refused' in repo) return refusal(repo.refused, secrets)
      const res = await api.post(
        rules(args.workspaceId),
        compact({
          provider: 'github',
          integrationId: connection.id,
          repoIdentifier: repo.name,
          environment: args.environment || undefined,
          templateId: args.runSetupId,
          eventType: 'deployment_status',
        }),
      )
      if (!res.ok) return refusal(res.message, secrets)
      return reply(ruleSummary(res.data, secrets))
    },
  )

  server.registerTool(
    'update_trigger_rule',
    {
      title: 'Change a CI trigger rule',
      description:
        'Changes which repository, environment or run setup a trigger rule uses. Only what you give changes; an empty ' +
        'environment means any. Workspace admins only.',
      inputSchema: {
        workspaceId,
        ruleId,
        repository: repository.optional(),
        environment: environment.optional(),
        runSetupId: runSetupId.optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async args => {
      if (args.repository === undefined && args.environment === undefined && args.runSetupId === undefined) {
        return refusal('Give a repository, an environment or a run setup to change.', secrets)
      }
      let repo: string | undefined
      if (args.repository) {
        // The same check as create_trigger_rule, against the rule's own
        // connection, and saved in GitHub's spelling.
        const rule = await api.get(rules(args.workspaceId, args.ruleId))
        if (!rule.ok) return refusal(rule.message, secrets)
        const github = await githubConnections(args.workspaceId)
        if (!github.ok) return refusal(github.message, secrets)
        const connection = github.found.find(c => c.id === str(obj(rule.data).integrationId))
        if (!connection) return refusal("This rule's GitHub connection is gone. A person checks it in Settings, Workspace, Integrations.", secrets)
        const spelled = asGitHubSpellsIt(
          await repositories(args.workspaceId, connection.installationId),
          connection.account,
          args.repository,
        )
        if ('refused' in spelled) return refusal(spelled.refused, secrets)
        repo = spelled.name
      }
      const change = compact({
        repoIdentifier: repo,
        // The route clears the filter for an empty string.
        environment: args.environment,
        templateId: args.runSetupId,
      })
      const res = await api.put(rules(args.workspaceId, args.ruleId), change)
      if (!res.ok) return refusal(res.message, secrets)
      return reply(ruleSummary(res.data, secrets))
    },
  )

  server.registerTool(
    'delete_trigger_rule',
    {
      title: 'Delete a CI trigger rule',
      description:
        'Deletes a trigger rule for good, so deployments stop starting that run. It cannot be undone, so confirm with ' +
        'the person first. Workspace admins only.',
      inputSchema: { workspaceId, ruleId },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async args => {
      const res = await api.delete(rules(args.workspaceId, args.ruleId))
      if (!res.ok) return refusal(res.message, secrets)
      return reply({ deleted: true, ruleId: args.ruleId })
    },
  )
}
