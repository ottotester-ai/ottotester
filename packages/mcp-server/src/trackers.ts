/**
 * Tools for an app's issue tracker (Jira or GitHub Issues): its settings,
 * the issues it would import, the saved filter that narrows them, and the
 * import itself.
 *
 * The point of this group is that an agent can work out why an import
 * finds nothing and fix it. The issue list says why an empty page is empty
 * (`whyEmpty`), and the agent can read the settings, check the names a
 * filter uses, look up valid values, and count a changed filter before
 * saving it.
 *
 * Connecting a tracker needs a person to sign in at that service, so no
 * tool here does it; `get_tracker_settings` points at the page that does.
 * Saving the filter changes what the whole app imports, the automatic sync
 * included, so that tool tells the agent to ask the person first.
 *
 * The filter lookups read the connection and projects from the app's saved
 * settings, so an agent can't point them at another connection.
 */
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { ApiClient } from './apiClient.js'
import type { ToolContext } from './index.js'
import { appId, appPath, workspaceId } from './inputs.js'
import {
  answer,
  capped,
  cleanOptional,
  cleanText,
  compact,
  list,
  MAX_NAME,
  num,
  obj,
  refusal,
  reply,
  str,
  when,
  type ToolText,
} from './output.js'

/** The most issues one call lists, and the most one import takes. */
const MAX_ISSUES = 100
const MAX_IMPORT = 50
/** The most values a lookup returns, and the most projects, labels or
 * issue types the settings list. */
const MAX_VALUES = 100
/** The most labels shown for one issue. GitHub allows 100 on an issue. */
const MAX_LABELS = 100

/** The tracker settings a tool needs, read from the app. */
interface TrackerSettings {
  connectionId: string
  provider?: string
  scheme: 'label' | 'issueType'
  projectKeys: string[]
  projectNames: Record<string, string>
  requirementIds: string[]
  defectIds: string[]
  names: Record<string, string>
  missingLabelIds: string[]
  filter?: string
  autoSync?: boolean
  lastSyncedAt?: string
}

function stringList(value: unknown): string[] {
  return list(value).filter((v): v is string => typeof v === 'string')
}

function stringMap(value: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, v] of Object.entries(obj(value))) if (typeof v === 'string') out[key] = v
  return out
}

/** The app's tracker settings, or a refusal: the API's own, or a plain one
 * with where to connect a tracker when the app has none. */
async function readSettings(
  api: ApiClient,
  ctx: ToolContext,
  workspace: string,
  app: string,
): Promise<{ settings: TrackerSettings } | { notConnected: Record<string, unknown> } | { refused: ToolText }> {
  const res = await api.get(`${appPath(workspace, app)}/integrations`)
  if (!res.ok) return { refused: refusal(res.message, ctx.secrets) }
  const data = obj(res.data)
  const binding = obj(obj(data.bindings).issueSource)
  const connections = list(obj(data.issueTracker).connections).map(obj)
  const connectionId = str(binding.connectionId)
  if (!connectionId) {
    const workspaceHasOne = connections.length > 0
    // `?app=&tab=integrations` opens this app's Integrations panel, as the
    // Proposed tests page links it.
    const page = workspaceHasOne
      ? `/workspaces/${encodeURIComponent(workspace)}/applications?app=${encodeURIComponent(app)}&tab=integrations`
      : `/workspaces/${encodeURIComponent(workspace)}/settings/workspace/integrations`
    return {
      notConnected: compact({
        connected: false,
        howToConnect: workspaceHasOne
          ? "This workspace has an issue tracker, but this app doesn't use it yet. A person picks it in the app's Integrations section, with its projects and which labels or issue types count."
          : 'Nobody has connected an issue tracker to this workspace. A person connects Jira or GitHub in Settings, Workspace, Integrations, signing in at that service.',
        page: ctx.appUrl ? new URL(page, ctx.appUrl).toString() : page,
      }),
    }
  }
  const scheme = binding.classificationScheme === 'label' ? 'label' : 'issueType'
  const label = scheme === 'label'
  return {
    settings: {
      connectionId,
      provider: str(connections.find(c => str(c.id) === connectionId)?.provider),
      scheme,
      projectKeys: stringList(binding.projectKeys),
      projectNames: stringMap(binding.projectNames),
      requirementIds: stringList(label ? binding.requirementLabelIds : binding.requirementIssueTypeIds),
      defectIds: stringList(label ? binding.defectLabelIds : binding.defectIssueTypeIds),
      names: stringMap(label ? binding.labelNames : binding.issueTypeNames),
      missingLabelIds: stringList(binding.missingLabelIds),
      filter: str(binding.scopeFilter),
      autoSync: typeof binding.syncEnabled === 'boolean' ? binding.syncEnabled : undefined,
      lastSyncedAt: when(binding.lastSyncedAt),
    },
  }
}

/** The ids the settings sort as requirements or defects, the scope the
 * filter preview counts in. */
function sortedIds(s: TrackerSettings): string[] {
  return [...s.requirementIds, ...s.defectIds]
}

/** What an import needs to know about one issue, exactly as the list gave
 * it. Opaque to the agent: it passes these back to `import_issues`. */
const importRef = z.object({
  externalId: z.string().min(1),
  displayKey: z.string().min(1),
  projectId: z.string(),
  projectKey: z.string().min(1),
  issueType: z.string(),
  issueLabelIds: z.array(z.string()).optional(),
  readHandle: z.string().optional(),
  revisionToken: z.string().min(1),
  summary: z.string().optional(),
})

export function registerTrackerTools(server: McpServer, ctx: ToolContext): void {
  const { api, secrets } = ctx

  /** Runs `then` with the app's tracker settings, or answers with why it
   * can't: the API's refusal, or that no tracker is connected. */
  async function withSettings(
    workspace: string,
    app: string,
    then: (s: TrackerSettings) => Promise<ToolText>,
  ): Promise<ToolText> {
    const read = await readSettings(api, ctx, workspace, app)
    if ('refused' in read) return read.refused
    if ('notConnected' in read) return refusal(String(read.notConnected.howToConnect), secrets)
    return then(read.settings)
  }

  server.registerTool(
    'get_tracker_settings',
    {
      title: 'Get the issue tracker settings',
      description:
        "Shows an app's issue tracker settings: which tracker, which projects (or repositories) it reads, which " +
        'labels or issue types count as requirements and as defects, and the saved filter that narrows the issues. ' +
        'An app with no tracker gets the page where a person connects one.',
      inputSchema: { workspaceId, appId },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async args => {
      const read = await readSettings(api, ctx, args.workspaceId, args.appId)
      if ('refused' in read) return read.refused
      if ('notConnected' in read) return reply(read.notConnected)
      const s = read.settings
      const named = (ids: string[]) =>
        capped(ids, MAX_VALUES).shown.map(id => compact({ id, name: cleanOptional(s.names[id], secrets, MAX_NAME) }))
      const projects = capped(s.projectKeys, MAX_VALUES)
      return reply(
        compact({
          connected: true,
          tracker: s.provider,
          sortsBy: s.scheme === 'label' ? 'labels' : 'issue types',
          projects: projects.shown.map(key => compact({ key, name: cleanOptional(s.projectNames[key], secrets, MAX_NAME) })),
          projectsNotShown: projects.notShown,
          requirements: named(s.requirementIds),
          requirementsNotShown: capped(s.requirementIds, MAX_VALUES).notShown,
          defects: named(s.defectIds),
          defectsNotShown: capped(s.defectIds, MAX_VALUES).notShown,
          labelsNoProjectHas: s.missingLabelIds.length > 0 ? named(s.missingLabelIds) : undefined,
          filter: cleanOptional(s.filter, secrets),
          autoSync: s.autoSync,
          lastSyncedAt: s.lastSyncedAt,
        }),
      )
    },
  )

  server.registerTool(
    'list_tracker_issues',
    {
      title: 'List tracker issues',
      description:
        "Lists the issues an app would import from its tracker, one page at a time: the issues in its projects, " +
        'sorted as requirements or defects, inside its saved filter. When a page is empty, whyEmpty says why, as far ' +
        'as that page shows: nothing sorted yet, the filter matches nothing, the search found nothing, or the issues ' +
        "on the page carry no sorted label. Each issue's importRef is what import_issues takes.",
      inputSchema: {
        workspaceId,
        appId,
        project: z.string().min(1).optional().describe("Only this project's issues, by its key from get_tracker_settings."),
        search: z.string().min(1).max(200).optional().describe('An issue number or key, or words from a title.'),
        cursor: z.string().min(1).optional().describe('The nextCursor from the previous page.'),
        limit: z.number().int().min(1).max(MAX_ISSUES).optional().describe(`How many issues, at most ${MAX_ISSUES}.`),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    args =>
      answer(
        api.get(`${appPath(args.workspaceId, args.appId)}/issue-source/issues`, {
          projectKey: args.project,
          q: args.search,
          cursor: args.cursor,
          limit: args.limit,
        }),
        secrets,
        raw => {
          const page = obj(raw)
          const why = obj(page.emptyReason)
          const issues = capped(list(page.issues), MAX_ISSUES)
          return compact({
            issues: issues.shown.map(i => {
                const issue = obj(i)
                const { shown: labels, notShown: labelsNotShown } = capped(list(issue.labels).map(obj), MAX_LABELS)
                return compact({
                  key: str(issue.displayKey),
                  title: cleanText(issue.summary, secrets, MAX_NAME),
                  sortedAs: str(issue.sortedAs),
                  type: cleanOptional(obj(issue.type).name, secrets, MAX_NAME),
                  labels: labels.map(l => cleanText(l.name, secrets, MAX_NAME)),
                  labelsNotShown,
                  status: cleanOptional(issue.status, secrets, MAX_NAME),
                  updatedAt: when(issue.updatedAt),
                  importRef: compact({
                    externalId: str(issue.externalId),
                    displayKey: str(issue.displayKey),
                    projectId: str(issue.projectId),
                    projectKey: str(issue.projectKey),
                    issueType: str(obj(issue.type).id) ?? '',
                    issueLabelIds: labels.map(l => str(l.id)).filter((id): id is string => Boolean(id)),
                    readHandle: str(issue.readHandle),
                    revisionToken: str(issue.revisionToken),
                    summary: cleanOptional(issue.summary, secrets, MAX_NAME),
                  }),
                })
              }),
            issuesNotShown: issues.notShown,
            nextCursor: str(page.nextCursor),
            whyEmpty: str(why.code)
              ? compact({
                  code: str(why.code),
                  message: cleanText(why.message, secrets),
                  countWithoutFilter: num(why.countWithoutFilter),
                })
              : undefined,
          })
        },
      ),
  )

  server.registerTool(
    'check_tracker_filter_values',
    {
      title: 'Check the names a filter uses',
      description:
        "Checks whether label or version names (GitHub: milestones) still exist in the app's projects, such as the ones " +
        'a saved filter names. Each name comes back found, missing, or unknown when the tracker could not be checked. ' +
        'Changes nothing.',
      inputSchema: {
        workspaceId,
        appId,
        field: z.enum(['labels', 'versions']).describe('Which kind of name to check.'),
        names: z.array(z.string().min(1).max(MAX_NAME)).min(1).max(100).describe('The names to check.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    args =>
      withSettings(args.workspaceId, args.appId, s =>
        answer(
          api.post(`${appPath(args.workspaceId, args.appId)}/issue-source/filter-values`, {
            connectionId: s.connectionId,
            projectKeys: s.projectKeys,
            field: args.field,
            names: args.names,
          }),
          secrets,
          raw => {
            const out: Record<string, string> = {}
            for (const [name, verdict] of Object.entries(obj(raw))) {
              if (verdict === 'found' || verdict === 'missing' || verdict === 'unknown') {
                out[cleanText(name, secrets, MAX_NAME)] = verdict
              }
            }
            return out
          },
        ),
      ),
  )

  server.registerTool(
    'lookup_tracker_values',
    {
      title: 'Look up tracker values',
      description:
        "Looks up values a filter can use in the app's projects: labels, versions (GitHub: milestones), priorities, " +
        'or people. Labels and people take a search text. Changes nothing.',
      inputSchema: {
        workspaceId,
        appId,
        kind: z.enum(['labels', 'versions', 'priorities', 'people']).describe('Which values to look up.'),
        search: z.string().max(200).optional().describe('For labels and people: part of a name.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    args =>
      withSettings(args.workspaceId, args.appId, s => {
        const base = `${appPath(args.workspaceId, args.appId)}/issue-source`
        const scope = { connectionId: s.connectionId, projectKeys: s.projectKeys.join(',') }
        const name = (v: unknown) => cleanText(v, secrets, MAX_NAME)
        /** The values, cut to the cap, with how many were left out. */
        const values = (raw: unknown, shape: (v: unknown) => unknown) => {
          const { shown, notShown } = capped(list(raw), MAX_VALUES)
          return compact({ values: shown.map(shape), valuesNotShown: notShown })
        }
        switch (args.kind) {
          case 'labels':
            return answer(api.get(`${base}/labels`, { ...scope, query: args.search ?? '' }), secrets, raw => values(raw, name))
          case 'versions':
            return answer(api.get(`${base}/versions`, scope), secrets, raw =>
              values(raw, v => {
                const version = obj(v)
                return compact({
                  name: name(version.name),
                  released: version.released === true ? true : undefined,
                  archived: version.archived === true ? true : undefined,
                })
              }),
            )
          case 'priorities':
            return answer(api.get(`${base}/priorities`, { connectionId: s.connectionId }), secrets, raw =>
              values(raw, p => compact({ id: str(obj(p).id), name: name(obj(p).name) })),
            )
          case 'people':
            return answer(api.get(`${base}/users`, { ...scope, query: args.search ?? '' }), secrets, raw =>
              values(raw, u => compact({ id: str(obj(u).accountId), name: name(obj(u).displayName) })),
            )
        }
      }),
  )

  server.registerTool(
    'preview_tracker_filter',
    {
      title: 'Count a filter',
      description:
        "Counts how many issues a filter would match in the app's projects and sorted labels or issue types, before " +
        "anyone saves it. The filter is in the tracker's own language: Jira's JQL, or GitHub's issue search. Some " +
        "trackers can't always count; then matches is null. Saves nothing.",
      inputSchema: {
        workspaceId,
        appId,
        filter: z.string().max(2_000).describe('The filter to count. Empty counts with no filter.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    args =>
      withSettings(args.workspaceId, args.appId, s =>
        answer(
          api.post(`${appPath(args.workspaceId, args.appId)}/issue-source/filter-preview`, {
            connectionId: s.connectionId,
            projectKeys: s.projectKeys,
            issueTypeIds: sortedIds(s),
            scopeFilter: args.filter,
          }),
          secrets,
          raw => {
            const count = num(obj(raw).count)
            return count === undefined
              ? { matches: null, note: "The tracker can't count this right now. Try again in a minute." }
              : { matches: count }
          },
        ),
      ),
  )

  server.registerTool(
    'save_tracker_filter',
    {
      title: 'Save the issue filter',
      description:
        "Saves the filter that narrows which issues an app imports, and changes nothing else in its tracker settings. " +
        'This changes what the whole app imports, the automatic sync included, so ask the person before you save it. ' +
        'Check it first with preview_tracker_filter. Empty text removes the filter. A filter the tracker rejects is ' +
        'refused, and one matching nothing today is saved with a warning.',
      inputSchema: {
        workspaceId,
        appId,
        filter: z.string().max(2_000).describe("The filter, in the tracker's own language. Empty removes it."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    args =>
      answer(
        api.patch(`${appPath(args.workspaceId, args.appId)}/issue-source/scope-filter`, { scopeFilter: args.filter }),
        secrets,
        raw => {
          const saved = obj(raw)
          return compact({
            saved: true,
            filter: cleanOptional(obj(saved.issueSource).scopeFilter, secrets),
            matches: num(saved.filterMatchCount),
            warning: cleanOptional(saved.filterWarning, secrets),
          })
        },
      ),
  )

  server.registerTool(
    'import_issues',
    {
      title: 'Import issues',
      description:
        'Imports issues from the tracker and returns at once; each issue is read in the background and becomes ' +
        'proposed tests, which spends AI credits. Pass the importRef of each issue from list_tracker_issues. Check ' +
        'progress with get_import_status.',
      inputSchema: {
        workspaceId,
        appId,
        issues: z.array(importRef).min(1).max(MAX_IMPORT).describe(`Up to ${MAX_IMPORT} importRef values from list_tracker_issues.`),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    args =>
      answer(api.post(`${appPath(args.workspaceId, args.appId)}/issue-source/import`, { issues: args.issues }), secrets, raw =>
        // One result per issue sent, and at most MAX_IMPORT are sent.
        capped(list(obj(raw).results), MAX_IMPORT).shown.map(r => {
          const result = obj(r)
          return compact({
            issueId: str(result.externalId),
            result: str(result.result),
            reason: cleanOptional(result.reason, secrets),
          })
        }),
      ),
  )

  server.registerTool(
    'get_import_status',
    {
      title: 'Check an import',
      description:
        'Shows how far imported issues have got: waiting, being read, done (with whether it was imported or skipped), ' +
        'or failed, with why. Pass the issue ids from import_issues.',
      inputSchema: {
        workspaceId,
        appId,
        issueIds: z.array(z.string().min(1)).min(1).max(MAX_IMPORT).describe('The issueId values import_issues returned.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    args =>
      answer(
        api.get(`${appPath(args.workspaceId, args.appId)}/issue-source/import-status`, { externalIds: args.issueIds.join(',') }),
        secrets,
        raw =>
          // One row per issue id asked about, and at most MAX_IMPORT are asked.
          capped(list(raw), MAX_IMPORT).shown.map(r => {
            const status = obj(r)
            return compact({
              issueId: str(status.externalId),
              state: str(status.status),
              result: str(status.importResult),
              failureReason: cleanOptional(status.failureReason, secrets),
              attempts: num(status.attempts),
              updatedAt: when(status.updatedAt),
              attachmentsSkipped: list(status.attachmentSkips).length || undefined,
            })
          }),
      ),
  )
}
