/**
 * canonicalSerializer — TestScript-side of the per-app git repo's canonical
 * mirror. Owns the on-disk shape of a serialized TestScript (`*.spec.ts`
 * under `tests/_cases/<variantId>/`).
 *
 * Lives under `domain/testScripts/` (not `infrastructure/git/`) because
 * the script-content shape is a TestScript concern; the actual git plumbing
 * (worktree, branch, commit, gitClient) stays in `infrastructure/git/`.
 *
 * The TestCase canonical-path derivation (`canonicalRelpath`) and the
 * TestCase YAML serializer (`serializeTestCase`) deliberately stay in
 * `infrastructure/git/serializers.ts` for now — they'll move into a
 * `domain/testCases/` module when that consolidation happens.
 *
 * The emitted format is deliberately small and stable: it's committed
 * verbatim, so subtle shape changes show up as noisy diffs across every
 * subsequent run.
 */
import type { ITestScript } from './scriptRepository.js'
import { testCaseFileBase } from '@server/infrastructure/git/canonicalNames.js'

/** A test script's on-disk content is just its `scriptCode` — the code is
 * already a self-contained Playwright spec. The wrapper exists so the
 * caller doesn't reach into the model from the repo plumbing. */
export function serializeTestScript(script: Pick<ITestScript, 'scriptCode'>): string {
  const code = script.scriptCode ?? ''
  return code.endsWith('\n') ? code : code + '\n'
}

/** @deprecated use `canonicalRelpath(tc, 'spec')` from
 * `infrastructure/git/serializers`. The single-argument legacy form
 * (name-only) is preserved for callers that don't have the full
 * TestCase row in scope. */
export function testScriptFilename(name: string): string {
  const base = testCaseFileBase(name)
  const usable = base && base !== 'unnamed' ? base : 'test'
  return `${usable}.spec.ts`
}
