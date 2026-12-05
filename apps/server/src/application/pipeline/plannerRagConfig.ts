/**
 * Planner RAG-augmentation config resolvers.
 *
 * Four knobs control the augmentation pathway, all admin-tunable
 * in real-time via the AppSettings cascade:
 *
 *   AppSettings.plannerRag.<key>  >  env var  >  built-in default
 *
 * Read at call time (sync) so admin edits propagate on the next
 * planner kickoff without a server restart. The `PUT
 * /api/admin/appSettings` route calls `loadAppSettingsCache()` on
 * success — subsequent calls into these resolvers see the new
 * value.
 *
 * Why these live in `application/pipeline/` (not `domain/`):
 * augmentation is application-layer orchestration — these
 * resolvers are consumed by `candidateAugmentation.ts` to make the
 * "should we augment? how much? where to cut?" decisions at run
 * kickoff. The domain layer (candidate-tests retrieval) doesn't
 * read them; the pipeline does. Matches `resolveAgentConfig.ts`'s
 * precedent.
 *
 * Validation discipline: env values that parse to non-finite /
 * out-of-range / wrong-type values silently fall through to the
 * default (don't crash the planner on a typo in
 * `PLANNER_RAG_SIMILARITY_THRESHOLD=foo`). The admin UI's PUT
 * validator catches malformed doc-tier writes BEFORE they hit the
 * cache.
 */
import { getCachedAppSettings } from '@server/db/models/AppSettings.js'

// ── Built-in defaults ─────────────────────────────────────────

/** Default behavior is on — the slice's whole point is to swap
 * raw-text injection for retrieval. Operator can flip this to
 * `false` in AppSettings (or set `PLANNER_RAG_AUGMENTATION_ENABLED=false`
 * in env) to revert to Slice 2's behavior as an emergency
 * rollback. */
const DEFAULT_AUGMENTATION_ENABLED = true
/** Conservative starting threshold. Tuned empirically via the
 * `candidateRetrievals` log once we observe real score
 * distributions. */
const DEFAULT_SIMILARITY_THRESHOLD = 0.55
/** Safety bound on injected candidates. `maxTestCases` is the
 * other cap; final K is `min(maxTestCases, hardKCap)`. 15 covers
 * any reasonable test-plan target; rich-doc apps with 30+
 * retrievable scenarios get capped here. */
const DEFAULT_HARD_K_CAP = 15
/** ~1500 tokens of background context per planner run — bounded
 * to keep the prompt's static header from ballooning when an app
 * has many reference docs. Truncate-longest-first if exceeded. */
const DEFAULT_BACKGROUND_TOTAL_CAP_CHARS = 5000

// ── Resolvers ─────────────────────────────────────────────────

/** Kill switch for the RAG-augmentation pathway. When `false`,
 * the planner orchestrator falls back to Slice 2's raw
 * `## REFERENCE DOCUMENTS` injection. Reads
 * `AppSettings.plannerRag.augmentationEnabled` first, then
 * `PLANNER_RAG_AUGMENTATION_ENABLED` env, then built-in `true`. */
export function resolvePlannerRagAugmentationEnabled(): boolean {
  const cache = getCachedAppSettings()
  if (cache?.plannerRag?.augmentationEnabled !== undefined) {
    return cache.plannerRag.augmentationEnabled
  }
  const raw = process.env.PLANNER_RAG_AUGMENTATION_ENABLED?.trim().toLowerCase()
  if (raw === undefined || raw === '') return DEFAULT_AUGMENTATION_ENABLED
  if (raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on') return true
  if (raw === '0' || raw === 'false' || raw === 'no' || raw === 'off') return false
  // Unrecognized truthy/falsy spelling → fall back to default. Don't
  // crash the planner on a typo.
  return DEFAULT_AUGMENTATION_ENABLED
}

/** Cosine similarity threshold below which retrieved candidates
 * are filtered out. Range [0, 1]; values outside that range fall
 * through to the default. Reads
 * `AppSettings.plannerRag.similarityThreshold` first, then
 * `PLANNER_RAG_SIMILARITY_THRESHOLD` env, then built-in 0.55. */
export function resolvePlannerRagSimilarityThreshold(): number {
  const cache = getCachedAppSettings()
  if (cache?.plannerRag?.similarityThreshold !== undefined) {
    const v = cache.plannerRag.similarityThreshold
    if (Number.isFinite(v) && v >= 0 && v <= 1) return v
  }
  const raw = process.env.PLANNER_RAG_SIMILARITY_THRESHOLD?.trim()
  if (raw) {
    const parsed = parseFloat(raw)
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) return parsed
  }
  return DEFAULT_SIMILARITY_THRESHOLD
}

/** Hard cap on K (number of candidates injected). Must be a
 * positive integer. Reads `AppSettings.plannerRag.hardKCap`
 * first, then `PLANNER_RAG_HARD_K_CAP` env, then built-in 15. */
export function resolvePlannerRagHardKCap(): number {
  const cache = getCachedAppSettings()
  if (cache?.plannerRag?.hardKCap !== undefined) {
    const v = cache.plannerRag.hardKCap
    if (Number.isFinite(v) && Number.isInteger(v) && v > 0) return v
  }
  const raw = process.env.PLANNER_RAG_HARD_K_CAP?.trim()
  if (raw) {
    const parsed = parseStrictPositiveInt(raw)
    if (parsed !== null) return parsed
  }
  return DEFAULT_HARD_K_CAP
}

/** Character budget for concatenated `backgroundContext`
 * injection. Must be > 0. Reads
 * `AppSettings.plannerRag.backgroundTotalCapChars` first, then
 * `PLANNER_RAG_BACKGROUND_TOTAL_CAP_CHARS` env, then built-in
 * 5000. */
export function resolvePlannerRagBackgroundTotalCapChars(): number {
  const cache = getCachedAppSettings()
  if (cache?.plannerRag?.backgroundTotalCapChars !== undefined) {
    const v = cache.plannerRag.backgroundTotalCapChars
    if (Number.isFinite(v) && Number.isInteger(v) && v > 0) return v
  }
  const raw = process.env.PLANNER_RAG_BACKGROUND_TOTAL_CAP_CHARS?.trim()
  if (raw) {
    const parsed = parseStrictPositiveInt(raw)
    if (parsed !== null) return parsed
  }
  return DEFAULT_BACKGROUND_TOTAL_CAP_CHARS
}

/** Strict positive-integer parse. Returns the integer when the
 * raw string represents a positive integer (no fractional part,
 * no trailing garbage); `null` otherwise. `parseInt('3.5')`
 * returns `3`, silently truncating; we
 * want a typo to fall through to the default, not produce a
 * coerced value the operator didn't ask for. */
function parseStrictPositiveInt(raw: string): number | null {
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return null
  if (!Number.isInteger(parsed)) return null
  if (parsed <= 0) return null
  return parsed
}

// ── Built-in default exports for tests / admin UI ─────────────

/** Exposed so the admin UI can show built-in defaults as
 * placeholder values when the doc-tier override is unset, and so
 * unit tests can assert on the same constants the resolvers use. */
export const PLANNER_RAG_DEFAULTS = {
  augmentationEnabled: DEFAULT_AUGMENTATION_ENABLED,
  similarityThreshold: DEFAULT_SIMILARITY_THRESHOLD,
  hardKCap: DEFAULT_HARD_K_CAP,
  backgroundTotalCapChars: DEFAULT_BACKGROUND_TOTAL_CAP_CHARS,
} as const
