import mongoose from 'mongoose'
import { Hint } from './models/Hint.js'
import { TestExecution } from './models/TestExecution.js'
import { RunExecutionSummary } from './models/RunExecutionSummary.js'
import { TestRun } from './models/TestRun.js'
import { PrintSnapshot } from './models/PrintSnapshot.js'
import { CandidateTest } from './models/CandidateTest.js'
import { CandidateProposalOutbox } from './models/CandidateProposalOutbox.js'
import { CandidateRetrieval } from './models/CandidateRetrieval.js'
import { SuperadminGrantModel } from './models/SuperadminGrant.js'
import { TestCase } from './models/TestCase.js'
import { SlackChannelRoutingRule } from './models/SlackChannelRoutingRule.js'
import { SlackIntegration } from './models/SlackIntegration.js'
import { TelemetryOutbox } from './models/TelemetryOutbox.js'
import { TelemetryId } from './models/TelemetryId.js'
import { CallChargeLookupOutbox } from './models/CallChargeLookupOutbox.js'
import { OutOfRunSpend } from './models/OutOfRunSpend.js'
import { TestDataSet } from './models/TestDataSet.js'
import { TestCopy } from './models/TestCopy.js'
import { checkVersionAtStartup, runningRelease, type StartupVersionOutcome } from './versionGuard.js'

let isConnected = false

export interface ConnectOptions {
  /** Runs after connecting and before the index sync below. The server's
   * startup passes the release version check here, because the sync can
   * DROP indexes (`syncIndexes` removes any index its schema does not
   * declare): an older release must refuse to start before it removes
   * indexes a newer release created. A throw stops the connect before the
   * sync, and is rethrown as is. */
  beforeIndexSync?: () => Promise<void>
  /** False skips the index sync, for a short command that only reads or
   * writes a record. Default true. */
  syncIndexes?: boolean
}

/** Where the self-hosting page says how to turn the password on, with any
 * helper. Its heading is "If OttoTester won't start: the database has no
 * password"; the two change together. */
export const OWN_DATABASE_PASSWORD_HELP =
  'https://docs.ottotester.ai/your-own-copy/#if-ottotester-wont-start-the-database-has-no-password'

/** Thrown at server startup when a production install's own database lets
 * anyone in, and its release is already confirmed in use. Its message is
 * what the self-hoster reads in the log. */
export class OwnDatabaseOpenError extends Error {
  constructor() {
    super(
      "This install's database has no password, so OttoTester will not start. " +
      `Get the helper for this version and run its start command, which turns the password on: ${OWN_DATABASE_PASSWORD_HELP}`,
    )
    this.name = 'OwnDatabaseOpenError'
  }
}

/**
 * Whether an address is the install's own database, signed in with no
 * password: host `mongo` in any letter case, with any port, path or options,
 * and no password (a user name alone still leaves it open). The update
 * helpers read the same addresses as the install's own (`outside_db` in
 * `scripts/install/ottotester`); keep the two in step. Only the host and
 * whether a password is there are read, never printed.
 */
export function isOpenOwnDatabase(uri: string): boolean {
  const m = /^mongodb:\/\/(?:([^@/?]*)@)?([^/?]*)(?:[/?]|$)/i.exec(uri.trim())
  if (!m) return false
  const [, userinfo, hosts] = m
  if (!/^mongo(?::\d+)?$/i.test(hosts)) return false
  const password = userinfo?.includes(':') ? userinfo.slice(userinfo.indexOf(':') + 1) : ''
  return password === ''
}

/**
 * Whether a production server may start on the databases it was given:
 * `refuse` when either one is the install's own and has no password and
 * the running release is confirmed in use, `warn` for the same before
 * then, `quiet` otherwise. The installers always set a password; a database
 * without one is an install started by hand, or one whose second update
 * after passwords came in never ran.
 *
 * The refusal waits until the release is confirmed (`release` is
 * `checkVersionAtStartup`'s outcome). An install updated by the helper from
 * before passwords starts the new release with none, and that old helper
 * rolls the update back if the release doesn't come up. It puts the new
 * helper, which adds the password, in place only after that start. So a
 * release's first start (`pending`) only warns; refusing then would leave
 * such an install on its old release for good. A build that isn't an exact
 * release only warns too, since it is never confirmed.
 *
 * The development setup's database has no password on purpose. A database
 * outside the install is its owner's business. Only the host is read from
 * an address, never printed. Called by the server's startup, not by
 * `connectDB`, so a short command such as the helper's `version.js commit`
 * still runs on the same connection.
 */
export function ownDatabasePasswordCheck(
  release: StartupVersionOutcome['kind'],
  env: NodeJS.ProcessEnv = process.env,
): 'refuse' | 'warn' | 'quiet' {
  if (env.NODE_ENV !== 'production') return 'quiet'
  const open = [databaseUri(env), analyticsDatabaseUri(env)].some(isOpenOwnDatabase)
  if (!open) return 'quiet'
  return release === 'committed' ? 'refuse' : 'warn'
}

/** The warning a server gives while it still starts on an open database. */
export const OWN_DATABASE_OPEN_WARNING =
  "[db] This install's database has no password. Run ./ottotester update (or .\\ottotester.ps1 update) once more to add one. " +
  `Once this version is confirmed, OttoTester won't start without it: ${OWN_DATABASE_PASSWORD_HELP}`

/**
 * The server's checks between connecting and the index sync, passed to
 * `connectDB` as `beforeIndexSync`: the release version check, then the
 * password check, which needs that check's answer. Throws
 * `DataTooNewError` or {@link OwnDatabaseOpenError} to stop the start
 * before the index sync and before the web server listens.
 */
export async function checkDatabaseAtStartup(
  running: string | null = runningRelease(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<StartupVersionOutcome> {
  const outcome = await checkVersionAtStartup(running)
  console.log(
    outcome.kind === 'pending'
      ? `[version] ${outcome.version} started; it is confirmed once the update finishes.`
      : outcome.kind === 'committed'
        ? `[version] ${outcome.version}, already confirmed for this database.`
        : '[version] this build is not a release, so the version check is skipped.',
  )
  const password = ownDatabasePasswordCheck(outcome.kind, env)
  if (password === 'refuse') throw new OwnDatabaseOpenError()
  if (password === 'warn') console.warn(OWN_DATABASE_OPEN_WARNING)
  return outcome
}

/** The main database's address, as `connectDB` reads it. */
function databaseUri(env: NodeJS.ProcessEnv = process.env): string {
  return env.MONGODB_URI || 'mongodb://localhost:27017/ottotester'
}

/** The analytics database's address, as the analytics connection reads it
 * (`db/biConnection.ts`). */
function analyticsDatabaseUri(env: NodeJS.ProcessEnv): string {
  return env.MONGODB_BI_URI || 'mongodb://localhost:27017/ottotester_bi'
}

export async function connectDB(options: ConnectOptions = {}): Promise<void> {
  if (isConnected) return

  const uri = databaseUri()

  try {
    await mongoose.connect(uri)
    isConnected = true
    console.log('Connected to MongoDB')
  } catch (error) {
    console.error('MongoDB connection error:', error)
    throw error
  }

  if (options.beforeIndexSync) await options.beforeIndexSync()
  if (options.syncIndexes === false) return

  try {

    // Ensure compound indexes materialize regardless of Mongoose
    // `autoIndex` setting (production deployments commonly disable
    // `autoIndex` to avoid background builds on startup). Each call
    // is idempotent — no-op when the index already matches the schema.
    // Awaited so creation errors surface at startup rather than later
    // as opaque query-time slow paths.
    //
    // - `Hint.syncIndexes()`: compound `$text` index for hybrid
    //   retrieval. Without it, hint fetches silently degrade to
    //   dense-only with a warn per query.
    // - `TestExecution.syncIndexes()` / `RunExecutionSummary.syncIndexes()`:
    //   dashboard trend and per-test history indexes for the
    //   AUT regression view. Without them, dashboard reads scan the
    //   entire collection — fine in dev, painful in production.
    //   It also drops the older unique index on a result's run and name,
    //   now that a result is unique on its run, spec file and name.
    // - `TestRun.syncIndexes()`: the `{ variantId, 'tags.release' }`
    //   tag-scoped index the run-comparison query relies on, plus the
    //   pre-existing applicationId / variantId indexes.
    // - `PrintSnapshot.syncIndexes()`: the TTL index on
    //   `expiresAt` that cleans up ephemeral PDF-render view-model
    //   snapshots. Skips docs without the field — the persisted-
    //   snapshot mode for future audit-evidence use.
    // - `CandidateTest.syncIndexes()`: compound
    //   `$text` index on `name` + `description` for the lexical leg
    //   of RRF retrieval. Without it, candidate-test retrieval would
    //   silently degrade to dense-only (same failure mode as `Hint`).
    // - `CandidateProposalOutbox.syncIndexes()`: the
    //   partial dedup index `(applicationId, referenceDocId, status)`
    //   that prevents a double-upload / racing-enqueue from queueing
    //   the proposer twice for the same doc, plus the 7-day TTL.
    await Hint.syncIndexes()
    await TestExecution.syncIndexes()
    await RunExecutionSummary.syncIndexes()
    await TestRun.syncIndexes()
    await PrintSnapshot.syncIndexes()
    await CandidateTest.syncIndexes()
    await CandidateProposalOutbox.syncIndexes()
    // - `CandidateRetrieval.syncIndexes()`: the
    //   primary analytics scope index `(applicationId, createdAt -1)`
    //   for tuning queries + the 90-day TTL on `createdAt`.
    await CandidateRetrieval.syncIndexes()
    // - `SuperadminGrantModel.syncIndexes()`: the
    //   `unique({ userId: 1 })` index is load-bearing — without it,
    //   concurrent grant-create writes from two superadmins racing
    //   could leave two grant rows for the same user, and the 409
    //   duplicate-key path in the route handler would silently never
    //   fire.
    await SuperadminGrantModel.syncIndexes()
    // - `TestCase.syncIndexes()`: builds the model's compound
    //   indexes even where `autoIndex` is off — the case-INSENSITIVE
    //   `(variantId, type='fixture', role)` lookup index that keeps the
    //   fixture-plan role join case-safe, plus the unique Provides-label
    //   `(variantId, stateId)` index. Because the sync drops what the schema
    //   no longer declares, it also removes the older setup-step-only
    //   `(variantId, type='fixture', stateId)` index before building the
    //   one that replaced it. The role index is
    //   NON-unique by design: a state fixture may share a role with the
    //   sign-in fixture, and a partial-unique form can't exclude state
    //   fixtures (`$exists:false` is disallowed in partial filters), so
    //   auth-fixture role uniqueness is enforced at the application layer
    //   instead. No data migration ships with it — a fresh/dev DB
    //   simply builds the indexes.
    await TestCase.syncIndexes()
    // - `SlackChannelRoutingRule.syncIndexes()`: the unique
    //   `(integrationId, applicationId, variantId)` index. Same reasoning as
    //   `SuperadminGrantModel` above — the route layer turns the 11000 into a
    //   409 to stop a customer stacking two rows for one (channel, app,
    //   variant) pair, and without the index that duplicate-key error never
    //   fires, so the guard silently does nothing. Found because the index
    //   race made the integration test flaky; the same hole is in the running
    //   server, just with a shorter window.
    await SlackChannelRoutingRule.syncIndexes()
    // - `SlackIntegration.syncIndexes()`: the unique
    //   `(slackInstallId, channelId)` index that `ensureForChannel` depends on
    //   by construction — it finds, then creates, then catches the 11000 and
    //   re-reads the winner. With no index there is no collision to catch, so
    //   two concurrent dispatches to the same channel each create a row
    //   instead of one returning the other's.
    await SlackIntegration.syncIndexes()
    // - `TelemetryOutbox.syncIndexes()`: the run dedup index was renamed
    //   when it was limited to rows with a run, because Mongo cannot change
    //   an index's filter in place. Creating indexes alone would leave the
    //   old one, and proposal rows, which have no run, would collide on it.
    await TelemetryOutbox.syncIndexes()
    // - `TelemetryId.syncIndexes()`: the unique (kind, own id) index is what
    //   makes two collections of one run agree on one random id. Without it
    //   each would make its own, and the receiver would take them as two
    //   runs. Also its 90-day expiry index.
    await TelemetryId.syncIndexes()
    // - `CallChargeLookupOutbox.syncIndexes()`: the unique call-id index
    //   is what stops one call being looked up, and its charge added to
    //   the organization's spend, twice. Also its 30-day expiry index.
    await CallChargeLookupOutbox.syncIndexes()
    // - `OutOfRunSpend.syncIndexes()`: the unique late-charge call-id index
    //   is what stops a retried lookup appending a second ledger row for
    //   one call, which a recompute would then count twice.
    await OutOfRunSpend.syncIndexes()
    // - `TestDataSet.syncIndexes()`: the unique (variant, original set)
    //   index on imported copies. An import finds, then creates, then
    //   catches the 11000 and reads the winner's copy, so without the index
    //   two imports at once would each copy the same set.
    await TestDataSet.syncIndexes()
    // - `TestCopy.syncIndexes()`: the unique index that lets one copy or
    //   Undo at a time hold a variant, and the 30-day expiry of finished
    //   copy records. Without the first, two copies into one variant both
    //   write; without the second, Undo is offered forever. It also drops
    //   an expiry index on `createdAt` that would delete a record still
    //   needed to put a variant back.
    await TestCopy.syncIndexes()
  } catch (error) {
    console.error('MongoDB index sync error:', error)
    throw error
  }
}

export async function disconnectDB(): Promise<void> {
  if (!isConnected) return

  await mongoose.disconnect()
  isConnected = false
  console.log('Disconnected from MongoDB')
}
