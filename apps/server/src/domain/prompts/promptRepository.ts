/**
 * promptRepository — centralized access for the Prompt + PromptVersion
 * Mongoose models.
 *
 * Two distinct surfaces:
 *
 *   ── Admin surface (HTTP, behind requireSuperadmin) ──
 *     list, findById, findByName, listVersions, findVersionById,
 *     create, createVersion, publishVersion
 *
 *   ── Runtime surface (in-process, called from agent code) ──
 *     getActive(name) — fetches the active version's body. In-memory
 *     TTL cache so the hot path doesn't hit Mongo per LLM call;
 *     publish flips bust the cache atomically for instant propagation.
 *     Falls back to a code-bundled default registered via
 *     `registerPromptDefault` when Mongo is unreachable on cold start
 *     or the prompt row hasn't been seeded yet.
 *
 * Append-only PromptVersion: every "save" inserts a new row; rollback
 * is a publish to an older version's id (Prompt.activeVersionId
 * pointer flip + activatedAt/expiredAt timestamp updates). No row in
 * PromptVersion is ever deleted or has its body mutated.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'crypto'
import mongoose from 'mongoose'
import { Prompt, type IPrompt, type IPromptComment, type PromptType } from '@server/db/models/Prompt.js'
import { PromptVersion, type IPromptVersion } from '@server/db/models/PromptVersion.js'

// ── Cache + default registry ───────────────────────────────────────

interface CachedPrompt {
  name: string
  body: string
  /** Mongo version number — 0 when the value came from the registered
   * code-bundled fallback (no version exists in the store yet). */
  version: number
  /** Mongo `_id` of the PromptVersion — `null` for fallback values. */
  versionId: string | null
  cachedAt: number
}

/** TTL in ms. Read from OTTOTESTER_PROMPT_CACHE_TTL_SECONDS env at
 * module load; defaults to 3600s. The cache is busted explicitly on
 * publishVersion, so the TTL is the SAFETY NET for the rare case
 * where a process drifted past a bust signal — not the primary
 * propagation path. In single-instance deploys (ottotester today)
 * the publish-bust is enough; if/when we scale horizontally,
 * cross-instance bust (Mongo change streams, Redis pub/sub, etc.)
 * is the right add. */
const TTL_MS = (() => {
  const raw = process.env.OTTOTESTER_PROMPT_CACHE_TTL_SECONDS
  const n = raw ? parseInt(raw, 10) : NaN
  return Number.isInteger(n) && n > 0 ? n * 1000 : 3600 * 1000
})()

const cache = new Map<string, CachedPrompt>()
const defaults = new Map<string, string>()
const fallbackLoggedFor = new Set<string>()

/** Per-registered-default metadata needed to seed a fresh Mongo row.
 * Lives parallel to `defaults` (the body-only registry the hot path
 * reads) — kept separate so `getActive`'s tight loop doesn't load
 * fields it doesn't need. */
interface DefaultMeta {
  type: PromptType
  description?: string
}
const defaultMeta = new Map<string, DefaultMeta>()

/** Register a code-bundled fallback for the given prompt name. Agents
 * call this at module load with their historical compiled-in body so
 * the prompt is never lost if Mongo is unreachable. The `type` is
 * required because `seedDefaults` (called at startup) uses it to
 * create the initial Prompt row, and the type can't be guessed from
 * the name without coupling parsing to convention. Re-registering
 * the same name overwrites AND busts the cache entry so dev
 * hot-reload picks up the new body on the next `getActive` call
 * instead of waiting for TTL expiry. */
export function registerPromptDefault(
  name: string,
  type: PromptType,
  body: string,
  opts: { description?: string } = {},
): void {
  defaults.set(name, body)
  defaultMeta.set(name, { type, description: opts.description })
  cache.delete(name)
}

/** Test/dev helper. Production code shouldn't call this — the publish
 * endpoint busts the cache for the specific prompt being changed. */
export function bustAllCache(): void {
  cache.clear()
  fallbackLoggedFor.clear()
}

/** Test-only helper. Clears the registered-defaults registry so tests
 * exercising seed/registration logic don't bleed state into each
 * other. Production code never calls this — registrations happen at
 * module load and stay for the process lifetime. */
export function clearAllDefaults(): void {
  defaults.clear()
  defaultMeta.clear()
  cache.clear()
  fallbackLoggedFor.clear()
}

/** Bust the cache entry for one prompt name. Called by publishVersion
 * after a successful active-pointer flip so subsequent reads pick up
 * the new body without waiting for TTL expiry. */
function bustCache(name: string): void {
  cache.delete(name)
}

function isStale(entry: CachedPrompt): boolean {
  return Date.now() - entry.cachedAt > TTL_MS
}

// ── Runtime fetch (hot path) ──────────────────────────────────────

/** Prompt texts that stand in for the active ones, for the code running
 * inside `withPromptOverride` only. */
const overrides = new AsyncLocalStorage<ReadonlyMap<string, string>>()

/**
 * Run `fn` with `body` standing in for the active text of prompt `name`,
 * so the agents' own prompt builders can build a prompt from a text that
 * isn't saved yet, and its checks read exactly what an agent would get.
 *
 * Scoped to `fn` and the calls it makes, through AsyncLocalStorage: any
 * other `getActive` running at the same time, an agent's included, still
 * reads the active text. The stand-in never enters the cache, and nothing
 * in the store changes. A parameter on every builder would do the same
 * job by changing seven signatures and their callers. Nested calls add
 * to the outer stand-ins.
 */
export function withPromptOverride<T>(name: string, body: string, fn: () => Promise<T>): Promise<T> {
  const outer = overrides.getStore()
  const next = new Map(outer ?? [])
  next.set(name, body)
  return overrides.run(next, fn)
}

/** Shape of the value the runtime fetch returns. Callers use `body`
 * to send to the LLM and `version` / `versionId` to stamp the
 * Phoenix span so trace ↔ prompt-version joins are queryable. When
 * the value came from the registered fallback, `versionId === null`
 * and `version === 0` — Phoenix attribute writers should handle
 * that case (e.g., stamp `'fallback'` as the version label). */
export interface ActivePrompt {
  name: string
  body: string
  version: number
  versionId: string | null
}

/** Fetch the active version's body for the named prompt. Order of
 * resolution:
 *
 *   1. Cached value (within TTL) → return immediately.
 *   2. Mongo lookup: `Prompt.findOne({name})` → if `activeVersionId`
 *      set, `PromptVersion.findById(activeVersionId)` → cache + return.
 *   3. Fallback: registered default for this name → cache (with
 *      versionId=null) + return; log once per name so the fallback
 *      path is visible in logs without spamming.
 *   4. Nothing registered AND Mongo lookup failed → throw. Indicates
 *      a misconfigured agent; loud failure is better than silent
 *      wrong-prompt.
 *
 * Hot-path cost: typically a Map lookup. The Mongo round-trip only
 * happens on first call per process or after cache bust / TTL expiry.
 */
export async function getActive(name: string): Promise<ActivePrompt> {
  // A text being checked before it is saved (`withPromptOverride`). It
  // is read before the cache and never written to it.
  const override = overrides.getStore()?.get(name)
  if (override !== undefined) return { name, body: override, version: 0, versionId: null }

  const cached = cache.get(name)
  if (cached && !isStale(cached)) {
    return { name, body: cached.body, version: cached.version, versionId: cached.versionId }
  }

  // Short-circuit when Mongoose isn't connected. The hot path runs
  // inside the live server (Mongo always connected), but agent build
  // functions are also called from unit tests that have no DB. Without
  // this guard the test's first `getActive` call hangs against an
  // unbound model instead of resolving via the registered fallback.
  // `readyState === 1` is "connected"; everything else (disconnected,
  // connecting, disconnecting) is "skip the query." (Live server can
  // still hit the catch-block fallback on a transient outage.)
  if (mongoose.connection.readyState !== 1) {
    return serveFallback(name)
  }

  try {
    const prompt = await Prompt.findOne({ name }).lean<IPrompt | null>()
    if (prompt?.activeVersionId) {
      const version = await PromptVersion.findById(prompt.activeVersionId).lean<IPromptVersion | null>()
      if (version) {
        const entry: CachedPrompt = {
          name,
          body: version.body,
          version: version.version,
          versionId: version._id,
          cachedAt: Date.now(),
        }
        cache.set(name, entry)
        return { name, body: entry.body, version: entry.version, versionId: entry.versionId }
      }
      // Active-pointer is set but the version doc is missing. This
      // is a broken-state condition — NOT the "no Mongo data, use
      // fallback" case. Falling through to the fallback would mask
      // the inconsistency: the admin UI would still show v8 as
      // active while the agent silently runs v1 of the code default.
      // Fail loud so an operator sees and repairs it.
      throw new Error(
        `promptRepo.getActive: Prompt '${name}' has activeVersionId='${prompt.activeVersionId}' ` +
        `but the corresponding PromptVersion row is missing. The active pointer is broken — ` +
        `repair via the admin UI (re-publish a valid version) before this prompt can be served.`,
      )
    }
  } catch (err) {
    // Transient Mongo failure → fall through to the registered
    // default. Logging the error inline rather than throwing keeps
    // the agent running on a known-good prompt body. The TTL on the
    // fallback cache entry is intentional: once Mongo recovers, the
    // next read after TTL elapse re-tries.
    // The broken-pointer Error above is re-thrown here — it's NOT
    // a Mongo failure, it's a data-integrity failure, and the
    // operator needs to see it rather than have it masked.
    if (err instanceof Error && err.message.includes('active pointer is broken')) {
      throw err
    }
    console.warn(`[promptRepo.getActive] Mongo lookup failed for '${name}', falling back:`, err)
  }

  return serveFallback(name)
}

/** Return the registered code-bundled default for `name`, cached so
 * the next call is a Map hit. Throws if no default is registered —
 * a missing fallback indicates a misconfigured agent (caller forgot
 * to call `registerPromptDefault` at module load), and loud failure
 * is better than silent wrong-prompt. Two callers: the
 * Mongo-not-connected short-circuit at the top of `getActive`, and
 * the catch-block fallback when a live Mongo query fails transiently.
 * Both paths converge here so the cache + log-once behavior stays
 * consistent across the two failure modes. */
function serveFallback(name: string): ActivePrompt {
  const fallback = defaults.get(name)
  if (fallback === undefined) {
    throw new Error(
      `promptRepo.getActive: no active version in Mongo AND no registered fallback for '${name}'. ` +
      `Either seed the prompt or call registerPromptDefault('${name}', ...) at module load.`,
    )
  }
  if (!fallbackLoggedFor.has(name)) {
    console.log(`[promptRepo.getActive] using registered fallback for '${name}'`)
    fallbackLoggedFor.add(name)
  }
  const entry: CachedPrompt = {
    name, body: fallback, version: 0, versionId: null,
    cachedAt: Date.now(),
  }
  cache.set(name, entry)
  return { name, body: fallback, version: 0, versionId: null }
}

// ── Admin reads (HTTP, behind requireSuperadmin) ──────────────────

/** List every prompt, sorted by name. Optional type filter for the
 * UI's per-section grouping. */
export async function list(opts: { type?: PromptType } = {}): Promise<IPrompt[]> {
  const q: Record<string, unknown> = {}
  if (opts.type) q.type = opts.type
  return Prompt.find(q).sort({ name: 1 }).lean<IPrompt[]>()
}

export async function findById(id: string): Promise<IPrompt | null> {
  return Prompt.findById(id).lean<IPrompt | null>()
}

export async function findByName(name: string): Promise<IPrompt | null> {
  return Prompt.findOne({ name }).lean<IPrompt | null>()
}

/** All versions for a prompt, sorted by version descending (newest
 * first — matches the admin UI's natural reading order). */
export async function listVersions(promptId: string): Promise<IPromptVersion[]> {
  return PromptVersion.find({ promptId }).sort({ version: -1 }).lean<IPromptVersion[]>()
}

export async function findVersionById(id: string): Promise<IPromptVersion | null> {
  return PromptVersion.findById(id).lean<IPromptVersion | null>()
}

/** Batch lookup by version `_id`. Used by the admin list endpoint
 * to enrich each Prompt row with its `activeVersion` number in one
 * extra Mongo round-trip total, rather than N point reads. Order
 * not guaranteed; callers should index by `_id`. */
export async function findVersionsByIds(ids: readonly string[]): Promise<IPromptVersion[]> {
  if (ids.length === 0) return []
  return PromptVersion.find({ _id: { $in: ids } }).lean<IPromptVersion[]>()
}

// ── Admin writes (HTTP, behind requireSuperadmin) ─────────────────

/** Create the Prompt row only. No versions yet. The admin UI's
 * "new prompt" flow calls this, then immediately follows up with
 * createVersion + publishVersion to seed v1. */
export async function create(input: {
  name: string
  type: PromptType
  description?: string
  tags?: string[]
}): Promise<IPrompt> {
  const doc = await Prompt.create({
    name: input.name,
    type: input.type,
    description: input.description,
    tags: normalizeTags(input.tags ?? []),
    nextVersion: 1,
  })
  return doc.toObject() as IPrompt
}

// ── Tag + comment writes ──────────────────────────────────────────

/** Normalize the operator-supplied tag list: trim each, lowercase,
 * drop empties + dupes. Order-preserving (Set retains insertion
 * order). Used by create / updateTags so persisted tags are
 * consistent regardless of how the operator typed them. */
function normalizeTags(tags: readonly string[]): string[] {
  const seen = new Set<string>()
  for (const t of tags) {
    if (typeof t !== 'string') continue
    const norm = t.trim().toLowerCase()
    if (norm.length > 0) seen.add(norm)
  }
  return [...seen]
}

/** Replace the prompt's tag list. Caller passes the full desired
 * set; partial updates aren't supported because the UI's natural
 * shape (a chip group with add/remove) sends the whole list anyway. */
export async function updateTags(promptId: string, tags: readonly string[]): Promise<IPrompt> {
  const updated = await Prompt.findOneAndUpdate(
    { _id: promptId },
    { $set: { tags: normalizeTags(tags) } },
    { returnDocument: 'after' },
  ).lean<IPrompt | null>()
  if (!updated) throw new Error(`promptRepo.updateTags: Prompt '${promptId}' not found`)
  return updated
}

/** Append a comment. UUID is generated server-side so the response
 * carries a stable handle the UI can use for the subsequent delete. */
export async function addComment(input: {
  promptId: string
  authorUserId: string
  text: string
}): Promise<IPromptComment> {
  const comment: IPromptComment = {
    id: randomUUID(),
    authorUserId: input.authorUserId,
    text: input.text,
    createdAt: new Date(),
  }
  const res = await Prompt.updateOne(
    { _id: input.promptId },
    { $push: { comments: comment } },
  )
  if (res.matchedCount === 0) {
    throw new Error(`promptRepo.addComment: Prompt '${input.promptId}' not found`)
  }
  return comment
}

/** Remove a comment by its UUID. Idempotent on a missing comment id
 * (double-click on the delete button doesn't error), but throws on
 * a missing prompt id — mirrors addComment / updateTags so stale or
 * invalid prompt IDs from the admin UI surface as 404s instead of
 * silently succeeding. */
export async function removeComment(promptId: string, commentId: string): Promise<void> {
  const res = await Prompt.updateOne(
    { _id: promptId },
    { $pull: { comments: { id: commentId } } },
  )
  if (res.matchedCount === 0) {
    throw new Error(`promptRepo.removeComment: Prompt '${promptId}' not found`)
  }
}

/** Atomic version increment + insert. Two writes:
 *
 *   1. Bump `Prompt.nextVersion` via `findOneAndUpdate({$inc})` to
 *      claim the next version number without a race. Read the
 *      pre-increment value (returns the new value; the version
 *      assigned is `nextVersion - 1`).
 *   2. Insert the PromptVersion row with that version number.
 *
 * If the insert fails for any reason, the `nextVersion` counter is
 * already incremented — that's OK; we just skip that number. Version
 * numbers are monotonic but NOT required to be gap-free. The unique
 * index on (promptId, version) is a belt-and-suspenders guard against
 * a bug here, not the primary mechanism.
 */
export async function createVersion(input: {
  promptId: string
  body: string
  authorUserId: string
  commitMessage: string
}): Promise<IPromptVersion> {
  const updated = await Prompt.findOneAndUpdate(
    { _id: input.promptId },
    { $inc: { nextVersion: 1 } },
    { returnDocument: 'after' },
  ).lean<IPrompt | null>()
  if (!updated) {
    throw new Error(`promptRepo.createVersion: Prompt '${input.promptId}' not found`)
  }
  const version = updated.nextVersion - 1
  const doc = await PromptVersion.create({
    promptId: input.promptId,
    version,
    body: input.body,
    authorUserId: input.authorUserId,
    commitMessage: input.commitMessage,
    activatedAt: null,
    expiredAt: null,
  })
  return doc.toObject() as IPromptVersion
}

/** Flip the active pointer to a different version. The pointer
 * update is the source of truth for "which version is live"; the
 * activatedAt/expiredAt timestamps on PromptVersion rows are a UI
 * convenience denormalized from the audit log.
 *
 * Atomicity model:
 *   - The pointer update is a compare-and-swap (CAS): the filter
 *     includes the EXPECTED current activeVersionId, so two
 *     concurrent publishes can't both succeed — the loser sees
 *     `matchedCount === 0` and throws "concurrent publish detected".
 *     This is the strongly-consistent half.
 *   - The activatedAt/expiredAt writes on the version rows happen
 *     before the pointer flip. Under contention they can drift —
 *     e.g. two racers both clear v5.expiredAt before either flips
 *     the pointer — but the audit log written by the caller is the
 *     authoritative chronology, and a follow-up publish re-runs the
 *     denormalization. We don't use Mongo transactions because (a)
 *     they require a replica set in production, (b) no other code
 *     path in this codebase uses them yet, and (c) the publish
 *     operation is rare enough (manual superadmin action) that
 *     two truly-simultaneous flips are vanishingly rare in practice.
 *
 * If/when contention becomes a real problem, wrap the four writes
 * in `mongoose.startSession().withTransaction(...)` — this function's
 * contract doesn't change.
 *
 * Reactivation note: when the same version is published a second
 * time (rollback → unrollback), `activatedAt` is overwritten with
 * the latest activation time. The audit log retains the full
 * chronology for the rare forensics case where prior windows matter.
 */
export async function publishVersion(input: {
  promptId: string
  versionId: string
}): Promise<{ prompt: IPrompt; version: IPromptVersion }> {
  const prompt = await Prompt.findById(input.promptId).lean<IPrompt | null>()
  if (!prompt) throw new Error(`promptRepo.publishVersion: Prompt '${input.promptId}' not found`)

  const target = await PromptVersion.findById(input.versionId).lean<IPromptVersion | null>()
  if (!target || target.promptId !== input.promptId) {
    throw new Error(
      `promptRepo.publishVersion: PromptVersion '${input.versionId}' does not belong to Prompt '${input.promptId}'`,
    )
  }

  const now = new Date()
  const expectedActiveVersionId = prompt.activeVersionId ?? null

  // 1. Expire the currently-active version (no-op if there isn't one
  //    or if the target IS the currently-active one).
  if (expectedActiveVersionId && expectedActiveVersionId !== input.versionId) {
    await PromptVersion.updateOne(
      { _id: expectedActiveVersionId },
      { $set: { expiredAt: now } },
    )
  }

  // 2. Activate the target. Overwrite activatedAt (rollback case) and
  //    clear expiredAt — this row is now live.
  await PromptVersion.updateOne(
    { _id: input.versionId },
    { $set: { activatedAt: now, expiredAt: null } },
  )

  // 3. CAS on the pointer: only flip if the active version hasn't
  //    changed since we read it. Concurrent publishes lose the race
  //    here — one wins, the others see matchedCount=0 and throw.
  const pointerFilter: Record<string, unknown> = { _id: input.promptId }
  if (expectedActiveVersionId === null) {
    // The pointer was unset when we read; require it's STILL unset
    // (i.e. nobody published between read and update).
    pointerFilter.activeVersionId = { $exists: false }
  } else {
    pointerFilter.activeVersionId = expectedActiveVersionId
  }
  const pointerRes = await Prompt.updateOne(
    pointerFilter,
    { $set: { activeVersionId: input.versionId } },
  )
  if (pointerRes.matchedCount === 0) {
    // Roll back our optimistic timestamp writes so the data isn't
    // inconsistent. Best-effort — if these fail too, the audit log
    // is the source of truth and a follow-up publish re-syncs.
    await PromptVersion.updateOne(
      { _id: input.versionId },
      { $set: { activatedAt: target.activatedAt ?? null, expiredAt: target.expiredAt ?? null } },
    ).catch(() => undefined)
    throw new Error(
      `promptRepo.publishVersion: concurrent publish detected for Prompt '${input.promptId}' ` +
      `(activeVersionId changed between read and CAS). Retry the publish.`,
    )
  }

  // 4. Bust the runtime cache so the next getActive('<name>') re-reads.
  bustCache(prompt.name)

  // Return the post-update view so the caller can render / audit.
  const fresh = await Prompt.findById(input.promptId).lean<IPrompt | null>()
  const freshVersion = await PromptVersion.findById(input.versionId).lean<IPromptVersion | null>()
  if (!fresh || !freshVersion) {
    throw new Error('promptRepo.publishVersion: failed to re-read after publish')
  }
  return { prompt: fresh, version: freshVersion }
}

// ── Startup seeding ───────────────────────────────────────────────

/** Commit message stamped on the v1 row by the absent-name seed
 * branch. Exported as a named constant because the reseed branch
 * needs the same string to recognize an auto-seeded version (and a
 * test asserts on it) — a literal in two places would drift. */
export const AUTO_SEED_COMMIT_MESSAGE =
  'initial code-bundled fallback (auto-seeded at startup)'

/** Commit message stamped on a version published by the reseed
 * branch. Marks the version's provenance in history so an
 * operator inspecting it understands it tracked a code-side change
 * rather than an operator edit. */
export const AUTO_RESEED_COMMIT_MESSAGE =
  'auto-reseed: code-bundled default changed'

/** Seed every registered code-bundled default into Mongo as v1 of a
 * fresh Prompt row, and re-seed un-edited prompts whose code-bundled
 * default has since changed.
 *
 * Called once at server bootstrap, after `connectDB()`. Without this,
 * the admin UI is empty on first deploy — operators have no way to
 * discover or edit prompts the agent layer is already serving from
 * code, defeating the point of the runtime store.
 *
 * Idempotent per-name semantics, three branches:
 *   - Name absent → insert Prompt row + v1 PromptVersion with the
 *     registered fallback body, flip activeVersionId to v1. ("seeded")
 *   - Name present, an operator-authored version has ever existed →
 *     SKIP, unconditionally. The seed never clobbers operator work —
 *     even if the operator later rolled back to the system v1.
 *     ("skipped")
 *   - Name present, EVERY version is `authorUserId: 'system'` (no
 *     operator has ever edited it), AND the code-bundled default
 *     body differs from the currently-active version's body →
 *     publish a fresh system-authored version carrying the new code
 *     body. ("reseeded")
 *
 * The reseed branch fixes the prior freeze-at-v1 behavior:
 * before it, a code-side change to a default body never propagated
 * to an already-seeded deployment — the agent kept serving the
 * frozen v1, invisible at runtime, and an operator had to manually
 * republish. The auto-seeded v1 is tagged `authorUserId: 'system'`,
 * so the store can already tell "untouched" from "operator-owned"
 * with no schema change. Body-equality short-circuits the reseed:
 * if the code default already matches the active version, nothing
 * is published — no version churn. `publishVersion` busts the
 * runtime cache, so a boot-time reseed propagates immediately.
 *
 * This is a correctness fix with no opt-out flag: it only ever
 * touches prompts no operator has edited, and every reseed lands as
 * a visible, auditable version in history.
 *
 * Returns the partition of names seeded / skipped / reseeded so the
 * caller (server bootstrap) can log the outcome — one line at boot
 * tells an operator how many prompts the system seeded, how many it
 * tracked forward, and how many it left to the operator.
 *
 * `authorUserId: 'system'` matches the sentinel used elsewhere in the
 * codebase for boot-time inserts (audit rows from migrations, etc).
 * The commit message identifies each row's provenance so an operator
 * inspecting version history understands it. */
export async function seedDefaults(
  opts: { log?: (level: 'info' | 'warn', msg: string) => void } = {},
): Promise<{ seeded: string[]; skipped: string[]; reseeded: string[] }> {
  const log = opts.log ?? (() => undefined)
  const seeded: string[] = []
  const skipped: string[] = []
  const reseeded: string[] = []

  for (const [name, body] of defaults.entries()) {
    const meta = defaultMeta.get(name)
    if (!meta) {
      // Defense in depth: `registerPromptDefault` writes both maps in
      // one call, so this branch can't fire today. Log + skip rather
      // than throw — a missing meta entry shouldn't block boot.
      log('warn', `seedDefaults: registered default '${name}' has no metadata, skipping`)
      continue
    }

    const existing = await Prompt.findOne({ name }).lean<IPrompt | null>()
    if (existing) {
      // Name present — decide between skip and reseed. A reseed
      // failure must not block boot: warn + continue, the same
      // posture as a seed failure (the agent layer falls back to the
      // registered default on a missing/stale row anyway).
      try {
        if (await maybeReseed(existing, body)) {
          reseeded.push(name)
        } else {
          skipped.push(name)
        }
      } catch (err) {
        log('warn', `seedDefaults: reseed check failed for '${name}', leaving as-is: ${String(err)}`)
        skipped.push(name)
      }
      continue
    }

    const prompt = await create({
      name,
      type: meta.type,
      ...(meta.description !== undefined ? { description: meta.description } : {}),
    })
    const version = await createVersion({
      promptId: prompt._id,
      body,
      authorUserId: 'system',
      commitMessage: AUTO_SEED_COMMIT_MESSAGE,
    })
    await publishVersion({
      promptId: prompt._id,
      versionId: version._id,
    })
    seeded.push(name)
  }

  if (seeded.length > 0) {
    log('info', `seeded ${seeded.length} prompt(s): ${seeded.join(', ')}`)
  }
  if (reseeded.length > 0) {
    log('info', `reseeded ${reseeded.length} un-edited prompt(s) tracking a changed code default: ${reseeded.join(', ')}`)
  }
  if (skipped.length > 0) {
    log('info', `skipped ${skipped.length} already-present prompt(s): ${skipped.join(', ')}`)
  }
  return { seeded, skipped, reseeded }
}

/** Whether a person, not the startup seeding, ever saved a version of the
 * prompt. With `everActive`, only a version a person saved that was made
 * active at some point counts, so a draft nobody published doesn't. One
 * cheap existence query over the full history, which projects only the
 * `_id`. `maybeReseed` and `differingDefault` both read it, so "edited by
 * a person" means one thing. */
async function hasPersonVersion(promptId: string, opts: { everActive?: boolean } = {}): Promise<boolean> {
  const found = await PromptVersion.exists({
    promptId,
    authorUserId: { $ne: 'system' },
    ...(opts.everActive ? { activatedAt: { $ne: null } } : {}),
  })
  return Boolean(found)
}

/**
 * The code default of a prompt a person has edited, when its active text
 * differs from that default, or `null`.
 *
 * The prompt screen offers this as "the current default". Edited prompts
 * never get the default by themselves (`maybeReseed` skips them), so this
 * is how an admin finds out. It compares text, so it can't tell a newer
 * default from an older one: it only says they differ.
 *
 * `null` when the prompt has no registered default (one an admin made),
 * no active version, the same text as its default, or no version saved by
 * a person that was ever made active. A draft alone doesn't count.
 */
export async function differingDefault(prompt: IPrompt): Promise<string | null> {
  const codeBody = defaults.get(prompt.name)
  if (codeBody === undefined || !prompt.activeVersionId) return null
  const active = await PromptVersion.findById(prompt.activeVersionId).lean<IPromptVersion | null>()
  if (!active || active.body === codeBody) return null
  if (!(await hasPersonVersion(prompt._id, { everActive: true }))) return null
  return codeBody
}

/** Reseed decision + action for a name already present in Mongo.
 *
 * Publishes a fresh system-authored version carrying `codeBody` IFF
 * the prompt is operator-untouched (every PromptVersion is
 * `authorUserId: 'system'`) AND `codeBody` differs from the
 * currently-active version's body. Returns `true` when it published
 * a reseed, `false` when it left the prompt as-is (operator-owned,
 * body already matches, or the row is in a state with no comparable
 * active version).
 *
 * The "any operator-authored version has EVER existed → skip"
 * invariant is conservative on purpose: it inspects the full version
 * history, not just the active version, so an operator who edited
 * then rolled back to the system v1 still keeps the prompt frozen. */
async function maybeReseed(prompt: IPrompt, codeBody: string): Promise<boolean> {
  // Conservative safety invariant: if ANY version was ever authored by
  // an operator, never touch this prompt again. A cheap existence
  // query — projects only `_id`, pulls no version bodies — over the
  // full history, so an operator who edited then rolled back to the
  // system v1 still keeps the prompt frozen.
  if (await hasPersonVersion(prompt._id)) return false

  // Untouched. Compare the code default against the LIVE body — fetch
  // only the active version, not the whole history. A prompt row with
  // no active pointer (no versions yet, or half-published) isn't a
  // reseed case; `getActive` already fails loud on a dangling pointer,
  // so the reseed pass leaves such a row for an operator to repair.
  if (!prompt.activeVersionId) return false
  const active = await PromptVersion
    .findById(prompt.activeVersionId)
    .lean<IPromptVersion | null>()
  if (!active) return false

  // Body-equality short-circuit: don't churn a version when the
  // code default already equals what's live.
  if (active.body === codeBody) return false

  // Publish a fresh system-authored version carrying the new body.
  const version = await createVersion({
    promptId: prompt._id,
    body: codeBody,
    authorUserId: 'system',
    commitMessage: AUTO_RESEED_COMMIT_MESSAGE,
  })
  await publishVersion({
    promptId: prompt._id,
    versionId: version._id,
  })
  return true
}
