/**
 * `domain/systemFixtures/` — owns the SystemFixture entity end-to-end.
 *
 * Public surface:
 *
 *   • `fixtureRepository` — the only module in the codebase that imports
 *     the `SystemFixture` Mongoose model directly. Callers should
 *     `import * as fixtureRepo from '@server/domain/systemFixtures/fixtureRepository.js'`
 *     (mirrors the `domain/testRuns/runRepository.js` and
 *     `domain/testSuites/suiteRepository.js` conventions) so `vi.mock`
 *     can intercept on the exact module path.
 *
 * Layering rule: nothing else imports `SystemFixture` from `db/models/`.
 * Type consumers (`ILockoutSignals` for the code-side library types,
 * `ISystemFixture` for any future projection shape) re-export from
 * here so type-only callers don't need to reach into the model file
 * either.
 *
 * The runtime cache pattern: `application/fixtures/library/` is the
 * source of truth for the catalog; `application/fixtures/seed.ts`
 * reconciles Mongo with code on every server start via the upsert +
 * orphan-pass helpers exposed here. Every other consumer is a read.
 */

export type {
  ISystemFixture,
  ILockoutSignals,
  FixtureSeedPreCheckProjection,
  FixtureIdProjection,
  FixtureCatalogRow,
  FixtureNameVersionRow,
  FixtureUrlPatternsRow,
  UpsertFixtureInput,
} from './fixtureRepository.js'
