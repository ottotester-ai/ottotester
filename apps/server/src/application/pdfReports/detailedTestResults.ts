/**
 * Detailed test results report orchestrator (Slice 1 of Path C).
 *
 * Assembles the view model for "every test in this run, grouped by
 * spec file, with first-failure screenshots embedded" — the PDF
 * counterpart to the in-app Playwright-iframe page.
 *
 * Modularity by design (per the design conversation): the
 * orchestrator is mode-agnostic. It takes an `artifactResolver`
 * function so the SAME orchestrator serves:
 *
 *   - the PDF endpoint today (resolver embeds bytes as base64
 *     data URLs — snapshot must be self-contained because the
 *     print page is unauthenticated and headless Chromium can't
 *     re-auth to fetch artifacts), AND
 *   - a future JSON endpoint that would back a native screen
 *     view (resolver returns authed artifact URLs — the screen
 *     view stays authenticated and can lazy-load images).
 *
 * The view model shape, the layout component, the testReporting
 * query — all of it is reusable. Going native later is a few
 * hundred LOC of wrapper / endpoint code, not a rewrite.
 *
 * Same architectural shape as the existing `runDetail` and
 * `variantQuality` orchestrators: pure data assembly, no
 * Playwright, no snapshot store, no HTTP. Throws `RunNotFoundError`
 * for a missing run (route maps to 404).
 */

import {
  getDetailedRunTests,
  getRunIssueEntries,
} from '@server/application/testReporting/index.js'
import * as runRepo from '@server/domain/testRuns/runRepository.js'
import * as variantRepo from '@server/domain/variants/variantRepository.js'
import * as applicationRepo from '@server/domain/applications/applicationRepository.js'
import * as suiteRepo from '@server/domain/testSuites/suiteRepository.js'
import { frontendBaseUrl } from '@server/infrastructure/web/frontendUrl.js'
import { RunNotFoundError } from './runDetail.js'
import {
  DETAILED_TEST_RESULTS_REPORT,
  type DetailedTestResultsViewModel,
  type DtrFileSection,
  type DtrTest,
  type IssueConsoleEvent,
  type IssueNetworkEvent,
} from './types.js'
import type {
  DetailedRunTest,
  DetailedRunTestAttachment,
} from '@server/application/testReporting/detailedRun.js'

/**
 * Resolve one attachment to a string the layout can render. PDF
 * mode returns a `data:image/png;base64,…` URL; a future native
 * mode would return `/api/runs/:id/artifacts/…`. `null` signals
 * "skip this attachment" (file missing, cap reached, resolver
 * declined for any reason).
 */
export type ArtifactResolver = (
  attachment: DetailedRunTestAttachment,
) => Promise<string | null>

/** A no-op resolver — useful in tests and in any caller that just
 * wants the structural view model without resolving any
 * attachments. Returns `null` for every attachment. */
export const NO_ATTACHMENTS_RESOLVER: ArtifactResolver = async () => null

/** Per-test cap on the number of step rows included in the view
 * model. The Mongo snapshot doc is bounded at 16MB; without this
 * cap, a pathological run (500 tests × 100 steps × ~150B per
 * step = ~7MB just for steps) could push toward the limit. 100
 * is well above the typical Playwright test (5-30 steps) so the
 * cap rarely triggers in practice; pathological tests get
 * silently truncated to the first 100 steps. */
const MAX_STEPS_PER_TEST = 100

/** Per-test cap on captured console+network events embedded in the
 * detailed PDF. Same snapshot-size rationale as the
 * step cap: a pathological run shouldn't push the Mongo snapshot doc
 * toward 16MB. Aligned with the loader's own per-test capture window;
 * beyond-cap events are dropped (the layout shows "+N more in the app").
 * The earliest events by timestamp are kept. */
const MAX_ISSUE_EVENTS_PER_TEST = 20

/** Trim a test's captured events to the combined cap, keeping the
 * earliest by timestamp across both kinds (so the interleaved timeline
 * the layout renders stays chronologically contiguous from test start).
 * Returns the kept console/network arrays + how many were dropped. */
function capIssueEvents(
  consoleEvents: IssueConsoleEvent[],
  networkEvents: IssueNetworkEvent[],
  cap: number,
): { console: IssueConsoleEvent[]; network: IssueNetworkEvent[]; omitted: number } {
  const total = consoleEvents.length + networkEvents.length
  if (total <= cap) {
    return { console: consoleEvents, network: networkEvents, omitted: 0 }
  }
  const kept = [
    ...consoleEvents.map((e, i) => ({ side: 'c' as const, i, t: e.relativeMs })),
    ...networkEvents.map((e, i) => ({ side: 'n' as const, i, t: e.relativeMs })),
  ]
    .sort((a, b) => a.t - b.t)
    .slice(0, cap)
  const keepConsole = new Set(kept.filter((x) => x.side === 'c').map((x) => x.i))
  const keepNetwork = new Set(kept.filter((x) => x.side === 'n').map((x) => x.i))
  return {
    console: consoleEvents.filter((_, i) => keepConsole.has(i)),
    network: networkEvents.filter((_, i) => keepNetwork.has(i)),
    omitted: total - cap,
  }
}

/**
 * Re-exported so the route layer doesn't need a separate import
 * to distinguish "run missing" from "render broke" when mapping
 * orchestrator errors to HTTP status codes.
 */
export { RunNotFoundError }

/**
 * Thrown when a caller asks for the detailed-test-results report
 * for a non-replay run. The detailed report is replay-only by
 * design (discovery runs are authoring-stage artifacts, not
 * regression breakage to triage). Both the route layer (GET) and
 * the email-attachment helper hoist this gate so every consumer
 * gets it consistently — the GET endpoint catches it before
 * burning a Chromium boot; the POST/email endpoint catches it
 * before the SES dispatch.
 */
export class WrongRunTypeError extends Error {
  readonly code = 'RUN_TYPE_UNSUPPORTED'
  constructor(
    public readonly runId: string,
    public readonly actual: 'discovery' | 'replay',
  ) {
    super(
      `Detailed test results report is replay-only; ` +
        `run ${runId} is ${actual}.`,
    )
    this.name = 'WrongRunTypeError'
  }
}

export interface BuildDetailedTestResultsReportOptions {
  workspaceId: string
  runId: string
  /** Per-attachment screenshot resolver. PDF endpoint passes an
   * inline-base64 resolver. A future native endpoint would pass
   * an authed-URL resolver. */
  artifactResolver: ArtifactResolver
  /** IANA zone the report prints its times in. The routes pass the
   * reader's zone; the run-finished email passes UTC. */
  timeZone: string
  /** Optional `now` for deterministic test rendering. */
  now?: Date
}

/** Identify the first failure-screenshot attachment for a test.
 * Playwright's reporter writes attachments with `name === 'screenshot'`
 * for screenshots; we take the first one (chronological order
 * = first failure attempt's screenshot, which is what the
 * customer-facing card surfaces). */
function findFirstScreenshot(
  attachments: DetailedRunTestAttachment[],
): DetailedRunTestAttachment | undefined {
  return attachments.find(
    (a) => a.name === 'screenshot' && a.contentType.startsWith('image/'),
  )
}

/** Group tests by `testFile` preserving incoming order (the query
 * already sorted by file → status → name). Returns sections in
 * the same order tests are encountered. `null` testFile gets a
 * single bucket. */
function groupByFile(tests: DetailedRunTest[]): DtrFileSection[] {
  const sections: DtrFileSection[] = []
  const indexByPath = new Map<string | null, number>()
  for (const t of tests) {
    const key = t.testFile ?? null
    let idx = indexByPath.get(key)
    if (idx === undefined) {
      idx = sections.length
      indexByPath.set(key, idx)
      sections.push({
        filePath: key,
        counts: { total: 0, passed: 0, failed: 0, skipped: 0 },
        tests: [],
      })
    }
    const section = sections[idx]
    section.counts.total++
    if (t.status === 'passed') section.counts.passed++
    else if (t.status === 'skipped') section.counts.skipped++
    else section.counts.failed++ // failed | timedOut | interrupted
    // The DtrTest the section holds is built by the caller (it
    // needs the resolved screenshot URL); the section is filled
    // in by `assembleSections` below.
  }
  return sections
}

/** Compute the detailed-test-results view model. Pure async data
 * assembly; the only I/O is Mongo lookups + the per-attachment
 * resolver the caller supplies. */
export async function buildDetailedTestResultsReport(
  opts: BuildDetailedTestResultsReportOptions,
): Promise<DetailedTestResultsViewModel> {
  const { workspaceId, runId, artifactResolver } = opts
  const now = opts.now ?? new Date()

  const run = await runRepo.findOneByIdInWorkspace(runId, workspaceId)
  if (!run) throw new RunNotFoundError(runId)

  // Names for the context header — best-effort, fall back to '—'.
  // Workspace-scoped lookups for defense-in-depth tenancy: by
  // construction these all belong to the run's workspace; if a
  // data anomaly says otherwise we render '—' rather than leaking
  // a cross-workspace name into the report.
  const variant = await variantRepo.findOneByIdInWorkspace(
    run.variantId,
    workspaceId,
  )
  const variantName = variant?.name ?? '—'
  const application = variant?.applicationId
    ? await applicationRepo.findOneByIdInWorkspace(
        variant.applicationId,
        workspaceId,
      )
    : null
  const appName = application?.name ?? '—'
  const suite = run.testSuiteId
    ? await suiteRepo.findOneByIdInWorkspace(run.testSuiteId, workspaceId)
    : null
  const suiteName = suite?.name ?? null

  // Pull every test row (already sorted: testFile → status → name).
  const detail = await getDetailedRunTests({ workspaceId, runId })

  // Captured console/network events per test, keyed by
  // testId for the per-card attach below. Only tests with events appear.
  const issuesByTestId = new Map(
    (await getRunIssueEntries({ workspaceId, runId })).tests.map((t) => [
      t.testId,
      t,
    ]),
  )
  /** Capped `console`/`network`/`issuesOmitted` fields for one test —
   * empty object when the test captured nothing (so the conditional
   * spread adds no keys). */
  const issueFieldsFor = (
    testId: string,
  ): Partial<Pick<DtrTest, 'console' | 'network' | 'issuesOmitted'>> => {
    const ti = issuesByTestId.get(testId)
    if (!ti) return {}
    const capped = capIssueEvents(ti.console, ti.network, MAX_ISSUE_EVENTS_PER_TEST)
    return {
      ...(capped.console.length ? { console: capped.console } : {}),
      ...(capped.network.length ? { network: capped.network } : {}),
      ...(capped.omitted > 0 ? { issuesOmitted: capped.omitted } : {}),
    }
  }

  // Build the live-view URL using the PUBLIC frontend URL —
  // customers clicking the link inside the PDF need the customer-
  // facing public URL (NOT the internal URL the headless browser
  // navigated to to render this snapshot). Same resolver
  // everything else uses for outbound links.
  const liveViewUrl = `${frontendBaseUrl()}/workspaces/${workspaceId}/runs/${runId}/report`

  // Resolve screenshots + assemble file sections in one pass.
  // We pre-compute the empty sections (preserving file order)
  // then append each test to its section after resolving its
  // screenshot. Sequential await for simplicity — the resolver is
  // cap-aware (PDF mode caps at 50 inline embeds to stay under
  // Mongo's 16MB snapshot ceiling) and parallelizing wouldn't
  // change the cap.
  const sections = groupByFile(detail.tests)
  const sectionByKey = new Map<string | null, DtrFileSection>(
    sections.map((s) => [s.filePath, s]),
  )

  // Reset the per-section `tests` arrays — `groupByFile` only
  // populated the counts; we re-walk to build the resolved
  // DtrTests in the same order.
  for (const s of sections) s.tests = []

  for (const t of detail.tests) {
    const isFailing =
      t.status === 'failed' ||
      t.status === 'timedOut' ||
      t.status === 'interrupted'

    let screenshot: string | undefined
    if (isFailing) {
      const att = findFirstScreenshot(t.attachments)
      if (att) {
        const resolved = await artifactResolver(att)
        if (resolved) screenshot = resolved
      }
    }

    const dtr: DtrTest = {
      testId: t.testId,
      testName: t.testName,
      status: t.status,
      durationMs: t.durationMs,
      retryCount: t.retryCount,
      ...(t.errorType ? { errorType: t.errorType } : {}),
      ...(t.errorMessage ? { errorMessage: t.errorMessage } : {}),
      ...(t.errorStack ? { errorStack: t.errorStack } : {}),
      ...(screenshot ? { screenshot } : {}),
      // Steps — included for EVERY test, not just failures (the
      // failing-only gate was reverted after user feedback that
      // a "detailed test report" should show step-level detail on
      // every test by definition).
      //
      // Per-test step cap (`MAX_STEPS_PER_TEST`) is the safety net
      // for pathological runs: a 500-passing-test run × 100 steps
      // each = 50,000 step rows ≈ 7MB serialized, dangerous against
      // Mongo's 16MB snapshot doc limit. Capping at 100/test keeps
      // a 500-test run under ~1MB of step data. Beyond-cap steps
      // are silently truncated (no marker in the view model
      // today — would need a shape change with a version bump).
      // `?.` defends against vitest fixtures that omit the field.
      ...(t.steps?.length
        ? { steps: t.steps.slice(0, MAX_STEPS_PER_TEST) }
        : {}),
      // Captured console/network events for this test,
      // capped to keep the snapshot bounded. Spread conditionally so a
      // test with no events doesn't carry empty arrays on the wire.
      ...issueFieldsFor(t.testId),
      // Deep-link to this test in the wrapped Playwright report —
      // the existing iframe page accepts the standard PW
      // `#?testId=…` anchor pattern and auto-expands the test
      // detail view on load.
      liveReportUrl: `${liveViewUrl}#?testId=${encodeURIComponent(t.testId)}`,
    }

    const section = sectionByKey.get(t.testFile ?? null)
    if (!section) {
      // Invariant: `sectionByKey` was built from the same
      // `detail.tests` array, so every test's file key MUST have
      // a section. Throwing rather than `?.`-dropping the test
      // means a future refactor that breaks this invariant fails
      // loudly at the next test-run rather than silently
      // omitting tests from PDFs.
      throw new Error(
        `Invariant violation: no file section for testFile=${
          t.testFile ?? '<null>'
        } (testId=${t.testId})`,
      )
    }
    section.tests.push(dtr)
  }

  return {
    definition: DETAILED_TEST_RESULTS_REPORT,
    generatedAt: now.toISOString(),
    timeZone: opts.timeZone,
    context: {
      appName,
      variantName,
      suiteName,
      runId,
      runType: detail.runType,
      status: run.status,
      startedAt: run.startedAt.toISOString(),
      completedAt: run.completedAt ? run.completedAt.toISOString() : null,
      durationMs: typeof run.duration === 'number' ? run.duration : null,
      tags: tagsFromRun(run.tags),
    },
    summary: {
      total: run.summary?.total ?? 0,
      passed: run.summary?.passed ?? 0,
      failed: run.summary?.failed ?? 0,
      skipped: run.summary?.skipped ?? 0,
    },
    files: sections,
    liveViewUrl,
  }
}

/** Coerce the run's tag field (Mongoose Map OR lean plain object OR
 * undefined) into a plain `Record<string, string>` for serialization.
 * Duplicated from `runDetail.ts` — when a third consumer wants this,
 * it's worth extracting; for two consumers, the 10-line duplication
 * is cheaper than the indirection. */
function tagsFromRun(tags: unknown): Record<string, string> {
  if (!tags) return {}
  if (tags instanceof Map) {
    return Object.fromEntries(tags as Map<string, string>)
  }
  if (typeof tags === 'object') {
    return tags as Record<string, string>
  }
  return {}
}
