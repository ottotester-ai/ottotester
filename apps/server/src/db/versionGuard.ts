/**
 * The release version check: an older release refuses to start on a
 * database a newer release has used.
 *
 * Why: startup data updates are not all additive. Some drop collections
 * or remove stored fields, so an older release reading data a newer one
 * has already updated can misread it or quietly break it. A self-hosted
 * install can be moved to any version by hand, so the database itself
 * records the newest release it has confirmed, and an older one stops.
 *
 * How a version gets confirmed ("committed"): a new release only marks
 * itself pending at startup. The update helper confirms it once it has
 * reached the running app, by running `node dist/scripts/version.js commit`
 * inside the container. With no helper (someone ran `docker compose up`
 * by hand, or the helper was interrupted), the server confirms itself
 * after `VERSION_COMMIT_DELAY_MS` of uptime, which is longer than the
 * helper's rollback window. So a rollback inside that window starts the
 * previous release against a database whose committed version is still
 * its own, and nothing refuses it.
 *
 * Only an exact release takes part. `BUILD_VERSION` must be exactly
 * `vX.Y.Z`. A development build, a post-tag description such as
 * `v0.4.0-7-g1a2b`, a prerelease or an unset value is never blocked and
 * never recorded. This is a strict reader of the same value the
 * build-info route shows; that route's reader falls back to `git
 * describe` and `package.json` because its job is to always show
 * something, which is the wrong job here.
 *
 * Lives in `db/` beside the startup data updates it protects. The writes
 * go through the settings record's own helpers in `db/models/AppSettings`.
 * Reading and comparing release numbers lives in `releaseVersion.ts`,
 * which loads no model, and is re-exported here.
 */
import {
  getAppSettings,
  markPendingVersion,
  clearPendingVersion,
  commitPendingVersionRecord,
} from './models/AppSettings.js'
import { compareReleases, parseRelease, runningRelease } from './releaseVersion.js'

export { compareReleases, parseRelease, runningRelease }

/** How long a release must stay up before it confirms itself. Longer than
 * the update helper's five-minute rollback window. */
export const VERSION_COMMIT_DELAY_MS = 15 * 60 * 1000

/** Thrown when the running release is older than the database's
 * committed one. Its message is what the operator reads in the log. */
export class DataTooNewError extends Error {
  constructor(readonly running: string, readonly committed: string) {
    super(
      `This database has been used by OttoTester ${committed}, and this is ${running}. ` +
      `An older version could misread data a newer one has updated, so it will not start. ` +
      `Run ${committed} or later.`,
    )
    this.name = 'DataTooNewError'
  }
}

export type StartupVersionOutcome =
  | { kind: 'not-a-release' }
  | { kind: 'committed'; version: string }
  | { kind: 'pending'; version: string }

/**
 * Run once at startup, after the database connects and before any startup
 * data update. Refuses an older release with {@link DataTooNewError}.
 * Otherwise it clears a pending mark left by a different release (a
 * rollback, or an update that never finished), and marks this release
 * pending when the database has not committed it yet.
 */
export async function checkVersionAtStartup(
  running: string | null = runningRelease(),
): Promise<StartupVersionOutcome> {
  if (!running) return { kind: 'not-a-release' }
  const settings = await getAppSettings()
  const committed = parseRelease(settings.committedVersion)
  const pending = settings.pendingVersion

  if (committed && compareReleases(running, committed) < 0) {
    throw new DataTooNewError(running, committed)
  }
  if (pending && pending !== running) await clearPendingVersion(pending)

  if (committed && compareReleases(running, committed) === 0) {
    return { kind: 'committed', version: running }
  }
  if (pending !== running) await markPendingVersion(running)
  return { kind: 'pending', version: running }
}

export type CommitOutcome = 'committed' | 'already-committed' | 'not-pending' | 'not-a-release'

/**
 * Confirms the running release, but only while the pending mark names it.
 * A rolled-back release can therefore never commit the version it rolled
 * back from: that mark was cleared when it started, and it never names
 * the release that is now running.
 */
export async function commitRunningVersion(
  running: string | null = runningRelease(),
): Promise<CommitOutcome> {
  if (!running) return 'not-a-release'
  if (await commitPendingVersionRecord(running)) return 'committed'
  const settings = await getAppSettings()
  return settings.committedVersion === running ? 'already-committed' : 'not-pending'
}

/** After `delayMs` of uptime, confirms the running release if it is still
 * pending. Returns the timer, or null when this build is not a release.
 * The timer does not keep the process alive. */
export function scheduleVersionCommit(
  running: string | null = runningRelease(),
  delayMs: number = VERSION_COMMIT_DELAY_MS,
  log: (message: string) => void = (m) => console.log(m),
): NodeJS.Timeout | null {
  if (!running) return null
  const timer = setTimeout(() => {
    commitRunningVersion(running)
      .then((outcome) => {
        if (outcome === 'committed') log(`[version] ${running} confirmed after ${Math.round(delayMs / 60000)} minutes up.`)
      })
      .catch((err) => log(`[version] could not confirm ${running}: ${err instanceof Error ? err.message : String(err)}`))
  }, delayMs)
  timer.unref()
  return timer
}
