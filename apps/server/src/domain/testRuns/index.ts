/**
 * `domain/testRuns/` — owns the TestRun + TestRunLog entities end-to-end.
 *
 * Public surface:
 *
 *   • `runRepository` — the only module in the codebase that imports the
 *     `TestRun` Mongoose model directly. Callers should
 *     `import * as runRepo from '@server/domain/testRuns/runRepository.js'`
 *     (mirrors the `domain/testSuites/suiteRepository.js` and
 *     `domain/testScripts/scriptRepository.js` conventions) so `vi.mock`
 *     can intercept on the exact module path.
 *   • `runLogRepository` — the only module that imports the `TestRunLog`
 *     model. Exposes the `testRunLogRepo` singleton previously exported
 *     from `application/pipeline/testRunLogRepository.ts` (relocated
 *     here — its old location was a misnomer; logs are a true
 *     persistence concern, not pipeline orchestration).
 *
 * Layering rule: nothing else imports `TestRun` or `TestRunLog` from
 * `db/models/`. `RunPhase` is exported as a TYPE re-export from
 * `runRepository` so type-only consumers (e.g. checkpoint handlers
 * mapping their `Phase` enum to the persisted shape) don't need to
 * reach into the model file.
 */

export type {
  ITestRun,
  ITestResult,
  RunPhase,
  RunAuthProjection,
  RunArtifactsLookupProjection,
  RunIdProjection,
  CreateTestRunInput,
} from './runRepository.js'

export type { LogLevel, TestRunLogRow } from './runLogRepository.js'
