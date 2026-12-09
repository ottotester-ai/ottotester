/**
 * Issue reporter — opens an issue in GitHub for each test case that failed
 * during a replay run.
 *
 * Only runs when: replay mode + createIssueOnFailure=true + the app has a
 * failed-test repository picked. It signs in through the workspace's GitHub
 * Issues connection (App install or personal token), so no app holds a
 * token of its own. The repository is kept as GitHub's numeric id and its
 * current name is looked up here, so a renamed repository keeps working.
 *
 * Dedup: uses a label `ottotester:{testCaseId}` to avoid duplicate issues.
 * Issues filed by older versions carry the earlier `asta:` prefix, so the
 * lookup checks that label too. Without it, an issue already open before
 * an upgrade would be filed a second time.
 */
import { createHash } from 'crypto'
import * as applicationRepo from '@server/domain/applications/applicationRepository.js'
import { resolveWorkspaceConnection } from '@server/application/issueTracking/index.js'
import { getProvider } from '@server/infrastructure/issueTracking/index.js'
import {
  IssueRateLimitedError,
  IssueWriteRefusedError,
  repositoryNameById,
} from '@server/infrastructure/issueTracking/github.js'
import { SignInUnavailableError } from '@server/infrastructure/issueTracking/inbound.js'
import { logRunLine, type RunLog, type RunLogParts } from './runLogLines.js'

const LABEL_PREFIX = 'ottotester:'
const LEGACY_LABEL_PREFIX = 'asta:'

/** What the run log says when the GitHub App can't write issues. The
 * GitHub card shows the same words while the install's issue
 * permission is read-only. */
export const APP_CANNOT_WRITE_ISSUES =
  'The GitHub App needs permission to write issues, so no issue was opened. Approve the new permission on GitHub, from the GitHub card in Workspace Settings.'

interface IssueFailure {
  name: string
  testCaseId?: string
  error?: string
  screenshot?: string
  steps?: { name: string; status: string; error?: string }[]
}

interface IssueReporterParams {
  applicationId: string
  runId: string
  failures: IssueFailure[]
  log?: RunLog
}

export async function reportFailuresToIssueTracker(params: IssueReporterParams): Promise<number> {
  const { applicationId, runId, failures, log } = params
  if (failures.length === 0) return 0
  // Each line is the finish stage's: opening issues for the failed tests.
  const say = (level: 'info' | 'warn', result: RunLogParts['result'], said: string[], test?: string): void => {
    if (log) logRunLine(log, level, { stage: 'finish', result, ...(test ? { test } : {}), said })
  }

  const app = await applicationRepo.findById(applicationId)
  if (!app?.failedTestRepositoryId) {
    say('warn', 'skipped', ["no repository is picked for failed-test issues in this app's settings, so no issue was opened"])
    return 0
  }

  let token: string
  let signIn: 'app' | 'token'
  try {
    const conn = await resolveWorkspaceConnection(String(app.workspaceId), 'github')
    if (!conn?.credentials.token) {
      say('warn', 'skipped', ['this workspace has no GitHub Issues connection, so no issue was opened', 'connect GitHub Issues in Workspace Settings'])
      return 0
    }
    token = conn.credentials.token
    // Missing means the App, the only sign-in before token sign-in existed.
    signIn = conn.signIn === 'token' ? 'token' : 'app'
  } catch (err) {
    // Opening issues is optional: a sign-in that fails here must not fail
    // the run, so it is logged like every other reason no issue opened.
    if (!(err instanceof SignInUnavailableError)) log?.('debug', `Couldn't sign in to GitHub`, String(messageOf(err)))
    say('warn', 'failed', [err instanceof SignInUnavailableError
      ? "the GitHub App isn't installed for this workspace any more, so no issue was opened"
      : "couldn't sign in to GitHub, so no issue was opened"])
    return 0
  }

  const provider = getProvider('github')
  let repo: string | null
  try {
    repo = await repositoryNameById(app.failedTestRepositoryId, token)
  } catch (err) {
    const refused = refusalMessage(err, signIn, 'the picked repository')
    if (!refused) log?.('debug', `Couldn't look up the picked repository`, String(messageOf(err)))
    say('warn', refused ? 'refused' : 'failed', [(refused ?? "couldn't look up the picked repository, so no issue was opened").trim().replace(/\.$/, '')])
    return 0
  }
  if (!repo) {
    say('warn', 'failed', ["the GitHub Issues connection can't see the picked repository any more, so no issue was opened", "pick another one in the app's settings"])
    return 0
  }

  let created = 0
  for (const failure of failures) {
    try {
      const key = failure.testCaseId
        || createHash('sha256').update(failure.name).digest('hex').slice(0, 12)
      const label = `${LABEL_PREFIX}${key}`

      // Dedup: skip if an open issue already exists for this test case,
      // under the current label or the one older versions wrote.
      const existing = await provider.findOpenIssue(repo, token, label)
        ?? await provider.findOpenIssue(repo, token, `${LEGACY_LABEL_PREFIX}${key}`)
      if (existing) {
        say('info', 'skipped', [`an issue is already open: ${existing.url}`], failure.name)
        continue
      }

      const title = `Test failure: ${failure.name}`
      const body = buildIssueBody(failure, runId)

      const result = await provider.createIssue(repo, token, title, body, [label, 'ottotester', 'test-failure'])
      say('info', 'done', [`opened an issue: ${result.url}`], failure.name)
      created++
    } catch (err) {
      const refusal = refusalMessage(err, signIn, repo)
      if (refusal) {
        // A refusal or a rate limit applies to every remaining failure
        // too, so say it once and stop.
        say('warn', err instanceof IssueRateLimitedError ? 'limit' : 'refused', [refusal.trim().replace(/\.$/, '')])
        break
      }
      log?.('debug', `Failed to create issue for "${failure.name}"`, String(messageOf(err)))
      say('warn', 'failed', ["couldn't open an issue for it"], failure.name)
    }
  }

  return created
}

/** The plain message for a refusal or a rate limit, or null for any other
 * error. A refusal names what was refused: the App's permission, or the
 * connection's token for this repository. */
function refusalMessage(err: unknown, signIn: 'app' | 'token', repo: string): string | null {
  if (err instanceof IssueRateLimitedError) {
    return 'GitHub asked OttoTester to slow down, so no issue was opened. The next failed run tries again.'
  }
  if (err instanceof IssueWriteRefusedError) {
    return signIn === 'app'
      ? APP_CANNOT_WRITE_ISSUES
      : `The GitHub Issues connection's token can't write issues in ${repo}, so no issue was opened. Update the token on the GitHub card in Workspace Settings.`
  }
  return null
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function buildIssueBody(failure: IssueFailure, runId: string): string {
  const lines: string[] = [
    `## Test Failure`,
    '',
    `**Test case:** ${failure.name}`,
    `**Run ID:** \`${runId}\``,
  ]

  // Steps — up to and including the first failure
  if (failure.steps?.length) {
    const failIdx = failure.steps.findIndex(s => s.status === 'failed')
    const stepsToShow = failIdx >= 0 ? failure.steps.slice(0, failIdx + 1) : failure.steps
    lines.push('', '### Steps')
    lines.push('| # | Step | Status | Error |', '|---|---|---|---|')
    for (let i = 0; i < stepsToShow.length; i++) {
      const s = stepsToShow[i]
      const icon = s.status === 'passed' ? '✅' : '❌'
      const err = s.error ? s.error.split('\n')[0].slice(0, 120) : ''
      lines.push(`| ${i + 1} | ${s.name} | ${icon} | ${err} |`)
    }
  }

  // Error details
  lines.push('', '### Error', '```', failure.error || 'No error details available', '```')

  // Links to OttoTester (localhost — clickable during local demos)
  const port = process.env.EXTERNAL_PORT || process.env.PORT || '3001'
  const reportUrl = `http://localhost:${port}/api/runs/${runId}/report/index.html`
  lines.push('', `### Report`, `[View full run report](${reportUrl})`)

  if (failure.screenshot) {
    const screenshotUrl = `http://localhost:${port}${failure.screenshot}`
    lines.push(`[View screenshot](${screenshotUrl})`)
  }

  lines.push('', '_Created by OttoTester_')
  return lines.join('\n')
}
