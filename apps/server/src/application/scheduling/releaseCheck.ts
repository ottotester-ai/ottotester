/**
 * The daily new-release check: is a newer OttoTester release published,
 * and have the global admins been told?
 *
 * Lives beside `modelPricingRefresh.ts` for the same reason: the job file
 * in `jobs/` only registers the schedule, and the Global Admin route reads
 * `describeReleaseStatus` from here without importing a job registration.
 *
 * **What it asks.** The public repository's published GitHub releases,
 * read without signing in (`infrastructure/github/latestRelease`). The
 * request carries nothing about the install. Score sharing does not
 * govern it, because it sends nothing; `RELEASE_CHECK_ENABLED=false` does.
 * The setting is read on every run rather than seeding a paused catalog
 * row, so turning it back on later needs no trip to the Scheduled Jobs
 * screen.
 *
 * **Who is told, and how often.** Each global admin gets one notice per
 * release. The settings record keeps the release being announced and the
 * admins already told, and each admin is added the moment their notice is
 * queued. A restart part-way through therefore tells only the admins left.
 * A stop between queuing one notice and recording it can repeat that one
 * notice; nothing is lost. The bell's own records are not used for this:
 * they expire, and an install left on an old release would be told again.
 */
import { compareReleases, parseRelease, runningRelease } from '@server/db/releaseVersion.js'
import {
  beginReleaseAnnouncement,
  getAppSettings,
  markAdminToldOfRelease,
  recordReleaseCheckFailure,
  recordReleaseCheckSuccess,
  type IReleaseCheck,
} from '@server/db/models/AppSettings.js'
import { fetchLatestRelease } from '@server/infrastructure/github/index.js'
import { notifyEvent } from '@server/application/notifications/index.js'

/** The scheduled job's id. Stable: the catalog row and any operator edits
 * to its schedule are keyed on it. The Global Admin panel's Check for
 * updates button runs this job. */
export const RELEASE_CHECK_JOB_ID = 'releaseCheck'

/** The public repository whose releases an install checks, as
 * `owner/name`. It is the one place this file names it, so pointing the
 * check somewhere else changes this line and nothing more. */
export const PUBLIC_REPOSITORY = 'ottotester-ai/ottotester'

/** A GitHub `owner/name`. The placeholder fails it, because `<` and `>`
 * cannot appear in a GitHub owner, and any real owner passes. Testing the
 * shape, rather than looking for the placeholder text, keeps working after
 * the placeholder is replaced. */
const GITHUB_REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/

/** Whether `repository` names a real GitHub repository yet. */
export function repositoryChosen(repository: string): boolean {
  return GITHUB_REPOSITORY.test(repository)
}

/** Whether `RELEASE_CHECK_ENABLED` leaves the check on. Read the way
 * `TELEMETRY_ENABLED` is, so an operator learns one rule: unset or blank
 * means on, `true` or `1` means on, anything else means off. A typo in
 * the value fails toward off, which here is the direction that asks
 * nothing. Blank counts as unset because a commented line in
 * `.env.example` reaches a hosted container as a bare `KEY=`. Not shared
 * with `resolveTelemetry`, whose near-miss-name handling this does not
 * need. */
export function releaseCheckEnabled(): boolean {
  const raw = process.env.RELEASE_CHECK_ENABLED?.trim().toLowerCase()
  return !raw || raw === 'true' || raw === '1'
}

type Log = (level: 'info' | 'warn' | 'error', msg: string) => void

export type ReleaseCheckOutcome =
  | { status: 'off' }
  | { status: 'not-a-release' }
  | { status: 'not-set-up' }
  | { status: 'failed'; reason: string }
  | { status: 'up-to-date'; latest: string | null }
  | { status: 'newer'; latest: string; adminsTold: number }

/**
 * Runs the check once. Never throws for a GitHub problem: a failed read is
 * recorded for the Global Admin panel and returned, and nobody is told
 * anything. `repository` is for tests.
 */
export async function runReleaseCheck(
  log: Log = () => {},
  opts: { signal?: AbortSignal; repository?: string } = {},
): Promise<ReleaseCheckOutcome> {
  if (!releaseCheckEnabled()) {
    log('info', 'Turned off by RELEASE_CHECK_ENABLED=false, so nothing was asked.')
    return { status: 'off' }
  }
  const running = runningRelease()
  if (!running) {
    log('info', 'This build is not an exact release, so it does not check.')
    return { status: 'not-a-release' }
  }
  const repository = opts.repository ?? PUBLIC_REPOSITORY
  if (!repositoryChosen(repository)) {
    log('info', 'The public repository is not chosen yet, so nothing was asked.')
    return { status: 'not-set-up' }
  }

  const result = await fetchLatestRelease(repository, { signal: opts.signal })
  const at = new Date()
  if (result.kind === 'failed') {
    await recordReleaseCheckFailure(at, result.reason)
    log('warn', `Could not check for a newer release: ${result.reason}`)
    return { status: 'failed', reason: result.reason }
  }

  const latest = result.kind === 'found' ? result.release : null
  await recordReleaseCheckSuccess(at, latest)
  if (!latest || compareReleases(latest.version, running) <= 0) {
    log('info', latest ? `Newest release is ${latest.version}; this is ${running}.` : 'No published release found.')
    return { status: 'up-to-date', latest: latest?.version ?? null }
  }

  const adminsTold = await tellAdmins(latest.version, running)
  log('info', `${latest.version} is out; this is ${running}. Told ${adminsTold} admin(s).`)
  return { status: 'newer', latest: latest.version, adminsTold }
}

/** Sends `release.available` to each global admin not yet told about
 * `version`, recording each as their notice is queued. Returns how many
 * were told this time. */
async function tellAdmins(version: string, running: string): Promise<number> {
  const record = (await getAppSettings()).releaseCheck
  const announced = parseRelease(record?.announcedVersion)
  // Admins already told about a newer release (since withdrawn) need no
  // notice about an older one.
  if (announced && compareReleases(version, announced) < 0) return 0
  const told = new Set(announced === version ? record?.notifiedUserIds ?? [] : [])
  if (announced !== version) await beginReleaseAnnouncement(version)

  let count = 0
  await notifyEvent({
    eventType: 'release.available',
    severity: 'info',
    payload: { version, running },
    skipUserIds: told,
    onRecipientNotified: async (userId) => {
      await markAdminToldOfRelease(version, userId)
      count++
    },
  })
  return count
}

/** What the Global Admin panel's release line shows. */
export type ReleaseLineState =
  /** A published release is newer than the running one. */
  | 'newer'
  /** The last check found nothing newer. */
  | 'current'
  /** Checking is on, and no check has run yet. */
  | 'never-checked'
  /** The last check could not reach GitHub. */
  | 'failed'
  /** `RELEASE_CHECK_ENABLED=false`. */
  | 'off'
  /** The public repository is not chosen yet. */
  | 'not-set-up'
  /** This build is not an exact release, so it does not check. */
  | 'dev'

export interface ReleaseStatus {
  state: ReleaseLineState
  /** The running release, or null for a build that is not one. */
  running: string | null
  /** The newest release the last good check found. */
  latest: { version: string; publishedAt: string | null } | null
  /** When the check last ran, and when it last reached GitHub. */
  checkedAt: string | null
  succeededAt: string | null
  /** Why the last check did not reach GitHub, or null. */
  error: string | null
  /** The scheduled job the panel's Check for updates button runs. */
  jobId: string
}

/**
 * The release line's state, from the settings record and this install's
 * own setup. Computed here rather than in the browser so the panel never
 * has to compare versions itself. A known newer release wins over a failed
 * later check, so one bad day does not hide it. `error` and the two times
 * still come back with it, and the panel shows that the latest check
 * failed.
 */
export function describeReleaseStatus(
  record: IReleaseCheck | undefined,
  install: { enabled: boolean; running: string | null; repository: string } = {
    enabled: releaseCheckEnabled(),
    running: runningRelease(),
    repository: PUBLIC_REPOSITORY,
  },
): ReleaseStatus {
  const latestVersion = parseRelease(record?.latestVersion)
  const latest = latestVersion
    ? { version: latestVersion, publishedAt: record?.latestPublishedAt?.toISOString() ?? null }
    : null
  const status = {
    running: install.running,
    latest,
    checkedAt: record?.checkedAt?.toISOString() ?? null,
    succeededAt: record?.succeededAt?.toISOString() ?? null,
    error: record?.error ?? null,
    jobId: RELEASE_CHECK_JOB_ID,
  }
  const state = ((): ReleaseLineState => {
    if (!install.enabled) return 'off'
    if (!install.running) return 'dev'
    if (!repositoryChosen(install.repository)) return 'not-set-up'
    if (latest && compareReleases(latest.version, install.running) > 0) return 'newer'
    if (!status.checkedAt) return 'never-checked'
    if (status.error) return 'failed'
    return 'current'
  })()
  return { state, ...status }
}
