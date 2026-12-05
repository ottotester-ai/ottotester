/**
 * `domain/testSuites/` — owns the TestSuite entity end-to-end.
 *
 * Public surface:
 *
 *   • `suiteRepository` — the only module in the codebase that imports
 *     the `TestSuite` Mongoose model directly. Callers should
 *     `import * as suiteRepo from '@server/domain/testSuites/suiteRepository.js'`
 *     (mirrors the `domain/testScripts/scriptRepository.js` convention)
 *     so `vi.mock` can intercept on the exact module path.
 *   • Cascade hook `pullTestCaseIds(testCaseIds)` — moved here from
 *     `domain/testCases/caseRepository.ts` (where it was
 *     `pullTestCaseIdsFromSuites`). Suite-side
 *     state belongs to the suite module; testCases now reaches through
 *     this repo to enforce the cascade on case deletion.
 *
 * Layering rule: nothing else imports `TestSuite` from `db/models/`. If
 * you need a new query / write shape, add it here first.
 */

export type { ITestSuite, CreateTestSuiteInput } from './suiteRepository.js'
