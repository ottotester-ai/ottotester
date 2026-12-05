/**
 * Tools for the wider view a tester reads on Reports: pass rates over
 * time, what is newly failing or flaky, how two releases compare, and
 * coverage. Named after that screen; `runs.ts` covers one run.
 *
 * Each tool wraps a test-reporting route that already checks the token's
 * workspaces, so a variant from another workspace is refused by the API.
 *
 * Three shapes are worth knowing:
 *
 * - **The pass-rate trend has no total.** The route caps its list and
 *   doesn't count the runs past the cap, so the tool asks for one more
 *   than it shows and says only whether there are more.
 * - **Triage pages.** Each group comes back one page at a time with the
 *   route's own cursor.
 * - **Coverage over time is three series.** Proposed tests come from one
 *   route, requirements and defects from another that takes one of them
 *   per call. A run can have a point in one series and not another, so
 *   they are kept apart rather than joined by run.
 */
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { ToolContext } from './index.js'
import { appId, appPath, variantId, workspaceId } from './inputs.js'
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
} from './output.js'

/** The most runs the pass-rate trend shows. */
const MAX_TREND_RUNS = 50
/** The most tests one triage page or comparison list shows. */
const MAX_TESTS = 100
/** The most releases listed. */
const MAX_RELEASES = 200
/** The most requirement or defect rows coverage lists. */
const MAX_COVERAGE_ROWS = 100
/** The most points each coverage series shows: the latest ones. */
const MAX_POINTS = 50

const reports = (variant: string, part: string) => `/api/runs/${encodeURIComponent(variant)}/${part}`

const days = z.number().int().min(1).max(365).optional().describe('How many days back to look. The default is 30.')

/** Which runs count: the API's own names, with "generation" for the runs
 * that write tests. */
const runKind = z
  .enum(['replay', 'generation', 'all'])
  .optional()
  .describe('Which runs to count: "replay" runs saved tests (the default), "generation" writes tests, or "all".')
const apiRunType = (kind: 'replay' | 'generation' | 'all' | undefined) => (kind === 'generation' ? 'discovery' : kind)
const plainRunKind = (value: unknown) => (value === 'discovery' ? 'generation' : str(value))

/** The triage groups, by the names the Reports screen shows, and the API
 * key for each. */
const TRIAGE_GROUPS = {
  'new-failures': 'newFailures',
  'ongoing-failures': 'persistentFailures',
  flaky: 'flaky',
  skipped: 'skipped',
  fixed: 'resolved',
  all: 'all',
} as const

export function registerReportTools(server: McpServer, ctx: ToolContext): void {
  const { api, secrets } = ctx
  const name = (v: unknown) => cleanText(v, secrets, MAX_NAME)

  server.registerTool(
    'get_pass_rate_trend',
    {
      title: 'Get the pass-rate trend',
      description:
        `Shows a variant's runs over a period, newest first, at most ${MAX_TREND_RUNS}: each run's date, release, ` +
        'counts and pass rate. Says whether there are more runs than it shows; narrow the period to see them.',
      inputSchema: { variantId, days, runs: runKind },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    args =>
      answer(
        api.get(reports(args.variantId, 'trends'), {
          window: `${args.days ?? 30}d`,
          // One more than shown: the route sends no total, so a run past
          // the cap is the only way to know there are more.
          limit: MAX_TREND_RUNS + 1,
          runType: apiRunType(args.runs),
        }),
        secrets,
        raw => {
          const data = obj(raw)
          const runs = list(data.runs)
          return compact({
            from: when(data.windowStart),
            to: when(data.windowEnd),
            runs: runs.slice(0, MAX_TREND_RUNS).map(r => {
              const run = obj(r)
              const passRate = num(run.passRate)
              return compact({
                runId: str(run.runId),
                date: when(run.createdAt),
                kind: plainRunKind(run.runType),
                release: cleanOptional(obj(run.tags).release, secrets, MAX_NAME),
                total: num(run.totalTests),
                passed: num(run.passed),
                failed: num(run.failed),
                skipped: num(run.skipped),
                flaky: num(run.flaky),
                passRatePct: passRate === undefined ? undefined : Math.round(passRate * 1000) / 10,
                durationMs: num(run.durationMs),
              })
            }),
            moreRuns: runs.length > MAX_TREND_RUNS,
          })
        },
      ),
  )

  server.registerTool(
    'get_test_triage',
    {
      title: 'Get test triage',
      description:
        "Lists a variant's tests in one triage group, as Reports shows them: new failures, ongoing failures, flaky, " +
        'skipped, fixed, or all. Each test has its latest result and failure, how many runs in a row it has been in ' +
        'that state, its flake rate, and its last 12 results. One page at a time: pass nextCursor back for the next.',
      inputSchema: {
        variantId,
        group: z.enum(['new-failures', 'ongoing-failures', 'flaky', 'skipped', 'fixed', 'all']).describe('Which group.'),
        days,
        runs: runKind,
        cursor: z.string().min(1).optional().describe('The nextCursor from the previous page.'),
        limit: z.number().int().min(1).max(MAX_TESTS).optional().describe(`How many tests, at most ${MAX_TESTS}.`),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    args => {
      const bucket = TRIAGE_GROUPS[args.group]
      return answer(
        api.get(reports(args.variantId, 'triage'), {
          bucket,
          bucketLimit: args.limit ?? 50,
          cursor: args.cursor,
          window: args.days ? `${args.days}d` : undefined,
          runType: apiRunType(args.runs),
        }),
        secrets,
        raw => {
          const data = obj(raw)
          const meta = obj(obj(data.bucketMeta)[bucket])
          return compact({
            group: args.group,
            tests: capped(list(obj(data.buckets)[bucket]), MAX_TESTS).shown.map(e => {
              const entry = obj(e)
              const flakeRate = num(entry.flakeRate)
              return compact({
                testId: str(entry.testCaseId),
                name: name(entry.testName),
                latest: str(entry.status),
                failureKind: str(entry.errorType),
                failureReason: cleanOptional(entry.errorPreview, secrets),
                inARow: num(entry.streakLength),
                flakeRatePct: flakeRate === undefined ? undefined : Math.round(flakeRate * 1000) / 10,
                recent: capped(list(entry.last12Outcomes), 12).shown.map(str),
              })
            }),
            total: num(meta.total),
            nextCursor: str(meta.nextCursor),
            runsConsidered: num(data.runsConsidered),
          })
        },
      )
    },
  )

  server.registerTool(
    'list_releases',
    {
      title: 'List releases',
      description:
        "Lists the release names a variant's runs were tagged with, for compare_runs. A run gets a release when it is " +
        'started with one, such as from CI.',
      inputSchema: { variantId },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    args =>
      answer(api.get(reports(args.variantId, 'releases')), secrets, raw => {
        const { shown, notShown } = capped(list(obj(raw).releases).filter(r => typeof r === 'string'), MAX_RELEASES)
        return compact({ releases: shown.map(name), releasesNotShown: notShown })
      }),
  )

  server.registerTool(
    'compare_runs',
    {
      title: 'Compare two releases or two periods',
      description:
        "Compares a variant's test results between two releases (from list_releases) or two date ranges: which tests " +
        'broke (regressions), which were fixed, and which were added or removed. Give releaseA and releaseB, or the ' +
        'four dates. A is the earlier one.',
      inputSchema: {
        variantId,
        releaseA: z.string().min(1).max(MAX_NAME).optional().describe('The earlier release.'),
        releaseB: z.string().min(1).max(MAX_NAME).optional().describe('The later release.'),
        aFrom: z.string().datetime().optional().describe('Start of the earlier period, as an ISO date and time.'),
        aTo: z.string().datetime().optional().describe('End of the earlier period.'),
        bFrom: z.string().datetime().optional().describe('Start of the later period.'),
        bTo: z.string().datetime().optional().describe('End of the later period.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async args => {
      const byRelease = args.releaseA !== undefined || args.releaseB !== undefined
      const byDate = [args.aFrom, args.aTo, args.bFrom, args.bTo].some(v => v !== undefined)
      if (byRelease === byDate) {
        return refusal('Give either releaseA and releaseB, or aFrom, aTo, bFrom and bTo.', secrets)
      }
      const query = byRelease
        ? { axis: 'release', a: args.releaseA, b: args.releaseB }
        : { axis: 'date', aFrom: args.aFrom, aTo: args.aTo, bFrom: args.bFrom, bTo: args.bTo }
      return answer(api.get(reports(args.variantId, 'comparison'), query), secrets, raw => {
        const data = obj(raw)
        const side = (value: unknown) => {
          const s = obj(value)
          return compact({
            release: cleanOptional(s.release, secrets, MAX_NAME),
            from: when(s.windowFrom),
            to: when(s.windowTo),
            runs: num(s.runCount),
            tests: num(s.testCount),
            onlyLatestRuns: s.capped === true ? num(s.limit) : undefined,
          })
        }
        const rows = obj(data.rows)
        const counts = obj(data.counts)
        /** One class's tests, and how many were left out. The route counts
         * every match but sends at most 200 rows a class, so what was left
         * out is counted from its total, not from the rows it sent. */
        const tests = (key: string) => {
          const { shown, notShown } = capped(list(rows[key]), MAX_TESTS)
          const total = num(counts[key])
          const leftOut = total === undefined ? notShown : Math.max(0, total - shown.length) || undefined
          return {
            shown: shown.map(r => {
              const row = obj(r)
              return compact({
                name: name(row.testName),
                before: str(row.aStatus),
                after: str(row.bStatus),
                flakyBefore: row.flakeA === true ? true : undefined,
                flakyAfter: row.flakeB === true ? true : undefined,
              })
            }),
            notShown: leftOut,
          }
        }
        const regressions = tests('regressions')
        const fixes = tests('fixes')
        const added = tests('added')
        const removed = tests('removed')
        return compact({
          a: side(data.a),
          b: side(data.b),
          counts: compact({
            regressions: num(counts.regressions),
            fixes: num(counts.fixes),
            stillPassing: num(counts.stablePass),
            stillFailing: num(counts.stableFail),
            added: num(counts.added),
            removed: num(counts.removed),
          }),
          regressions: regressions.shown,
          regressionsNotShown: regressions.notShown,
          fixes: fixes.shown,
          fixesNotShown: fixes.notShown,
          added: added.shown,
          addedNotShown: added.notShown,
          removed: removed.shown,
          removedNotShown: removed.notShown,
        })
      })
    },
  )

  /** One requirements or defects block of the coverage reply. */
  const issueCoverage = (value: unknown) => {
    const block = obj(value)
    const { shown, notShown } = capped(list(block.byIssue), MAX_COVERAGE_ROWS)
    return compact({
      total: num(block.total),
      covered: num(block.coveredCount),
      coveredPct: num(block.coveredPct),
      items: shown.map(r => {
        const row = obj(r)
        return compact({
          // An item from a reference has its own id; the display key is the
          // reference's file name, shared by all its items.
          key: row.source === 'document' ? (str(row.partId) ?? cleanOptional(row.displayKey, secrets, MAX_NAME)) : cleanOptional(row.displayKey, secrets, MAX_NAME),
          title: cleanOptional(row.summary, secrets, MAX_NAME),
          state: str(row.state),
          from: row.source === 'document' ? 'reference' : 'issue',
          reference: row.source === 'document' ? cleanOptional(row.documentFilename, secrets, MAX_NAME) : undefined,
          proposedTests: num(row.ideaCount),
          withTests: num(row.scriptedCount),
          hasFailingTest: row.hasFailingTest === true ? true : undefined,
        })
      }),
      itemsNotShown: notShown,
    })
  }

  server.registerTool(
    'get_coverage',
    {
      title: 'Get coverage',
      description:
        "Shows how much of an app is tested on one variant: the requirements and defects with a test (each with its " +
        'state: no test, proposed only, failing, or covered), and how many proposed tests have a test written and ' +
        'passing. Requirements and defects come from references and imported issues.',
      inputSchema: { workspaceId, appId, variantId },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    args =>
      answer(
        api.get(`${appPath(args.workspaceId, args.appId)}/coverage`, { variantId: args.variantId }),
        secrets,
        raw => {
          const data = obj(raw)
          const proposed = obj(data.proposedTests)
          return compact({
            requirements: issueCoverage(data.requirements),
            defects: issueCoverage(data.defects),
            proposedTests: compact({
              total: num(proposed.total),
              written: num(proposed.scripted),
              passing: num(proposed.passing),
              writtenPct: num(proposed.scriptedPct),
              passingPct: num(proposed.passingPct),
            }),
          })
        },
      ),
  )

  server.registerTool(
    'get_coverage_trend',
    {
      title: 'Get coverage over time',
      description:
        "Shows a variant's coverage after each run over a period, as three series: proposed tests written and " +
        `passing, requirements covered, and defects covered. Each is oldest first, at most its latest ${MAX_POINTS} ` +
        'points, and says how many earlier points were left out. A series with no points is empty.',
      inputSchema: { variantId, days },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async args => {
      const window = `${args.days ?? 30}d`
      const [proposed, requirements, defects] = await Promise.all([
        api.get(reports(args.variantId, 'coverage-trend'), { window }),
        api.get(reports(args.variantId, 'issue-coverage-trend'), { window, dimension: 'requirement' }),
        api.get(reports(args.variantId, 'issue-coverage-trend'), { window, dimension: 'defect' }),
      ])
      for (const res of [proposed, requirements, defects]) if (!res.ok) return refusal(res.message, secrets)
      /** The latest `MAX_POINTS` of an oldest-first list, still oldest
       * first, and how many earlier ones were left out. */
      const latest = (value: unknown, shape: (p: Record<string, unknown>) => unknown) => {
        const points = list(obj(value).points)
        const kept = points.slice(Math.max(0, points.length - MAX_POINTS))
        return compact({
          points: kept.map(p => shape(obj(p))),
          earlierNotShown: points.length > kept.length ? points.length - kept.length : undefined,
        })
      }
      const issuePoint = (p: Record<string, unknown>) =>
        compact({ runId: str(p.runId), date: when(p.capturedAt), total: num(p.total), covered: num(p.coveredCount), coveredPct: num(p.coveredPct) })
      return reply({
        proposedTests: latest(proposed.ok ? proposed.data : undefined, p =>
          compact({
            runId: str(p.runId),
            date: when(p.capturedAt),
            total: num(p.totalActiveCandidates),
            written: num(p.authoredCount),
            passing: num(p.passingCount),
            writtenPct: num(p.authoredPct),
            passingPct: num(p.passingPct),
          }),
        ),
        requirements: latest(requirements.ok ? requirements.data : undefined, issuePoint),
        defects: latest(defects.ok ? defects.data : undefined, issuePoint),
      })
    },
  )
}
