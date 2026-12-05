/**
 * Workspace tenancy infrastructure — single source of truth for the
 * scoped-id field and the model registry.
 *
 * Every workspace-scoped Mongoose model imports `WORKSPACE_ID_FIELD`
 * for its schema. The boot migration and the workspaces router both
 * iterate `getWorkspaceScopedModels()` to do their work.
 *
 * The Express auth+tenancy middleware (`requireWorkspaceMember`) lives
 * in `infrastructure/auth/middleware.ts` — it does session resolution and
 * membership checks on top of the workspace lookup, so it sits next
 * to the rest of the auth surface rather than here.
 *
 * If you add a new workspace-scoped model, register it here AND nowhere
 * else. The migration, the cascade-delete in the workspaces router,
 * and any future workspace-aware tooling pick it up automatically.
 */
import type { Model } from 'mongoose'

/** Schema field used by every workspace-scoped model. Spread or
 * directly assigned into the model's Schema definition:
 *
 *   const ApplicationSchema = new Schema({
 *     workspaceId: WORKSPACE_ID_FIELD,
 *     ...
 *   })
 *
 * `required: true` is enforced from line 1 — the boot migration
 * backfills any pre-existing docs before routes serve traffic, so
 * there is no transitional optional state. */
export const WORKSPACE_ID_FIELD = {
  type: String,
  required: true,
  index: true,
  ref: 'Workspace',
  // Set once, never moved: an update that names `workspaceId` leaves it
  // as it was, so no request can carry a record into another workspace.
  // The only writer allowed past this is the startup backfill, which
  // fills a missing id with `overwriteImmutable` (db/migrations/
  // defaultWorkspace.ts) and never touches one that is set.
  immutable: true,
} as const

/** The first top-level key that is not a plain field name: a Mongo
 * operator (`$set`) or a dotted path (`config.token`). Either one would
 * let a request body write past the field checks a caller ran, so every
 * plain create and update of a workspace-scoped model refuses them. Null
 * when every key is plain. */
export function firstNonFieldKey(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null
  return Object.keys(body).find((k) => k.startsWith('$') || k.includes('.')) ?? null
}

/** Thrown by a plain create or update when handed an operator or a dotted
 * path. Routes check first and answer 400; this is the layer underneath,
 * for any caller that didn't. */
export class NonFieldKeyError extends Error {
  constructor(readonly key: string) {
    super(`not a field name: ${key}`)
    this.name = 'NonFieldKeyError'
  }
}

/** Throw `NonFieldKeyError` for a body with an operator or dotted key. */
export function assertPlainFields(body: unknown): void {
  const key = firstNonFieldKey(body)
  if (key) throw new NonFieldKeyError(key)
}

/** What a route says when it refuses such a body. */
export const NON_FIELD_KEY_MESSAGE = "That request can't be saved: send field names only."

/** Registry of every workspace-scoped Mongoose model. Imported by the
 * migration (to backfill) and by the workspaces router (to count
 * children for non-empty refusal and to cascade on force-delete).
 *
 * Populated lazily via getter to avoid circular imports — the model
 * files import from this module, so we can't import them at top level.
 * Call `getWorkspaceScopedModels()` instead of accessing a constant.
 *
 * `SystemFixture` is intentionally absent — it's global. */
let scopedModelsCache: Array<Model<any>> | null = null

export async function getWorkspaceScopedModels(): Promise<Array<Model<any>>> {
  if (scopedModelsCache) return scopedModelsCache
  const [
    { Application },
    { Variant },
    { TestData },
    { TestPlan },
    { TestCase },
    { TestScript },
    { TestSuite },
    { TestRun },
    { TestRunLog },
    { RunTemplate },
    { ScheduledRun },
    { Hint },
    { TestExecution },
    { RunExecutionSummary },
    { CiIntegration },
    { WebhookOutbox },
    { CandidateTest },
    { CandidateProposalOutbox },
    { CandidateRetrieval },
    { SlackInstall },
    { SlackIntegration },
    { SlackChannelRoutingRule },
    { SlackOutbox },
    { SlackThreadCursor },
    { TriggerRule },
    { TestDataSet },
    { DataBinding },
    { IssueTrackerConnection },
    { ExternalIssueProposalOutbox },
    { CallChargeLookupOutbox },
    { MailboxConnection },
    { TestCopy },
    { ReferenceDocFile },
  ] = await Promise.all([
    import('./models/Application.js'),
    import('./models/Variant.js'),
    import('./models/TestData.js'),
    import('./models/TestPlan.js'),
    import('./models/TestCase.js'),
    import('./models/TestScript.js'),
    import('./models/TestSuite.js'),
    import('./models/TestRun.js'),
    import('./models/TestRunLog.js'),
    // RunTemplate replaces the former ReplayTemplate in the
    // workspace cascade registry. The new discriminator model covers
    // replay, generation, and resume templates in a single collection
    // (`runtemplates`) so one `deleteMany({ workspaceId })` clears all
    // three kinds on workspace hard-delete.
    import('./models/RunTemplate.js'),
    import('./models/ScheduledRun.js'),
    import('./models/Hint.js'),
    import('./models/TestExecution.js'),
    import('./models/RunExecutionSummary.js'),
    import('./models/CiIntegration.js'),
    import('./models/WebhookOutbox.js'),
    import('./models/CandidateTest.js'),
    import('./models/CandidateProposalOutbox.js'),
    import('./models/CandidateRetrieval.js'),
    import('./models/SlackInstall.js'),
    import('./models/SlackIntegration.js'),
    import('./models/SlackChannelRoutingRule.js'),
    import('./models/SlackOutbox.js'),
    import('./models/SlackThreadCursor.js'),
    // TriggerRule — the CI provider
    // trigger binding between a repo event and a RunTemplate. Discriminator-
    // based (one `triggerrules` collection, per-provider sub-schemas).
    // Workspace-scoped so a workspace hard-delete cleans them up.
    import('./models/TriggerRule.js'),
    // Test Data unification. TestDataSet is the
    // unified matrix that replaces the four-mode Shared Data Set;
    // DataBinding carries the per-script execution config (mapper,
    // iteration, consumption). Both workspace-scoped so a
    // workspace hard-delete cleans them up alongside the rest of
    // the workspace's data.
    import('./models/TestDataSet.js'),
    import('./models/DataBinding.js'),
    // Inbound issue-tracker connection — the
    // workspace-level credential store apps bind to for requirement/
    // defect import. Workspace-scoped so a workspace hard-delete cleans
    // it up alongside the rest.
    import('./models/IssueTrackerConnection.js'),
    // Inbound issue-ingest outbox — the async job queue +
    // the retained imported-issue population coverage counts. Workspace-
    // scoped so a workspace hard-delete cleans it up alongside the rest.
    import('./models/ExternalIssueProposalOutbox.js'),
    // Late-charge lookups. Workspace-scoped so a workspace hard-delete
    // removes queued lookups and the run and organization ids they carry.
    import('./models/CallChargeLookupOutbox.js'),
    // The workspace's test mailbox. Workspace-scoped so a workspace
    // hard-delete removes it and its saved password.
    import('./models/MailboxConnection.js'),
    // The record a copy of tests between variants keeps, so it can be
    // undone. Workspace-scoped for cascade-delete; a TTL index caps it.
    import('./models/TestCopy.js'),
    // The saved files of a reference document of existing tests.
    // Workspace-scoped for cascade-delete.
    import('./models/ReferenceDocFile.js'),
  ])
  scopedModelsCache = [
    Application, Variant, TestData, TestPlan, TestCase, TestScript,
    TestSuite, TestRun, TestRunLog, RunTemplate, ScheduledRun, Hint,
    // AUT regression dashboard data plane — workspace-scoped so
    // cascade-delete cleans them up alongside the rest of the
    // workspace's data.
    TestExecution, RunExecutionSummary,
    // CI/CD integration data plane — both the
    // integration record (HMAC secret + callback config) and the
    // webhook outbox rows that target it are workspace-scoped, so
    // a workspace hard-delete cleans them up alongside the rest.
    CiIntegration, WebhookOutbox,
    // Reference-doc derived candidate test cases +
    // the proposer-job outbox that feeds them. Both workspace-scoped
    // for cascade-on-delete; the candidates collection is also
    // app-scoped via its own (applicationId, active) index — the
    // workspace cascade is the outer envelope.
    CandidateTest, CandidateProposalOutbox,
    // Planner RAG-augmentation analytics log. One
    // row per planner kickoff with retrieval scoring + decision
    // metadata. Workspace-scoped so a workspace delete cleans them
    // up; TTL on the row caps growth.
    CandidateRetrieval,
    // Slack notifications integration data plane. The
    // OAuth install record (bot token + Slack team identity) and the
    // per-channel destination rows are both workspace-scoped so a
    // workspace hard-delete cleans them up alongside the rest of the
    // workspace's data. SlackInstall holds the encrypted bot token via
    // the same secretField primitive ciIntegrations uses.
    SlackInstall, SlackIntegration,
    // Per-(channel, app, variant) routing rule rows. Workspace-scoped
    // so workspace hard-delete cleans them up; also cascade-deleted on
    // Application hard-delete and Variant archive via the route-level
    // cascade hooks in the slackChannelRoutingRules repository.
    SlackChannelRoutingRule,
    // Slack delivery outbox + threading cursor. The
    // outbox rides on the generic outbox primitive (same shape the
    // notification + webhook channels use); the cursor records the
    // last delivered message per (channel, app, variant, suiteKey) so
    // related events within the 24h re-thread window post as thread
    // replies. Both are workspace-scoped so a workspace hard-delete
    // cleans them up alongside the rest.
    SlackOutbox, SlackThreadCursor,
    TriggerRule,
    // Test Data unification — TestDataSet (the
    // unified matrix) + DataBinding (per-script execution config).
    // Workspace-scoped for cascade-delete.
    TestDataSet, DataBinding,
    // Inbound issue-tracker connection — the
    // workspace-level credential store for requirement/defect import.
    IssueTrackerConnection,
    // Inbound issue-ingest outbox — the ingest job queue +
    // the retained imported-issue population.
    ExternalIssueProposalOutbox,
    // Late-charge lookups, for cascade-delete.
    CallChargeLookupOutbox,
    // The test mailbox and its saved password, for cascade-delete.
    MailboxConnection,
    // A copy of tests between variants, kept so it can be undone.
    TestCopy,
    // A reference document's saved files, for cascade-delete.
    ReferenceDocFile,
  ]
  return scopedModelsCache
}

