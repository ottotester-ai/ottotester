/**
 * `domain/testScripts/` — owns the TestScript entity end-to-end.
 *
 * Public surface:
 *
 *   • `scriptRepository` — the only module in the codebase that imports
 *     the `TestScript` Mongoose model directly. Callers should
 *     `import * as testScriptRepo from '@server/domain/testScripts/scriptRepository.js'`
 *     (mirrors the `domain/hints/hintRepository.js` convention) so
 *     `vi.mock` can intercept on the exact module path.
 *   • `ensureProvenanceHeader` / `extractTestCaseIdFromHeader` — the
 *     two-line provenance banner that glues a file on disk to its
 *     TestScript record.
 *   • `serializeTestScript` / `testScriptFilename` — the on-disk shape
 *     of a script in the per-app git canonical mirror.
 *   • `writeSpecFiles` / `specFileFor` / `persistLintFixesToDb` — a run's
 *     spec files: writing saved scripts into a run folder and where each
 *     goes, and the reverse path that persists linter fixes back to Mongo.
 *     Setting up the rest of a run folder is `application/pipeline/runArtifacts.ts`.
 *
 * Layering rule: nothing else imports `TestScript` from `db/models/`.
 * If you need a new query / write shape, add it here first.
 */

export type {
  ITestScript,
  ScriptHealthStatus,
  ExistingScriptRow,
  ScriptNameRow,
  FailingScriptRow,
} from './scriptRepository.js'
export { hashTestScript } from './scriptRepository.js'

export {
  ensureProvenanceHeader,
  extractTestCaseIdFromHeader,
  PROVENANCE_PREFIX,
  PROVENANCE_GUARD_LINE,
  LEGACY_PROVENANCE_PREFIX,
} from './provenanceHeader.js'

export {
  serializeTestScript,
  testScriptFilename,
} from './canonicalSerializer.js'

export {
  writeSpecFiles,
  specFileFor,
  specPathIn,
  writeSpecIn,
  writeSpecAt,
  readSpecAt,
  UnsafeSpecFileError,
  persistLintFixesToDb,
} from './scriptWriter.js'
