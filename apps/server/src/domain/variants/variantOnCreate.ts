/**
 * variantOnCreate — side-effects that run AFTER a Variant is successfully
 * created.
 *
 * Today: auto-creates three default RunTemplate documents (one per kind)
 * bound to the new variant. Each carries `isDefault: true` so the UI
 * can badge them and the trigger path can auto-select them, and
 * `pool: 'manual'` — these three ARE the manual pool, one per
 * kind, and are what the Run, Resume and Explore buttons open.
 *
 * Why here (domain/variants/) instead of a new module?
 *   Per CLAUDE.md: "New modules are rare; extending existing ones is the
 *   default." The auto-creation concern is a post-create cascade for the
 *   Variant entity — it belongs next to the variant repository, not in a
 *   new sibling folder. The cascade call is pure domain logic (write three
 *   RunTemplate rows bound to this variant) with no HTTP dependency.
 *
 * Caller: `routes/variants.ts` POST handler, immediately after
 * `variantRepo.create` resolves. Best-effort: failures are logged but do
 * not tank the variant creation response (the variant is already committed;
 * re-creation can be triggered manually or by a future boot-time backfill).
 *
 * Architecture note: all three kinds (replay / generation / resume)
 * live in ONE `domain/runTemplates/` module — one discriminator collection,
 * one ID space, one `create` call per kind. No sibling modules.
 */
import * as runTemplateRepo from '@server/domain/runTemplates/runTemplateRepository.js'
import {
  DEFAULT_INTER_TEST_DELAY_MS,
  DEFAULT_SLOW_MOTION_MS,
} from '@server/domain/runTemplates/timeoutDefaults.js'
import type { IVariant } from '@server/domain/variants/variantRepository.js'

/** Create the three default RunTemplates that every new variant gets.
 *
 * Three kinds, each with `isDefault: true`:
 *   - `generation` — "Default Generation"
 *   - `resume`     — "Default Resume Incomplete Work"
 *   - `replay`     — "Default Replay" (broadest selection: no testCaseIds /
 *                    suiteId, which the orchestrator treats as all tests)
 *
 * Returns the count of created templates (3 on success, less on partial
 * failure). Uses `Promise.allSettled` internally — per-template failures
 * are logged but do NOT propagate out; the function resolves to the
 * partial count. This matches the "best-effort" caller contract: the
 * variant is already committed when this fires, so a single template
 * failing shouldn't tank the variant create response. The route caller
 * can read the count if it cares (it currently doesn't).
 *
 * Note: this is NOT in a Mongo transaction because:
 *   - The variant is already committed when this runs (the route persisted it).
 *   - RunTemplate creation is idempotent in practice (the variant was just
 *     created, so no pre-existing templates for it exist).
 *   - Adding a session/transaction here would require threading the session
 *     through every repo call — disproportionate complexity for a best-effort
 *     cascade. Boot-time backfill (a future follow-up) catches any gap where
 *     this fails.
 */
export async function createDefaultRunTemplates(
  variant: IVariant,
  /** What the caller decides from outside this layer. `resumeMaxTestCases`
   * is how many unfinished tests one run of the default Resume template
   * takes; the caller passes the per-run ceiling, which lives in the
   * application layer this module cannot import. Absent, the schema's
   * default of 1 applies. */
  opts: { resumeMaxTestCases?: number } = {},
): Promise<number> {
  const base = {
    workspaceId: variant.workspaceId,
    variantId: variant._id,
    applicationId: variant.applicationId,
    isDefault: true,
    // These three are what the Run, Resume and Explore buttons
    // open. Stated explicitly rather than left to the schema default so
    // the intent survives a change to that default.
    pool: 'manual' as const,
    // A new variant's runs pause between steps and between tests, so a
    // site that limits request rates is less likely to fail the first run.
    slowMotionMs: DEFAULT_SLOW_MOTION_MS,
    interTestDelayMs: DEFAULT_INTER_TEST_DELAY_MS,
  }

  // Fire all three in parallel — they are independent and there is no
  // ordering constraint between the three kinds.
  const results = await Promise.allSettled([
    runTemplateRepo.create({
      ...base,
      kind: 'generation',
      name: 'Default Generation',
    }),
    runTemplateRepo.create({
      ...base,
      kind: 'resume',
      name: 'Default Resume Incomplete Work',
      // phaseFilter intentionally absent: no phase filter means "resume
      // all incomplete phases," which is the broadest default.
      ...(opts.resumeMaxTestCases !== undefined ? { maxTestCases: opts.resumeMaxTestCases } : {}),
    }),
    runTemplateRepo.create({
      ...base,
      kind: 'replay',
      name: 'Default Replay',
      // suiteId and testCaseIds intentionally absent: the orchestrator
      // treats this as "all current test cases of the variant" — the
      // broadest replay selection.
    }),
  ])

  let created = 0
  for (const result of results) {
    if (result.status === 'fulfilled') {
      created++
    } else {
      console.error('[variantOnCreate] Failed to create default RunTemplate:', result.reason)
    }
  }
  return created
}
