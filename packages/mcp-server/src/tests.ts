/**
 * Tools for tests: creating them from proposed tests or from a plain
 * description, and reading the tests a variant has, their recent results
 * and their scripts.
 *
 * **Creating tests is a run.** Both creating tools start a run from a run
 * setup that writes tests ("generation"), with the chosen proposed tests
 * as its picks, and return the run id at once. They start it through
 * `POST /api/runs`, the route the screens use, because it takes settings
 * for one run and the CI route (`start_run`'s) refuses them. Both check
 * the same permission. The one setting changed is the run's test cap: it
 * is set to the number of tests picked, so a setup saved with a cap of 1
 * doesn't turn three picks into one test. The saved setup is not changed.
 *
 * The cap counts only the picks that are still active proposed tests of
 * the setup's app. A run treats its cap as a target, not a limit: given
 * three picks and a cap of four, the planner writes a fourth test of its
 * own. So a pick that was archived, removed, or belongs to another app is
 * dropped here before the cap is set, and the reply names it. The API
 * drops the same picks again, and when none are left it refuses the run
 * with its own message. That rule stays the API's: when no pick is left
 * here, the run is still sent, so the API's refusal is what the agent sees.
 *
 * A setup that replays or resumes is refused here: the API ignores picks
 * on those runs rather than refusing them, so the run would quietly do
 * something else.
 *
 * `create_test_from_description` makes two writes: it adds a proposed
 * test, then starts the run. Adding one and starting a run are separate
 * permissions, so the second can be refused after the first succeeded.
 * When the run doesn't start, the proposed test it just added is deleted
 * again, so a refusal leaves nothing behind.
 *
 * **Reading.** No route reads one test alone, so `list_tests` reads the
 * variant's list. A test's recorded steps can hold values typed into the
 * app, so they stay out; its description does not. A test's history comes
 * from the variant's triage view, the same numbers the results screen
 * shows, over its last 30 days. That view has no search by test, so the
 * tool reads a few pages; when it stops before the end it says so and
 * hands back where to carry on, rather than saying there are no results.
 *
 * A script is read through the API's copy for outside readers, which
 * masks every secret saved for the variant's sign-ins and leaves out the
 * fix history (a full earlier copy of the script for every fix). No
 * pattern can tell a password typed into `.fill()` from other text, so
 * the API matches the saved values exactly. The usual cleaning still runs
 * on top.
 */
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { ApiClient } from './apiClient.js'
import type { ToolContext } from './index.js'
import { appId, appPath, variantId, workspaceId, ws } from './inputs.js'
import { answer, capped, cleanOptional, cleanText, compact, list, MAX_NAME, num, obj, refusal, reply, str, when, type ToolText } from './output.js'

/** The most tests one create call picks, and one list returns. */
const MAX_PICKS = 50
const MAX_LISTED = 500
/** The longest script sent back, in characters. */
const MAX_SCRIPT = 60_000
/** How many pages of the triage view `get_test_history` reads looking for
 * one test in one call, and how many tests a page holds (the route's
 * largest page). */
const MAX_HISTORY_PAGES = 4
const HISTORY_PAGE_SIZE = 500

const runSetupId = z
  .string()
  .min(1)
  .describe('A run setup that writes tests (kind "generation"), from list_run_setups.')

const CREDITS =
  'It spends AI credits: OttoTester explores the app and writes and runs a script for each test.'

/** A run setup that writes tests, as these tools need it. */
interface CreatingSetup {
  appId?: string
  maxTestCases?: number
  pool?: unknown
}

/** The run setup, if it starts runs that create tests. Otherwise a
 * refusal. */
async function readCreatingSetup(
  api: ApiClient,
  secrets: readonly string[],
  workspace: string,
  setupId: string,
): Promise<{ setup: CreatingSetup } | { refused: ToolText }> {
  const res = await api.get(`${ws(workspace)}/run-templates/${encodeURIComponent(setupId)}`)
  if (!res.ok) return { refused: refusal(res.message, secrets) }
  const setup = obj(res.data)
  if (setup.kind !== 'generation') {
    return {
      refused: refusal(
        'That run setup runs saved tests or carries on unfinished work, so it cannot create tests. ' +
          'Pick a run setup whose kind is "generation" from list_run_setups.',
        secrets,
      ),
    }
  }
  return { setup: { appId: str(setup.applicationId), maxTestCases: num(setup.maxTestCases), pool: setup.pool } }
}

/** The test cap to send for `count` picks: none when the setup's own cap
 * already matches. A setup that belongs to a schedule or to CI can't take
 * settings for one run, so it is refused when the cap would change. */
function capFor(
  setup: CreatingSetup,
  count: number,
  secrets: readonly string[],
): { override?: { maxTestCases: number } } | { refused: ToolText } {
  if (setup.maxTestCases === count) return {}
  if (setup.pool !== undefined && setup.pool !== 'manual') {
    return {
      refused: refusal(
        'That run setup belongs to a schedule or to CI, which keep their own settings. ' +
          'Pick another run setup whose kind is "generation" from list_run_setups.',
        secrets,
      ),
    }
  }
  return { override: { maxTestCases: count } }
}

/** Starts a run from `setupId` with `picks`. */
function startCreating(api: ApiClient, setupId: string, picks: string[], override?: { maxTestCases: number }) {
  return api.post('/api/runs', compact({ templateId: setupId, pickedCandidateIds: picks, settingsOverride: override }))
}

export function registerTestTools(server: McpServer, ctx: ToolContext): void {
  const { api, secrets } = ctx

  server.registerTool(
    'create_tests_from_proposed',
    {
      title: 'Create tests from proposed tests',
      description:
        'Starts a run that turns proposed tests into real tests on the run setup\'s variant, and returns the run id at ' +
        `once; check on it with get_run_status. ${CREDITS} The run's test cap is set to the number of proposed tests ` +
        "still in the app; ones that were archived or removed meanwhile are left out and listed under notFound, and if " +
        'none are left the run is refused. When the variant already has a test for a proposed test, the run skips it ' +
        'and may write a different test in its place.',
      inputSchema: {
        workspaceId,
        runSetupId,
        proposedTestIds: z.array(z.string().min(1)).min(1).max(MAX_PICKS).describe('Proposed test ids, from list_proposed_tests.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async args => {
      const asked = [...new Set(args.proposedTestIds)]
      const read = await readCreatingSetup(api, secrets, args.workspaceId, args.runSetupId)
      if ('refused' in read) return read.refused
      if (!read.setup.appId) return refusal('That run setup is not tied to an app.', secrets)
      // The app's active proposed tests, so the cap counts only the picks
      // the run will use. See the header for why a larger cap would write
      // tests nobody asked for.
      const active = await api.get(`${appPath(args.workspaceId, read.setup.appId)}/candidates`)
      if (!active.ok) return refusal(active.message, secrets)
      const activeIds = new Set(list(active.data).map(c => str(obj(c)._id)))
      const kept = asked.filter(id => activeIds.has(id))
      const notFound = asked.filter(id => !activeIds.has(id))
      // None left: send them anyway, so the refusal is the API's own.
      const picks = kept.length > 0 ? kept : asked
      const cap = capFor(read.setup, picks.length, secrets)
      if ('refused' in cap) return cap.refused
      return answer(startCreating(api, args.runSetupId, picks, cap.override), secrets, raw =>
        compact({
          runId: str(obj(raw).runId),
          state: str(obj(raw).status),
          testsAsked: picks.length,
          notFound: notFound.length > 0 ? capped(notFound, MAX_PICKS).shown : undefined,
        }),
      )
    },
  )

  server.registerTool(
    'create_test_from_description',
    {
      title: 'Create a test from a description',
      description:
        'Adds a proposed test from a plain description, such as "a new user can reset their password", and starts a ' +
        `run that turns it into a real test on the run setup's variant. Returns the run id at once; check on it with ` +
        `get_run_status. ${CREDITS}`,
      inputSchema: {
        workspaceId,
        runSetupId,
        name: z.string().min(1).max(MAX_NAME).describe('A short name for the test.'),
        description: z.string().min(1).max(1_000).describe('What the test should check, in a sentence or two.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async args => {
      // Check the setup before adding anything, so a refusal leaves no
      // proposed test behind.
      const read = await readCreatingSetup(api, secrets, args.workspaceId, args.runSetupId)
      if ('refused' in read) return read.refused
      const cap = capFor(read.setup, 1, secrets)
      if ('refused' in cap) return cap.refused
      if (!read.setup.appId) return refusal('That run setup is not tied to an app.', secrets)
      const added = await api.post(`${appPath(args.workspaceId, read.setup.appId)}/candidates`, {
        name: args.name,
        description: args.description,
      })
      if (!added.ok) return refusal(added.message, secrets)
      const proposedTestId = str(obj(added.data)._id)
      if (!proposedTestId) return refusal('OttoTester added the test but did not say its id.', secrets)
      const run = await startCreating(api, args.runSetupId, [proposedTestId], cap.override)
      if (!run.ok) {
        // Undo the first write. Nothing was built from it yet, so it is
        // deleted outright rather than archived.
        const undone = await api.delete(`${appPath(args.workspaceId, read.setup.appId)}/candidates/${encodeURIComponent(proposedTestId)}`, {
          hard: 'true',
        })
        return refusal(
          undone.ok
            ? `The run did not start, so the proposed test was not kept: ${run.message}`
            : `The proposed test was added (id ${proposedTestId}), but the run did not start: ${run.message}`,
          secrets,
        )
      }
      return reply(compact({ runId: str(obj(run.data).runId), state: str(obj(run.data).status), proposedTestId }))
    },
  )

  server.registerTool(
    'list_tests',
    {
      title: 'List tests',
      description:
        "Lists a variant's tests: each one's name, status, file and the proposed test it came from. Give a test id to " +
        'get that one test with its description.',
      inputSchema: {
        workspaceId,
        appId,
        variantId,
        testId: z.string().min(1).optional().describe('Just this test, with its description.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    args =>
      answer(
        api.get(`${ws(args.workspaceId)}/test-plans/${encodeURIComponent(args.appId)}/${encodeURIComponent(args.variantId)}/test-cases`),
        secrets,
        raw => {
          const summary = (t: Record<string, unknown>, full: boolean) =>
            compact({
              id: str(t._id),
              name: cleanText(t.name, secrets, MAX_NAME),
              kind: t.type === 'fixture' ? 'sign-in helper' : 'test',
              status: str(t.status),
              priority: str(t.priority),
              file: cleanOptional(t.file, secrets, MAX_NAME),
              scriptId: str(t.testScriptId),
              fromProposedTest: str(t.candidateTestId),
              description: full ? cleanOptional(t.description, secrets) : undefined,
              workflow: full ? cleanOptional(t.workflow, secrets) : undefined,
              updatedAt: when(t.updatedAt),
            })
          const all = list(raw).map(obj)
          if (args.testId) {
            const one = all.find(t => str(t._id) === args.testId)
            return one ? summary(one, true) : { found: false, note: 'This variant has no test with that id.' }
          }
          const { shown, notShown } = capped(all, MAX_LISTED)
          return compact({ tests: shown.map(t => summary(t, false)), testsNotShown: notShown })
        },
      ),
  )

  server.registerTool(
    'get_test_history',
    {
      title: "Get a test's recent results",
      description:
        "Shows how a test has done on a variant over the last 30 days: its latest result and failure, its last 12 " +
        'results with the run of each, how many runs in a row it has failed or passed, and how often it flips when it ' +
        'is flaky. A variant with many tests is read a few pages at a time; when the test is not found before the ' +
        'reading stops, the reply says so and gives a cursor to carry on from.',
      inputSchema: {
        variantId,
        testId: z.string().min(1).describe('The test id, from list_tests.'),
        cursor: z.string().min(1).optional().describe('The cursor from a reply that stopped before the end.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async args => {
      let cursor: string | undefined = args.cursor
      for (let page = 0; page < MAX_HISTORY_PAGES; page++) {
        const res = await api.get(`/api/runs/${encodeURIComponent(args.variantId)}/triage`, {
          bucket: 'all',
          runType: 'all',
          bucketLimit: HISTORY_PAGE_SIZE,
          cursor,
        })
        if (!res.ok) return refusal(res.message, secrets)
        const data = obj(res.data)
        const entry = list(obj(data.buckets).all)
          .map(obj)
          .find(e => str(e.testCaseId) === args.testId)
        if (entry) {
          // The API keeps the last 12; the cap guards against a longer list.
          const outcomes = capped(list(entry.last12Outcomes), 12).shown
          const runs = list(entry.last12RunIds)
          return reply(
            compact({
              name: cleanText(entry.testName, secrets, MAX_NAME),
              latest: str(entry.status),
              failureKind: str(entry.errorType),
              failureReason: cleanOptional(entry.errorPreview, secrets),
              recent: outcomes.map((o, i) => compact({ result: str(o), runId: str(runs[i]) })),
              inARow: num(entry.streakLength) || undefined,
              flipRate: num(entry.flakeRate),
              scriptVersions: (num(entry.scriptRewrites) ?? 1) > 1 ? num(entry.scriptRewrites) : undefined,
              runsConsidered: num(data.runsConsidered),
            }),
          )
        }
        cursor = str(obj(obj(data.bucketMeta).all).nextCursor)
        if (!cursor) return reply({ found: false, note: 'This test has no results on this variant in the last 30 days.' })
      }
      // Stopped with pages left: the test may be on one of them.
      return reply({
        found: false,
        searchedAll: false,
        cursor,
        note: `Not found in the first ${MAX_HISTORY_PAGES * HISTORY_PAGE_SIZE} tests read. Call again with this cursor to keep looking.`,
      })
    },
  )

  server.registerTool(
    'get_test_script',
    {
      title: "Get a test's script",
      description:
        "Shows a test's Playwright script, the code that runs it. The script id is on each test from list_tests. " +
        "Passwords, tokens and other secrets saved for the variant's sign-ins are masked, and so are the query " +
        'values in addresses.',
      inputSchema: {
        workspaceId,
        scriptId: z.string().min(1).describe('The script id, from list_tests.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    args =>
      answer(api.get(`${ws(args.workspaceId)}/test-scripts/${encodeURIComponent(args.scriptId)}`, { maskCredentials: 'true' }), secrets, raw => {
        const script = obj(raw)
        return compact({
          id: str(script._id),
          testId: str(script.testCaseId),
          code: cleanText(script.scriptCode, secrets, MAX_SCRIPT),
          updatedAt: when(script.updatedAt),
        })
      }),
  )
}
