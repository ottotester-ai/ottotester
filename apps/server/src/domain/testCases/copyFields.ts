/**
 * The test fields a copy leaves out, as one list.
 *
 * A copy of tests between variants (`planCopy.ts`) carries every field of
 * a test except these. Export Tests writes each test's file by the same
 * rule, so the two read this one list and can't disagree about what
 * "everything" means.
 *
 * Its own file, with no imports, because the git mirror reads it too: the
 * test file writer lives in `infrastructure/git/`, and `planCopy.ts`
 * imports the test repository, which imports the git mirror. Reading the
 * list from `planCopy.ts` would make that a loop, and a list read while
 * the loop is still loading is not there yet.
 */

/** Rewritten per copy: these identify the row or its place in the tree. */
export const IDENTITY_FIELDS = ['_id', 'planId', 'variantId', 'applicationId', 'createdAt', 'updatedAt', '__v'] as const

/** Dropped per copy: these describe what happened to the SOURCE row, and a
 * fresh copy has no history of its own. That covers whether and when its
 * script was written, a block or failed generation on the source, and the
 * healer's marks about the source's runs. */
export const RUN_STATE_FIELDS = [
  'scriptId', 'testScriptId', 'healingHistory', 'lastRunId', 'lastResult',
  'writtenAt', 'blockedReason', 'blockedAt', 'blockedKind',
  'generationAttempts', 'lastGenerationAttemptAt', 'lastGenerationRunId',
  'wasConsumed', 'wasConsumedDiagnosis', 'wasConsumedFlaggedAt',
] as const

/** Dropped per copy: these point at something saved on the SOURCE variant.
 * `loginId` names the source variant's login; the copy is linked to the
 * target variant's own login by its role. `candidateTestId` names a
 * suggestion on the source variant, and coverage reads it, so a copy
 * carrying it would count toward another variant's suggestions.
 * `chosenDataSetId` names one of the source variant's Test Data Sets,
 * which the target variant can't use; a copied test's data link is
 * pointed at the target's own copy instead. */
export const SOURCE_VARIANT_LINKS = ['loginId', 'candidateTestId', 'chosenDataSetId'] as const

/** Every field a copy leaves out or rewrites. */
export const COPY_LEAVES_OUT: readonly string[] = [...IDENTITY_FIELDS, ...RUN_STATE_FIELDS, ...SOURCE_VARIANT_LINKS]
