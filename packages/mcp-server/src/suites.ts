/**
 * Tools for test suites: named groups of one variant's tests, run together
 * by hand, on a schedule or from CI.
 *
 * There is no archive or delete tool. The API's delete route archives a
 * suite, and an archived suite is deleted for good after its recovery
 * window, so archiving is a delete, and suite deletes stay off the coding
 * agent's tools. A person archives a suite on the screen.
 *
 * The suite routes store the variant, app and test ids they are sent
 * without checking them, and the update route writes any field it is sent,
 * the CI protection marker included. So the tools look the variant up in
 * the workspace and take the app id from it, check every test id against
 * that variant's tests, and send only a suite's name, description and
 * tests. The checks are exported for the schedule and run setup tools,
 * which pick tests the same way.
 */
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { ToolContext } from './index.js'
import { variantInWorkspace } from './apps.js'
import { appId, variantId, workspaceId, ws } from './inputs.js'
import { capped, cleanOptional, cleanText, compact, list, MAX_NAME, obj, refusal, reply, str, when } from './output.js'

/** The most suites one reply lists, and the most test ids shown per suite. */
const MAX_SUITES = 200
const MAX_TEST_IDS = 200

/** The most tests one suite may be given in a call. */
export const MAX_SUITE_TESTS = 500

export const suiteId = z.string().min(1).describe('The suite id, from list_suites.')
export const testIds = z
  .array(z.string().min(1))
  .min(1)
  .max(MAX_SUITE_TESTS)
  .describe("Test ids from list_tests, all on this suite's variant. Sign-in helpers can't go in a suite.")

const suitePath = (workspace: string, suite?: string) =>
  `${ws(workspace)}/test-suites${suite ? `/${encodeURIComponent(suite)}` : ''}`

type Api = ToolContext['api']
type Checked<T> = ({ ok: true } & T) | { ok: false; message: string }

/** The fields of a suite that go out. */
function suiteSummary(raw: unknown, secrets: readonly string[]) {
  const suite = obj(raw)
  const ids = list(suite.testCaseIds).filter((x): x is string => typeof x === 'string')
  const { shown, notShown } = capped(ids, MAX_TEST_IDS)
  return compact({
    id: str(suite._id),
    name: cleanText(suite.name, secrets, MAX_NAME),
    appId: str(suite.applicationId),
    variantId: str(suite.variantId),
    description: cleanOptional(suite.description, secrets),
    tests: ids.length,
    testIds: shown,
    testIdsNotShown: notShown,
    protectedByCi: suite.ciProtected === true ? true : undefined,
    archived: suite.archivedAt ? true : undefined,
    updatedAt: when(suite.updatedAt),
  })
}

/** Why `ids` can't be used on this variant, or null when every one is a
 * test of it. Checked against the variant's own test list, because the
 * API stores whatever ids it is sent. */
export async function testsProblem(
  api: Api,
  workspace: string,
  app: string,
  variant: string,
  ids: readonly string[],
): Promise<string | null> {
  const res = await api.get(
    `${ws(workspace)}/test-plans/${encodeURIComponent(app)}/${encodeURIComponent(variant)}/test-cases`,
  )
  if (!res.ok) return res.message
  const kinds = new Map(list(res.data).map(raw => [str(obj(raw)._id), obj(raw).type === 'fixture' ? 'helper' : 'test']))
  const unknown = ids.filter(id => !kinds.has(id))
  if (unknown.length > 0) {
    return `These ids are not tests of this variant: ${capped(unknown, 20).shown.join(', ')}. Use ids from list_tests.`
  }
  const helpers = ids.filter(id => kinds.get(id) === 'helper')
  if (helpers.length > 0) {
    return `These are sign-in helpers, which run before the tests on their own, not tests: ${capped(helpers, 20).shown.join(', ')}.`
  }
  return null
}

/** A suite looked up in the workspace, with the variant and app it belongs
 * to, or the API's refusal message. */
export async function suiteInWorkspace(
  api: Api,
  workspace: string,
  suite: string,
): Promise<Checked<{ variantId: string; appId: string; raw: unknown }>> {
  const res = await api.get(suitePath(workspace, suite))
  if (!res.ok) return { ok: false, message: res.message }
  const found = obj(res.data)
  const variant = str(found.variantId)
  const app = str(found.applicationId)
  if (str(found._id) !== suite || !variant || !app) {
    return { ok: false, message: 'OttoTester could not find that suite in this workspace.' }
  }
  if (found.archivedAt) return { ok: false, message: 'That suite is archived. A person restores it on the screen.' }
  return { ok: true, variantId: variant, appId: app, raw: res.data }
}

/** What a run setup runs: a suite, or chosen tests. Both fields are always
 * set, because a run takes the chosen tests when there are any and the
 * suite otherwise: a change from one to the other must clear the other. */
export type TestSelection = { suiteId: string; testCaseIds: [] } | { suiteId: null; testCaseIds: string[] }

/** What a run should run: a suite, or chosen tests, both on `variant`.
 * Returns the fields a run setup stores for it, or why it can't. Shared by
 * the run setup and schedule tools so both check a selection the same way. */
export async function testSelection(
  api: Api,
  workspace: string,
  variant: { id: string; appId: string },
  pick: { suiteId?: string; testIds?: readonly string[] },
): Promise<Checked<{ fields: TestSelection }>> {
  if (Boolean(pick.suiteId) === Boolean(pick.testIds)) {
    return { ok: false, message: 'Give either a suite id or test ids, not both.' }
  }
  if (pick.suiteId) {
    const suite = await suiteInWorkspace(api, workspace, pick.suiteId)
    if (!suite.ok) return suite
    if (suite.variantId !== variant.id) {
      return { ok: false, message: "That suite belongs to another variant. Pick one from list_suites with this variant's id." }
    }
    return { ok: true, fields: { suiteId: pick.suiteId, testCaseIds: [] } }
  }
  const ids = [...new Set(pick.testIds)]
  const problem = await testsProblem(api, workspace, variant.appId, variant.id, ids)
  if (problem) return { ok: false, message: problem }
  return { ok: true, fields: { suiteId: null, testCaseIds: ids } }
}

export function registerSuiteTools(server: McpServer, ctx: ToolContext): void {
  const { api, secrets } = ctx

  server.registerTool(
    'list_suites',
    {
      title: 'List suites',
      description:
        "Lists an app's test suites. A suite is a named group of one variant's tests that run together, " +
        'by hand, on a schedule (create_schedule) or from CI (create_run_setup).',
      inputSchema: {
        workspaceId,
        appId: appId.optional(),
        variantId: variantId.optional().describe('Only suites on this variant, from list_variants.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async args => {
      const res = await api.get<unknown[]>(suitePath(args.workspaceId), {
        applicationId: args.appId,
        variantId: args.variantId,
      })
      if (!res.ok) return refusal(res.message, secrets)
      const { shown, notShown } = capped(list(res.data), MAX_SUITES)
      return reply(compact({ suites: shown.map(s => suiteSummary(s, secrets)), suitesNotShown: notShown }))
    },
  )

  server.registerTool(
    'create_suite',
    {
      title: 'Create a suite',
      description:
        "Creates a suite from some of a variant's tests. Find test ids with list_tests. To run it nightly, " +
        'give its id to create_schedule.',
      inputSchema: {
        workspaceId,
        variantId,
        name: z.string().min(1).max(MAX_NAME).describe('What the suite is called, such as "Checkout".'),
        description: z.string().max(2_000).optional().describe('What the suite covers, in a sentence or two.'),
        testIds,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async args => {
      const variant = await variantInWorkspace(api, args.workspaceId, args.variantId)
      if (!variant.ok) return refusal(variant.message, secrets)
      const ids = [...new Set(args.testIds)]
      const problem = await testsProblem(api, args.workspaceId, variant.appId, args.variantId, ids)
      if (problem) return refusal(problem, secrets)
      const res = await api.post(
        suitePath(args.workspaceId),
        compact({
          applicationId: variant.appId,
          variantId: args.variantId,
          name: args.name,
          description: args.description,
          testCaseIds: ids,
        }),
      )
      if (!res.ok) return refusal(res.message, secrets)
      return reply(suiteSummary(res.data, secrets))
    },
  )

  server.registerTool(
    'update_suite',
    {
      title: 'Change a suite',
      description:
        "Renames a suite, changes its description, or replaces its tests. testIds replaces the whole list, so " +
        "include the tests to keep. A suite's CI protection is never changed here.",
      inputSchema: {
        workspaceId,
        suiteId,
        name: z.string().min(1).max(MAX_NAME).optional().describe('A new name.'),
        description: z.string().max(2_000).optional().describe('A new description.'),
        testIds: testIds.optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async args => {
      if (args.name === undefined && args.description === undefined && args.testIds === undefined) {
        return refusal('Give a new name, description or list of tests.', secrets)
      }
      const suite = await suiteInWorkspace(api, args.workspaceId, args.suiteId)
      if (!suite.ok) return refusal(suite.message, secrets)
      const ids = args.testIds ? [...new Set(args.testIds)] : undefined
      if (ids) {
        const problem = await testsProblem(api, args.workspaceId, suite.appId, suite.variantId, ids)
        if (problem) return refusal(problem, secrets)
      }
      // Only these three fields: the route writes whatever it is sent.
      const res = await api.put(
        suitePath(args.workspaceId, args.suiteId),
        compact({ name: args.name, description: args.description, testCaseIds: ids }),
      )
      if (!res.ok) return refusal(res.message, secrets)
      return reply(suiteSummary(res.data, secrets))
    },
  )
}
