/**
 * Tools for starting runs and reading what happened: run setups, runs,
 * their logs, and their results.
 *
 * A run is a long job, so `start_run` returns its id at once and the agent
 * checks back with `get_run_status`. Starting goes through `POST
 * /api/v1/runs`, the API meant for outside callers such as CI. Reading uses
 * the same report routes the run pages use.
 *
 * Failure text, log lines and auditor comments are free text that can hold
 * a secret, so each is cleaned and cut before it goes out. Files on the
 * server's disk (attachment paths) and internal tracing links are left out.
 *
 * A run setup is on one of three lists: manual (started by hand or with
 * start_run), scheduled, or CI. Schedules and CI rules can only use a setup
 * from their own list, so editing a hand-started setup never changes what
 * runs overnight or on a deployment. `create_run_setup` adds to the manual
 * or CI list; a schedule makes its own scheduled setup (`schedules.ts`), as
 * the screen does, through `createReplaySetup` here.
 */
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { ToolContext } from './index.js'
import { variantInWorkspace } from './apps.js'
import { runId, variantId, workspaceId, ws } from './inputs.js'
import { suiteId, testIds, testSelection, type TestSelection } from './suites.js'
import {
  answer,
  capped,
  cleanOptional,
  cleanText,
  compact,
  list,
  MAX_LOG_LINES,
  MAX_NAME,
  num,
  obj,
  refusal,
  reply,
  str,
  when,
} from './output.js'


const report = (id: string, part: string) => `/api/runs/${encodeURIComponent(id)}/${part}`

/** The most steps shown for one test, and the most tests one reply lists. */
const MAX_STEPS = 50
const MAX_TESTS = 500

/** The most run setups one reply lists. */
const MAX_RUN_SETUPS = 200

/** Run states, as `get_run_status` reports them, that mean the run is over. */
const ENDED = new Set(['passed', 'failed', 'errored', 'cancelled'])

/** One test's result from the run report, with its failure text cleaned. */
function testResult(raw: unknown, secrets: readonly string[], withSteps: boolean) {
  const test = obj(raw)
  const steps = list(test.steps)
  return compact({
    name: cleanText(test.testName, secrets, MAX_NAME),
    result: str(test.status),
    durationMs: num(test.durationMs),
    retries: num(test.retryCount) || undefined,
    failureKind: str(test.errorType),
    failureReason: cleanOptional(test.errorMessage, secrets),
    steps: withSteps
      ? steps
          .slice(0, MAX_STEPS)
          .map(s => {
            const step = obj(s)
            return compact({
              name: cleanText(step.name, secrets, MAX_NAME),
              result: str(step.status),
              durationMs: num(step.durationMs),
              failureReason: cleanOptional(step.errorMessage, secrets),
            })
          })
      : undefined,
    stepsNotShown: withSteps && steps.length > MAX_STEPS ? steps.length - MAX_STEPS : undefined,
  })
}

/** The lists a run setup can be on, as the agent names them, and as the API
 * stores them. */
const SETUP_LISTS = { manual: 'manual', scheduled: 'scheduler', ci: 'ci' } as const
type SetupList = keyof typeof SETUP_LISTS

function listOfPool(pool: unknown): SetupList | undefined {
  return (Object.keys(SETUP_LISTS) as SetupList[]).find(name => SETUP_LISTS[name] === pool)
}

/** The fields of a run setup that go out. */
export function runSetupSummary(raw: unknown, secrets: readonly string[]) {
  const setup = obj(raw)
  return compact({
    id: str(setup._id),
    name: cleanText(setup.name, secrets, MAX_NAME),
    kind: str(setup.kind),
    list: listOfPool(setup.pool),
    variantId: str(setup.variantId),
    appId: str(setup.applicationId),
    suiteId: str(setup.suiteId),
    tests: Array.isArray(setup.testCaseIds) && setup.testCaseIds.length > 0 ? setup.testCaseIds.length : undefined,
    isDefault: setup.isDefault === true ? true : undefined,
    description: cleanOptional(setup.description, secrets),
  })
}

/**
 * Save a run setup that runs saved tests: a suite, or chosen tests, on one
 * variant, on one list. Every other setting is the screen's default, which
 * a person can change there. Through `/replay-templates`, the route the
 * screen uses for these. The variant and selection must already be checked
 * (`variantInWorkspace`, `testSelection`).
 */
export function createReplaySetup(
  api: ToolContext['api'],
  workspace: string,
  setup: {
    variantId: string
    appId: string
    name: string
    list: SetupList
    selection: TestSelection
  },
) {
  return api.post(`${ws(workspace)}/replay-templates`, {
    variantId: setup.variantId,
    applicationId: setup.appId,
    name: setup.name,
    pool: SETUP_LISTS[setup.list],
    ...setup.selection,
  })
}

/** Which model each agent used, as `{ planner: "openai:gpt-…" }`. Only text
 * values, and only agent names made of letters, so nothing else rides
 * along. */
function modelsByAgent(value: unknown): Record<string, string> | undefined {
  const out: Record<string, string> = {}
  for (const [agent, model] of Object.entries(obj(value))) {
    if (/^[a-z][a-zA-Z-]*$/.test(agent) && typeof model === 'string') out[agent] = model.slice(0, MAX_NAME)
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export function registerRunTools(server: McpServer, ctx: ToolContext): void {
  const { api, secrets } = ctx

  server.registerTool(
    'list_run_setups',
    {
      title: 'List run setups',
      description:
        'Lists the run setups in a workspace. A run setup says what a run does on one variant: write new tests ' +
        '("generation"), run saved tests ("replay"), or carry on unfinished work ("resume"), and with which settings. ' +
        'start_run needs a run setup id from here. Each setup is on one list: "manual" (started by hand or with start_run), ' +
        '"scheduled" (a schedule\'s own), or "ci" (for CI trigger rules).',
      inputSchema: {
        workspaceId,
        variantId: z.string().min(1).optional().describe('Only run setups for this variant, from list_variants.'),
        kind: z.enum(['generation', 'replay', 'resume']).optional().describe('Only run setups of this kind.'),
        list: z.enum(['manual', 'scheduled', 'ci']).optional().describe('Only run setups on this list.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    args =>
      answer(
        api.get<unknown[]>(`${ws(args.workspaceId)}/run-templates`, {
          variantId: args.variantId,
          kind: args.kind,
          pool: args.list ? SETUP_LISTS[args.list] : undefined,
        }),
        secrets,
        data => {
          const { shown, notShown } = capped(list(data), MAX_RUN_SETUPS)
          return compact({ runSetups: shown.map(raw => runSetupSummary(raw, secrets)), runSetupsNotShown: notShown })
        },
      ),
  )

  server.registerTool(
    'create_run_setup',
    {
      title: 'Add a run setup',
      description:
        'Adds a run setup that runs saved tests, a suite or chosen tests, on one variant. Put it on the "ci" list for a ' +
        'CI trigger rule (create_trigger_rule), or on the "manual" list to start it with start_run. A schedule makes its ' +
        "own, so don't add one for create_schedule. Other settings start as the screen's defaults.",
      inputSchema: {
        workspaceId,
        variantId,
        name: z.string().min(1).max(MAX_NAME).describe('What the run setup is called, such as "Checkout on deploy".'),
        list: z.enum(['manual', 'ci']).describe('Which list it goes on.'),
        suiteId: suiteId.optional().describe("Run this suite, from list_suites. It must be on this variant."),
        testIds: testIds.optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async args => {
      const variant = await variantInWorkspace(api, args.workspaceId, args.variantId)
      if (!variant.ok) return refusal(variant.message, secrets)
      const selection = await testSelection(
        api,
        args.workspaceId,
        { id: args.variantId, appId: variant.appId },
        { suiteId: args.suiteId, testIds: args.testIds },
      )
      if (!selection.ok) return refusal(selection.message, secrets)
      return answer(
        createReplaySetup(api, args.workspaceId, {
          variantId: args.variantId,
          appId: variant.appId,
          name: args.name,
          list: args.list,
          selection: selection.fields,
        }),
        secrets,
        raw => runSetupSummary(raw, secrets),
      )
    },
  )

  server.registerTool(
    'start_run',
    {
      title: 'Start a run',
      description:
        'Starts a run from a run setup and returns its run id at once; the run carries on in the background. ' +
        'Check on it with get_run_status. A run may spend AI credits: writing new tests always does, and running saved ' +
        'tests does when a failing test is repaired. To test another address for this run only, such as a preview build, ' +
        "give it as address; the variant's own address is not changed.",
      inputSchema: {
        runSetupId: z.string().min(1).describe('The run setup id, from list_run_setups.'),
        address: z
          .string()
          .min(1)
          .optional()
          .describe('Test this web address for this run only, starting with http:// or https://.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    args =>
      answer(
        api.post('/api/v1/runs', compact({ templateId: args.runSetupId, targetUrlOverride: args.address })),
        secrets,
        raw => {
          const started = obj(raw)
          return compact({ runId: str(started.runId), state: str(started.status) })
        },
      ),
  )

  server.registerTool(
    'get_run_status',
    {
      title: 'Check a run',
      description:
        "Shows a run's state (queued, running, passed, failed, errored or cancelled) and its counts. Once it has " +
        "ended, also each test's result and, for a failed test, why it failed. When the run stopped or couldn't run " +
        "its tests, why, such as a test file that won't compile, with its file, line and the compiler's message.",
      inputSchema: { runId },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async args => {
      const status = await api.get(`/api/v1/runs/${encodeURIComponent(args.runId)}`)
      if (!status.ok) return refusal(status.message, secrets)
      const run = obj(status.data)
      const summary = obj(run.summary)
      const state = str(run.status)
      const out: Record<string, unknown> = compact({
        runId: str(run.runId),
        state,
        startedAt: when(run.startedAt),
        endedAt: when(run.completedAt),
        durationMs: num(run.durationMs),
        counts: compact({
          total: num(summary.total),
          passed: num(summary.passed),
          failed: num(summary.failed),
          skipped: num(summary.skipped),
        }),
        // Why it stopped, as the run's page says it: for a test file that
        // won't compile, the file, the line and the compiler's message.
        whyItStopped: cleanOptional(run.errorReason, secrets),
      })
      if (!state || !ENDED.has(state)) return reply(out)

      // Each test's result lives in the run report. The status route lists
      // only the failing tests, so fall back to those when the report has
      // nothing, as for a run that broke before any test ran.
      const detail = await api.get(report(args.runId, 'detail'))
      const tests = detail.ok ? list(obj(detail.data).tests) : []
      if (tests.length > 0) {
        out.tests = tests.slice(0, MAX_TESTS).map(t => testResult(t, secrets, false))
        if (tests.length > MAX_TESTS) out.testsNotShown = tests.length - MAX_TESTS
      } else {
        out.tests = list(run.failingTests)
          .slice(0, MAX_TESTS)
          .map(raw => {
            const t = obj(raw)
            return compact({
              name: cleanText(t.name, secrets, MAX_NAME),
              result: 'failed',
              durationMs: num(t.durationMs),
              failureReason: cleanOptional(t.error, secrets),
            })
          })
      }
      return reply(out)
    },
  )

  server.registerTool(
    'list_runs',
    {
      title: 'List runs',
      description: 'Lists the runs in a workspace, newest first, a page at a time.',
      inputSchema: {
        workspaceId,
        page: z.number().int().min(1).optional().describe('Which page, starting at 1.'),
        perPage: z.number().int().min(1).max(50).optional().describe('How many runs a page, up to 50. 20 if not given.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    args =>
      answer(
        api.get(`${ws(args.workspaceId)}/test-runs`, { page: args.page ?? 1, limit: args.perPage ?? 20 }),
        secrets,
        raw => {
          const data = obj(raw)
          const pages = obj(data.pagination)
          return {
            runs: list(data.runs).map(r => {
              const run = obj(r)
              const summary = obj(run.summary)
              return compact({
                runId: str(run._id),
                status: str(run.status),
                appId: str(run.applicationId),
                variantId: str(run.variantId),
                runSetupId: str(run.templateId),
                startedAt: when(run.startedAt),
                endedAt: when(run.completedAt),
                counts: compact({
                  total: num(summary.total),
                  passed: num(summary.passed),
                  failed: num(summary.failed),
                  skipped: num(summary.skipped),
                }),
                whyItStopped: cleanOptional(run.errorReason, secrets),
              })
            }),
            page: num(pages.page),
            pages: num(pages.pages),
            totalRuns: num(pages.total),
          }
        },
      ),
  )

  server.registerTool(
    'get_run_logs',
    {
      title: 'Read a run log',
      description:
        `Reads a run's log, oldest first, up to ${MAX_LOG_LINES} lines at a time. ` +
        'To read on, call again with the nextFrom value from the reply.',
      inputSchema: {
        runId,
        from: z.number().int().min(0).optional().describe('Start at this line, counting from 0. Use nextFrom from the last reply.'),
        level: z.enum(['info', 'warn', 'error', 'debug']).optional().describe('Only lines at this level.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    args => {
      const from = args.from ?? 0
      return answer(
        api.get(`/api/v1/runs/${encodeURIComponent(args.runId)}/logs`, {
          offset: from,
          limit: MAX_LOG_LINES,
          level: args.level,
        }),
        secrets,
        raw => {
          const data = obj(raw)
          const lines = list(data.logs).slice(0, MAX_LOG_LINES)
          const total = num(data.total) ?? lines.length
          const next = from + lines.length
          return compact({
            lines: lines.map(l => {
              const line = obj(l)
              return compact({
                at: when(line.timestamp),
                level: str(line.level),
                agent: str(line.agent),
                text: cleanText(line.message, secrets),
              })
            }),
            totalLines: total,
            nextFrom: next < total ? next : undefined,
          })
        },
      )
    },
  )

  server.registerTool(
    'get_failure_summary',
    {
      title: 'Sum up failures',
      description: "Groups a run's failed tests by what went wrong (a missing element, a timeout, a failed check and so on).",
      inputSchema: { runId },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    args =>
      answer(api.get(report(args.runId, 'failure-summary')), secrets, raw => {
        const data = obj(raw)
        return {
          totalFailures: num(data.totalFailures),
          groups: list(data.byCategory).map(g => {
            const group = obj(g)
            return compact({
              failureKind: str(group.errorType),
              count: num(group.count),
              moreNotShown: group.truncated === true ? true : undefined,
              tests: list(group.tests).map(t => {
                const test = obj(t)
                return compact({
                  name: cleanText(test.testName, secrets, MAX_NAME),
                  failureReason: cleanOptional(test.errorMessage, secrets),
                })
              }),
            })
          }),
        }
      }),
  )

  server.registerTool(
    'get_run_detail',
    {
      title: 'Read a run in detail',
      description: "Shows every test in a run with its result, failure reason, and steps.",
      inputSchema: { runId },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    args =>
      answer(api.get(report(args.runId, 'detail')), secrets, raw => {
        const data = obj(raw)
        const tests = list(data.tests)
        return compact({
          runId: str(data.runId),
          kind: str(data.runType),
          tests: tests.slice(0, MAX_TESTS).map(t => testResult(t, secrets, true)),
          testsNotShown: tests.length > MAX_TESTS ? tests.length - MAX_TESTS : undefined,
        })
      }),
  )

  server.registerTool(
    'get_regressions',
    {
      title: 'Compare with the last run',
      description:
        'Compares a run of saved tests with the one before it on the same variant: what started failing, what started ' +
        'passing, and what keeps failing.',
      inputSchema: { runId },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    args =>
      answer(api.get(report(args.runId, 'regression-delta')), secrets, raw => {
        const data = obj(raw)
        // Each list can hold every test in both runs, so each is capped, and
        // the reply says how many were left out of it.
        const notShown: Record<string, number> = {}
        const named = (
          key: string,
          value: unknown,
          fields: (item: Record<string, unknown>) => Record<string, unknown>,
        ) => {
          const items = list(value)
          if (items.length > MAX_TESTS) notShown[key] = items.length - MAX_TESTS
          return items.slice(0, MAX_TESTS).map(v => {
            const item = obj(v)
            return compact({ name: cleanText(item.testName, secrets, MAX_NAME), ...fields(item) })
          })
        }
        return compact({
          comparedWithRunId: str(data.priorRunId),
          newlyFailing: named('newlyFailing', data.newlyFailing, i => ({
            result: str(i.currentStatus),
            failureKind: str(i.errorType),
          })),
          newlyPassing: named('newlyPassing', data.newlyPassing, i => ({ before: str(i.priorStatus) })),
          stillFailing: named('stillFailing', data.persistentlyFailing, i => ({
            failureKind: str(i.errorType),
            runsFailedInARow: num(i.runsFailedInARow),
          })),
          changed: named('changed', data.flipped, i => ({ result: str(i.currentStatus), before: str(i.priorStatus) })),
          notShown: Object.keys(notShown).length > 0 ? notShown : undefined,
        })
      }),
  )

  server.registerTool(
    'get_run_quality',
    {
      title: 'Read a run\'s quality and cost',
      description:
        "Shows how good a run's tests are, as OttoTester's reviewer scored them, and what the run cost in AI credits. " +
        'The overall score is out of 100; each part is out of 4. ' +
        'aiCredits is left out where OttoTester does not bill in AI credits, or the cost is not known yet.',
      inputSchema: { workspaceId, runId },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    args =>
      answer(api.get(`${ws(args.workspaceId)}/bi/runs/${encodeURIComponent(args.runId)}`), secrets, raw => {
        const data = obj(raw)
        const summary = obj(data.scoreSummary)
        const metrics = obj(data.runMetrics)
        const parts = obj(summary.perDimension)
        const scores = list(data.scores)
        return compact({
          overallScore: num(summary.tqi),
          testsScored: num(summary.testCount),
          parts: compact({
            behaviorCorrectness: num(parts.behaviorCorrectness),
            assertionQuality: num(parts.assertionQuality),
            flakeResistance: num(parts.flakeResistance),
            locatorStrategy: num(parts.locatorStrategy),
            maintainability: num(parts.maintainability),
          }),
          perTest: scores.slice(0, MAX_TESTS).map(s => {
            const score = obj(s)
            return compact({
              test: cleanText(score.testName, secrets, MAX_NAME),
              part: str(score.dimension),
              score: num(score.value),
              comment: cleanOptional(score.comment, secrets),
            })
          }),
          perTestNotShown: scores.length > MAX_TESTS ? scores.length - MAX_TESTS : undefined,
          planScores: data.planRadar
            ? compact({
                overall: num(obj(data.planRadar).pqi),
                objectiveCompletion: num(obj(data.planRadar).objectiveCompletion),
                oracleQuality: num(obj(data.planRadar).oracleQuality),
                stepExecutability: num(obj(data.planRadar).stepExecutability),
              })
            : undefined,
          repairScores: data.healRadar
            ? compact({
                overall: num(obj(data.healRadar).hqi),
                repairs: num(obj(data.healRadar).healCount),
                intentPreservation: num(obj(data.healRadar).intentPreservation),
                repairCorrectness: num(obj(data.healRadar).repairCorrectness),
                oraclePreservation: num(obj(data.healRadar).oraclePreservation),
                patchMinimality: num(obj(data.healRadar).patchMinimality),
              })
            : undefined,
          // Credits only, worked out by OttoTester the way the run log does.
          // The raw cent cost is never shown to a customer.
          aiCredits: num(data.creditsUsed),
          tokens: num(metrics.totalTokens),
          models: modelsByAgent(data.agentModels),
        })
      }),
  )
}
