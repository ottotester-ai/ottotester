/**
 * Tools for finding and adding what gets tested: workspaces, apps and
 * variants. A variant is one place an app runs (staging, production, a
 * preview build), with its own address.
 *
 * Every tool is one or two API calls with the caller's token. Each reply
 * names its fields: an app's reply leaves out its tracker settings, its
 * reference documents' text and its sync state, and a variant's leaves out
 * captured page content. Names and descriptions are free text, so they are
 * cleaned like any other.
 */
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { ToolContext } from './index.js'
import { appId, appPath, variantId, workspaceId, ws } from './inputs.js'
import { answer, cleanOptional, cleanText, compact, list, MAX_NAME, num, obj, refusal, reply, str, when } from './output.js'

/** The fields of an app that go out in a list. */
function appSummary(raw: unknown, secrets: readonly string[]) {
  const app = obj(raw)
  return compact({
    id: str(app._id),
    name: cleanText(app.name, secrets, MAX_NAME),
    description: cleanOptional(app.description, secrets),
    proposedTests: num(app.candidateTestCount),
    updatedAt: when(app.updatedAt),
  })
}

/** The fields of a variant that go out. */
function variantSummary(raw: unknown, secrets: readonly string[]) {
  const variant = obj(raw)
  return compact({
    id: str(variant._id),
    appId: str(variant.applicationId),
    name: cleanText(variant.name, secrets, MAX_NAME),
    address: cleanOptional(variant.baseUrl, secrets),
    kind: str(variant.status),
    archived: variant.archivedAt ? true : undefined,
  })
}

/**
 * A variant looked up in the workspace: its app id, or the API's refusal
 * message. Writes in other groups use it before they save a variant id,
 * because the API stores whatever variant and app ids it is sent without
 * checking they belong to the workspace in the path. The app id always comes
 * from here, never from the agent, so a record can't pair a variant with
 * another app.
 */
export async function variantInWorkspace(
  api: ToolContext['api'],
  workspace: string,
  variant: string,
): Promise<{ ok: true; appId: string } | { ok: false; message: string }> {
  const res = await api.get(`${ws(workspace)}/variants/${encodeURIComponent(variant)}`)
  if (!res.ok) return { ok: false, message: res.message }
  const found = obj(res.data)
  const app = str(found.applicationId)
  if (str(found._id) !== variant || !app) return { ok: false, message: 'OttoTester could not find that variant in this workspace.' }
  if (found.archivedAt) return { ok: false, message: 'That variant is archived. Pick a variant from list_variants.' }
  return { ok: true, appId: app }
}

/** Why `value` can't be a variant's address, or null when it can. The API
 * stores whatever it is given, so the tool checks first. */
function addressProblem(value: string): string | null {
  try {
    const url = new URL(value)
    if (url.protocol === 'http:' || url.protocol === 'https:') return null
  } catch {
    // falls through
  }
  return 'The address must be a full web address, starting with http:// or https://.'
}

export function registerAppTools(server: McpServer, ctx: ToolContext): void {
  const { api, secrets } = ctx

  server.registerTool(
    'list_workspaces',
    {
      title: 'List workspaces',
      description:
        'Lists the OttoTester workspaces you can work in. Every app, test and run belongs to one workspace, ' +
        'so most other tools need a workspace id from here.',
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () =>
      answer(api.get<unknown[]>('/api/workspaces'), secrets, data =>
        list(data).map(raw => {
          const w = obj(raw)
          return compact({ id: str(w._id), name: cleanText(w.name, secrets, MAX_NAME), orgId: str(w.orgId) })
        }),
      ),
  )

  server.registerTool(
    'list_apps',
    {
      title: 'List apps',
      description: 'Lists the apps being tested in a workspace, most recently changed first.',
      inputSchema: { workspaceId },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    args =>
      answer(api.get<unknown[]>(`${ws(args.workspaceId)}/applications`), secrets, data =>
        list(data).map(raw => appSummary(raw, secrets)),
      ),
  )

  server.registerTool(
    'get_app',
    {
      title: 'Get an app',
      description:
        "Shows one app: its name, description, what OttoTester learned about it from scanning, and how many " +
        'reference documents and proposed tests it has.',
      inputSchema: { workspaceId, appId },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    args =>
      answer(
        api.get(appPath(args.workspaceId, args.appId)),
        secrets,
        raw => {
          const app = obj(raw)
          return compact({
            ...appSummary(app, secrets),
            summary: cleanOptional(app.applicationSummary, secrets),
            domain: cleanOptional(app.applicationDomain, secrets),
            usedFor: cleanOptional(app.applicationUsageContext, secrets),
            referenceDocuments: list(app.referenceDocs).length,
            createdAt: when(app.createdAt),
          })
        },
      ),
  )

  server.registerTool(
    'create_app',
    {
      title: 'Add an app',
      description: 'Adds an app to a workspace. Add a variant next, with the address the app runs at.',
      inputSchema: {
        workspaceId,
        name: z.string().min(1).max(MAX_NAME).describe('What the app is called.'),
        description: z.string().max(2_000).optional().describe('What the app does, in a sentence or two.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    args =>
      answer(
        api.post(`${ws(args.workspaceId)}/applications`, compact({ name: args.name, description: args.description })),
        secrets,
        raw => appSummary(raw, secrets),
      ),
  )

  server.registerTool(
    'list_variants',
    {
      title: 'List variants',
      description:
        "Lists an app's variants. A variant is one place the app runs, such as staging or production, with its own address. " +
        'Runs happen on a variant.',
      inputSchema: {
        workspaceId,
        appId,
        includeArchived: z.boolean().optional().describe('Also list archived variants.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    args =>
      answer(
        api.get<unknown[]>(`${ws(args.workspaceId)}/variants`, {
          applicationId: args.appId,
          archived: args.includeArchived ? 'all' : undefined,
        }),
        secrets,
        data => list(data).map(raw => variantSummary(raw, secrets)),
      ),
  )

  server.registerTool(
    'create_variant',
    {
      title: 'Add a variant',
      description:
        'Adds a variant to an app: one place it runs, with its address. It does not scan the site, so it spends no AI credits; ' +
        'scan it afterwards with rescan_variant. ' +
        'Three run setups come with it, one each for writing new tests, running saved tests, and carrying on unfinished work.',
      inputSchema: {
        workspaceId,
        appId,
        name: z.string().min(1).max(MAX_NAME).describe('What this variant is called, such as "Staging".'),
        address: z.string().min(1).describe('The web address the app runs at here, starting with http:// or https://.'),
        kind: z
          .enum(['production', 'staging', 'testing', 'training', 'development', 'custom'])
          .optional()
          .describe('What sort of place this is.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async args => {
      const problem = addressProblem(args.address)
      if (problem) return refusal(problem, secrets)
      // The API does not check that the app is in this workspace, so the
      // tool looks it up there first. A variant must never point at an app
      // the caller found somewhere else.
      const app = await api.get(appPath(args.workspaceId, args.appId))
      if (!app.ok) return refusal(app.message, secrets)
      return answer(
        api.post(
          `${ws(args.workspaceId)}/variants`,
          compact({ applicationId: args.appId, name: args.name, baseUrl: args.address, status: args.kind }),
        ),
        secrets,
        raw => variantSummary(raw, secrets),
      )
    },
  )

  // A scan can outlast one tool call, so it starts and answers at once, as a
  // run does, and the agent checks back.
  const scans = (workspace: string, variant: string, scan?: string) =>
    `${ws(workspace)}/variants/${encodeURIComponent(variant)}/scans${scan ? `/${encodeURIComponent(scan)}` : ''}`

  server.registerTool(
    'rescan_variant',
    {
      title: 'Rescan a variant',
      description:
        "Scans a variant's site again, to find what the app does, its field or industry, how it's used and whether it " +
        'needs a sign-in. Returns a scan id at once; the scan carries on in the background. Check on it with ' +
        'get_scan_status. A scan spends AI credits. If a scan of this variant is already running, its id comes back ' +
        'and nothing new starts.',
      inputSchema: { workspaceId, variantId },
      // Not idempotent: once a scan has ended, calling again starts and pays
      // for another.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    args =>
      answer(api.post(scans(args.workspaceId, args.variantId)), secrets, raw => {
        const started = obj(raw)
        return compact({
          scanId: str(started.scanId),
          state: str(started.state),
          alreadyRunning: started.alreadyRunning === true ? true : undefined,
        })
      }),
  )

  server.registerTool(
    'get_scan_status',
    {
      title: 'Check a scan',
      description:
        "Shows whether a variant's scan is still running, done or failed. Once done, also what it found. Only the " +
        "variant's latest scan can be read.",
      inputSchema: {
        workspaceId,
        variantId,
        scanId: z.string().min(1).describe('The scan id, from rescan_variant.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async args => {
      const res = await api.get(scans(args.workspaceId, args.variantId, args.scanId))
      if (!res.ok) return refusal(res.message, secrets)
      const job = obj(res.data)
      const out: Record<string, unknown> = compact({
        scanId: str(job.scanId),
        state: str(job.state),
        startedAt: when(job.startedAt),
        finishedAt: when(job.finishedAt),
        failure: job.state === 'failed' ? cleanOptional(job.error, secrets) : undefined,
      })
      // The findings come in the same reply as the state, so they are this
      // scan's, read at the same moment.
      if (job.state !== 'done' || !job.found) return reply(out)
      const scan = obj(job.found)
      return reply({
        ...out,
        found: compact({
          summary: cleanOptional(scan.applicationSummary, secrets),
          domain: cleanOptional(scan.applicationDomain, secrets),
          howItIsUsed: cleanOptional(scan.applicationUsageContext, secrets),
          needsSignIn: typeof scan.authRequired === 'boolean' ? scan.authRequired : undefined,
          pageWasLimited: typeof scan.scanLimited === 'boolean' ? scan.scanLimited : undefined,
          scannedAt: when(scan.scannedAt),
        }),
      })
    },
  )
}
