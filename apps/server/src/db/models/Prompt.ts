/**
 * Prompt — one row per logical prompt the agent layer fetches at
 * runtime. Identity-level fields only; the prompt body lives
 * on `PromptVersion` so versions are append-only.
 *
 * Why a homegrown store instead of a third-party prompt registry:
 * the agent calls `promptRepo.getActive(name)` on every LLM
 * invocation, so the storage tier is on the hot path. We already
 * have the Mongo connection, the audit infra, the superadmin UI
 * pattern, and the Monaco DiffEditor — adding another vendor would
 * compound switching costs every time another layer of the stack
 * moves (cf ADR 0009 — same reason we replaced Langfuse). The
 * runtime read is in-process via `promptRepo.getActive(name)`,
 * NOT an HTTP API.
 */
import mongoose, { Schema, Document } from 'mongoose'
import { randomUUID } from 'crypto'

/** Strict union of categories a prompt row can carry. One per
 * runtime-managed prompt category — each value corresponds to a
 * caller in the application layer that fetches its body via
 * `getActive(...)` on the hot path.
 *
 * Most categories map to multi-turn agent runners under
 * `application/agents/` (planner, generator, healer, analyzer,
 * auditor, scanner) — those are the original set. The
 * `'proposer'` slot is the exception: the candidate-test proposer
 * is a one-shot structured-output extractor that lives at
 * `application/candidateProposer/`, not under `agents/`. The
 * directory placement reflects the operational shape (agent loop
 * vs. one-shot `generateObject`), not the prompt-management
 * surface — which is uniform: register a default + fetch via
 * `getActive` + edit/version in the Admin UI. So the contract
 * here is "every value has a runtime caller that reads via
 * `getActive`," not "every value lives under `application/agents/`."
 *
 * NOT in the union, intentionally:
 *  - `executor` — test execution is the Playwright CLI runner
 *    (`infrastructure/playwright/executor.ts`), pure subprocess, no
 *    LLM, no prompt. The git-phase label `'executor'` lives in
 *    `gitClient.ts` and is unrelated to prompts.
 *  - `evaluator` — no runner, no prompt body, no callers. It was a
 *    speculative slot in PR 1's union; PR 4 drops it.
 *
 * `shared` was once in this list. It had been added
 * speculatively for cross-agent fragments (framework rules,
 * applicationContext preambles), then dropped when the per-agent audit
 * found those fragments are render-from-data formatters that stay
 * code-side, not editorial prompt bodies — with the note "re-add the
 * day an actual cross-agent editorial chunk surfaces." That day
 * came: `shared.playwrightCodeRules` is standing editorial prose (how
 * emitted Playwright code must be written) that BOTH the generator and
 * the healer compose, and that an operator must be able to tune in the
 * Admin UI. The original test still governs what may join it — a
 * render-from-data formatter stays code-side; only an editorial body
 * more than one agent composes earns a `shared` row.
 *
 * `PhaseAuthor` from `gitClient.ts` overlaps but is its own type
 * (commit identity, includes `system` and `ui-edit`, excludes
 * non-committing agents). Don't unify the two — they serve different
 * contracts and unifying causes drift when either changes.
 *
 * Adding a new prompt category: extend this union AND the schema
 * enum below. Both are intentional — the type carries the
 * engineering contract; the schema enforces it at the boundary so
 * a stray write can't bypass the type checker. */
export type PromptType =
  | 'planner'
  | 'generator'
  | 'healer'
  | 'analyzer'
  | 'auditor'
  | 'scanner'
  | 'proposer'
  /** The candidate refiner — a second pass after the proposer that
   * removes browser-untestable steps/expects. Its own type so an operator
   * can tune `refiner.system` independently of `proposer.system`. */
  | 'refiner'
  /** The dedup judge / "Deduper" — its own type so its prompt groups
   * under "Deduper" in the admin Prompts UI instead of riding the planner's
   * group. The prompt fires during the planner phase but is a distinct agent. */
  | 'dedupJudge'
  /** Not an agent — a rules chunk MORE THAN ONE agent composes into its
   * own prompt. The first is `shared.playwrightCodeRules`, the
   * single source of truth for how emitted Playwright code must be
   * written, which both the generator and the healer pull in. Editing
   * one of these changes every agent that composes it, so the row's
   * `description` must say which agents are affected. */
  | 'shared'

export const PROMPT_TYPES: readonly PromptType[] = [
  'planner', 'generator', 'healer', 'analyzer', 'auditor', 'scanner', 'proposer', 'refiner', 'dedupJudge', 'shared',
] as const

/** Operator-attached note on a Prompt. Embedded on the Prompt
 * document rather than living in its own collection — prompts
 * typically accumulate a handful of notes over their lifetime, so
 * the embedded shape is simpler than a separate `PromptComment`
 * collection and supports the common access pattern (load
 * prompt → see its notes) in one read. The `id` (UUID) is the
 * stable handle for delete operations; array indices are fragile
 * once any earlier comment is removed. */
export interface IPromptComment {
  id: string
  authorUserId: string
  text: string
  createdAt: Date
}

export interface IPrompt extends Document<string> {
  _id: string
  /** Human-readable identifier, unique. Convention: `<type>.<role>`,
   * e.g. `planner.system`, `generator.user`. Used as the lookup key
   * by `promptRepo.getActive(name)` — agents reference prompts by
   * name, not by Mongo `_id`, so a name is the stable contract
   * across deploys. */
  name: string
  /** Which agent category uses this prompt. Drives admin UI grouping
   * and enables type-level queries ("show me every generator prompt
   * currently active"). */
  type: PromptType
  /** Free-form human description shown in the admin UI alongside
   * the name. Optional — typical entries describe the prompt's role
   * within the agent ("System prompt that sets the planner's role
   * and constraints"). */
  description?: string
  /** Pointer to the PromptVersion that the runtime fetch returns.
   * Flipping this field is the publish-to-prod operation; updates
   * are atomic, single-row, and the prompt cache busts on the
   * publish endpoint. Null between Prompt creation and the first
   * version being saved + activated. */
  activeVersionId?: string
  /** Monotonic version counter, incremented atomically via
   * `$inc: { nextVersion: 1 }` on every new-version write so two
   * concurrent writes can't collide on the same version number.
   * Starts at 1 (first saved version becomes v1). */
  nextVersion: number
  /** Free-form classification labels beyond `type`. Operator-defined
   * (no enum constraint), normalized to lowercase + trimmed at the
   * repo layer. Indexed so "show me every prompt tagged X" is a
   * single Mongo query. Typical uses: `experimental` / `stable` /
   * `deprecated`, model-affinity hints, release-wave markers. */
  tags: string[]
  /** Embedded operator notes — see IPromptComment for shape. */
  comments: IPromptComment[]
  createdAt: Date
  updatedAt: Date
}

const PromptCommentSchema = new Schema<IPromptComment>({
  id: { type: String, required: true, default: () => randomUUID() },
  authorUserId: { type: String, required: true },
  text: { type: String, required: true },
  createdAt: { type: Date, required: true, default: () => new Date() },
}, { _id: false })

const PromptSchema = new Schema<IPrompt>({
  // UUID string `_id` — matches the codebase's application-owned
  // model convention (Application, ReplayTemplate, etc.). Without
  // this, Mongoose generates an ObjectId and the string `_id` on
  // IPrompt would silently leak ObjectId values through the
  // `.lean()` reads to callers typed against `string`.
  _id: { type: String, default: () => randomUUID() },
  name: { type: String, required: true, unique: true, index: true },
  type: { type: String, enum: PROMPT_TYPES as unknown as string[], required: true, index: true },
  description: { type: String },
  activeVersionId: { type: String },
  nextVersion: { type: Number, required: true, default: 1 },
  tags: { type: [String], required: true, default: [], index: true },
  comments: { type: [PromptCommentSchema], required: true, default: [] },
}, { timestamps: true })

export const Prompt = mongoose.model<IPrompt>('Prompt', PromptSchema)
