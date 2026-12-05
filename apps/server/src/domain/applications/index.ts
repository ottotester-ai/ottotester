/**
 * `domain/applications/` — owns the Application entity end-to-end.
 *
 * Public surface:
 *
 *   • `applicationRepository` — the centralized access point for the
 *     `Application` Mongoose model. Callers should
 *     `import * as applicationRepo from '@server/domain/applications/applicationRepository.js'`
 *     (mirrors the `domain/variants/variantRepository.js` and
 *     `domain/systemFixtures/fixtureRepository.js` conventions) so
 *     `vi.mock` can intercept on the exact module path.
 *
 * Layering rule: three call sites — the CRUD route
 * (`routes/applications.ts`), the schedule dispatcher
 * (`application/scheduling/dispatcher.ts`), and the issue-tracking
 * provider registry (`infrastructure/issueTracking/index.ts`, type-only)
 * — now reach `Application` through this module. Other consumers that
 * still go through the `db/models/index.js` barrel (root `index.ts`,
 * the pipeline orchestrator, the issue reporter, the app-context
 * promoter, the per-app git repo, the test-case cascade) are left as
 * follow-ups and will move through here later.
 *
 * One documented exception: `db/scoped.ts` (the workspace-scoped model
 * registry that builds the workspace cascade) imports `Application`
 * directly via a relative path. That's internal `db/` plumbing — not a
 * domain consumer in the layered-architecture sense.
 *
 * Application is the tenant-level app config: name, description, icon,
 * the canonical app-context fields (`applicationSummary`,
 * `applicationDomain`, `applicationUsageContext`), and the optional
 * `issueTracking` sidecar (provider, repo, token). The `templates` array
 * (generation defaults) was removed — generation templates are
 * now first-class `RunTemplate` documents in the `runtemplates` collection.
 */

export type {
  IApplication,
  IIssueTracking,
  IssueTrackingProvider,
  IAppGitHubBinding,
  IAppSlackBinding,
  AppSlackEventSubscription,
  CreateApplicationInput,
} from './applicationRepository.js'

export { APP_SLACK_EVENT_SUBSCRIPTIONS } from './applicationRepository.js'
