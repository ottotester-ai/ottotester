/**
 * Auto-promote scan-derived app-context fields to the parent Application doc.
 *
 * The three app-context fields (`applicationSummary`,
 * `applicationDomain`, `applicationUsageContext`) describe the app's
 * purpose, stakeholders, and category — none of which vary by
 * environment. Their canonical, user-editable copies live on the
 * Application doc; each Variant's `scan.*` retains the per-scan audit
 * trail of what the scanner actually saw at that URL/time.
 *
 * Promotion rule (one place, used by both rescan and lazy backfill):
 *   For each field, copy `src[field]` → Application[field] only when
 *   the Application's field is currently empty. Manual edits on the
 *   Application win and never get clobbered. Users who want to re-pull
 *   from a scan can clear the Application field and rescan.
 *
 * Idempotent: re-running with the same source against the same
 * Application is a no-op once any of its three fields are populated.
 *
 * Lives next to `applicationRepository.ts` because the empty-only merge
 * is an Application-domain invariant, and the file routes its model
 * access through the repository (`findAppContextById` +
 * `promoteAppContextFields`) rather than the model directly. Both
 * repository helpers are narrowed to the three app-context fields:
 * the read uses a `.select(...)` projection so the rescan/backfill hot
 * path doesn't load the full Application document, and the write
 * accepts a typed `AppContextFieldsPatch` so unrelated fields can't
 * slip through silently without `runValidators`.
 */
import * as applicationRepo from './applicationRepository.js'

/** Each of the three app-context fields the scanner produces. */
export interface AppContextSource {
  applicationSummary?: string
  applicationDomain?: string
  applicationUsageContext?: string
}

/** Tells callers which fields actually changed — useful for logging
 * and for the migration script's per-field counts. */
export interface PromoteResult {
  promoted: {
    applicationSummary: boolean
    applicationDomain: boolean
    applicationUsageContext: boolean
  }
  /** True iff at least one field was promoted. */
  anyPromoted: boolean
}

/** Empty/missing → not eligible to overwrite. Whitespace-only counts as
 * empty so a manual "clear" by saving spaces still allows a subsequent
 * rescan to re-populate. */
function isEmpty(v: string | undefined | null): boolean {
  return !v || !v.trim()
}

/**
 * Apply the promotion rule against a single Application doc.
 *
 * Caller is responsible for having already persisted the source values
 * onto the variant's `scan.*` (or wherever they came from). This helper
 * only mutates the Application; it never touches the variant.
 *
 * Returns which fields were promoted so callers can log per-field
 * activity. When no field is eligible, performs zero Mongo writes.
 */
export async function autoPromoteAppContextToApplication(
  applicationId: string,
  src: AppContextSource,
): Promise<PromoteResult> {
  const empty: PromoteResult = {
    promoted: {
      applicationSummary: false,
      applicationDomain: false,
      applicationUsageContext: false,
    },
    anyPromoted: false,
  }

  // Bail early when there's nothing usable in the source.
  if (
    isEmpty(src.applicationSummary) &&
    isEmpty(src.applicationDomain) &&
    isEmpty(src.applicationUsageContext)
  ) {
    return empty
  }

  // Read current Application values to apply the empty-only rule. The
  // projection-only repo helper fetches just the three app-context
  // fields, keeping rescan/backfill off the full-doc read path.
  const current = await applicationRepo.findAppContextById(applicationId)
  if (!current) return empty

  const updates: applicationRepo.AppContextFieldsPatch = {}
  const promoted = { ...empty.promoted }

  if (!isEmpty(src.applicationSummary) && isEmpty(current.applicationSummary)) {
    updates.applicationSummary = src.applicationSummary!.trim()
    promoted.applicationSummary = true
  }
  if (!isEmpty(src.applicationDomain) && isEmpty(current.applicationDomain)) {
    updates.applicationDomain = src.applicationDomain!.trim()
    promoted.applicationDomain = true
  }
  if (!isEmpty(src.applicationUsageContext) && isEmpty(current.applicationUsageContext)) {
    updates.applicationUsageContext = src.applicationUsageContext!.trim()
    promoted.applicationUsageContext = true
  }

  const anyPromoted =
    promoted.applicationSummary ||
    promoted.applicationDomain ||
    promoted.applicationUsageContext

  if (!anyPromoted) return { promoted, anyPromoted }

  await applicationRepo.promoteAppContextFields(applicationId, updates)

  return { promoted, anyPromoted }
}
