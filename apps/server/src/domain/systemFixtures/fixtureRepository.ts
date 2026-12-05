/**
 * fixtureRepository — single import site for the `SystemFixture` Mongoose model.
 *
 * `SystemFixture` is the runtime cache of the code-defined library catalog
 * (`application/fixtures/library/`). The boot seeder (`application/fixtures/
 * seed.ts`) reconciles Mongo with code on every server start; everywhere
 * else is a read.
 *
 * Consumers consolidated here:
 *   - `application/fixtures/seed.ts` — boot-time idempotent upsert + orphan
 *     pass.
 *   - `application/fixtures/librarySelector.ts` — copy-on-select fixture
 *     lookup during pipeline runs.
 *   - `application/fixtures/library/types.ts` — type-only `ILockoutSignals`
 *     import (now flows through `index.ts`).
 *   - `routes/systemFixtures.ts` — `GET /api/system-fixtures` catalog list.
 *   - `routes/variants.ts` — `_id+name+version` projection for the resolved
 *     auth-binding response.
 *   - `application/mcp/tools/matchLibraryFixture.ts` — URL-pattern match
 *     for the planner's `match_library_fixture` tool.
 *   - `scripts/listSystemFixtures.ts` — debug/CI inspection script.
 *
 * Mirrors the shape of `domain/testSuites/suiteRepository.ts` and
 * `domain/testRuns/runRepository.ts`: module-level functions, no class
 * wrapper, `lean<T>()` projections where callers don't need a full
 * Mongoose document.
 */

import { SystemFixture, type ISystemFixture, type ILockoutSignals } from '@server/db/models/SystemFixture.js'

export type { ISystemFixture, ILockoutSignals }

// ── Projection types ───────────────────────────────────────────────────

/** Projection used by the boot seeder's pre-check — only `version` is
 * read (to log the previous version when upserting). The lookup is by
 * `_id` so other fields are skipped. */
export interface FixtureSeedPreCheckProjection {
  _id: string
  version: number
}

/** Projection used by the boot seeder's orphan pass — only the `_id` is
 * needed to enumerate Mongo entries that no longer appear in code. */
export interface FixtureIdProjection {
  _id: string
}

/** Projection used by `GET /api/system-fixtures` and the inspection
 * script — the catalog list omits `specTemplate` (clients only need it
 * at copy-on-select time, when the orchestrator reads it directly). */
export interface FixtureCatalogRow {
  _id: string
  name: string
  description?: string
  urlPatterns: string[]
  requiredFields: ISystemFixture['requiredFields']
  /** Surfaced on the catalog row because it decides whether
   * the sign-in address is something the operator must supply or something
   * discovery can find. Both the credential form and the save check read it. */
  authEntryPathHints?: string[]
  version: number
}

/** Projection used by `routes/variants.ts` for the resolved auth-binding
 * response — only `name + version` is rendered alongside the libraryId. */
export interface FixtureNameVersionRow {
  _id: string
  name: string
  version: number
}

/** Projection used by the URL matcher — `urlPatterns` for the positive
 * host match plus `negativePatterns` for the veto. */
export interface FixtureUrlPatternsRow {
  _id: string
  urlPatterns: string[]
  negativePatterns?: string[]
}

/** Argument shape for `upsert` — mirrors the seeder's `$set` payload.
 * The repo handles the `$setOnInsert: { createdAt }` and `updatedAt`
 * stamping so callers don't reach into the model's update operators. */
export interface UpsertFixtureInput {
  name: string
  description?: string
  urlPatterns: string[]
  negativePatterns?: string[]
  specTemplate: string
  requiredFields: ISystemFixture['requiredFields']
  version: number
  lockoutSignals?: ILockoutSignals
  /** Provider-keyed auth-entry path candidates. Threaded from the
   * code-side `SystemFixtureTemplate.authEntryPathHints` through the boot
   * seeder so the `sign_in_resolver` discovery pass can read them at
   * runtime. Additive; catalog rows written before this field stay absent. */
  authEntryPathHints?: string[]
}

// ── Reads ──────────────────────────────────────────────────────────────

/** Lean fetch by id. Returns the full lean document (or `null` when not
 * present). Used by `librarySelector.copyLibraryFixtureToVariant` to
 * read the templated spec source + display name + version at copy time. */
export async function findById(id: string): Promise<ISystemFixture | null> {
  return SystemFixture.findById(id).lean<ISystemFixture | null>()
}

/** Pre-check used by the boot seeder — reads just `_id + version` so
 * the upsert pass can log the previous version when a row already
 * exists. Returns `null` on miss (which the seeder treats as "newly
 * created"). */
export async function findVersionForSeedPreCheck(
  id: string,
): Promise<FixtureSeedPreCheckProjection | null> {
  const doc = await SystemFixture.findById(id)
    .select('_id version')
    .lean<FixtureSeedPreCheckProjection | null>()
  return doc ?? null
}

/** Full lean list sorted by `_id` ascending. Used by the inspection
 * script (`scripts/listSystemFixtures.ts`) which prints every field of
 * every entry. Callers that only need a projection should reach for one
 * of the `list*` projection helpers below. */
export async function listAll(): Promise<ISystemFixture[]> {
  return SystemFixture.find().sort({ _id: 1 }).lean<ISystemFixture[]>()
}

/** Lean list of `_id`s only — used by the boot seeder's orphan pass to
 * find Mongo entries no longer present in the code catalog. Order is
 * unspecified (the seeder iterates and matches against a Set). */
export async function listIds(): Promise<FixtureIdProjection[]> {
  return SystemFixture.find({}, { _id: 1 }).lean<FixtureIdProjection[]>()
}

/** Catalog list for `GET /api/system-fixtures` — omits `specTemplate`
 * (heavy and only needed at copy-on-select time). Sorted by `_id`
 * ascending so the dropdown order is stable. */
export async function listCatalog(): Promise<FixtureCatalogRow[]> {
  return SystemFixture.find()
    .select('_id name description urlPatterns requiredFields authEntryPathHints version')
    .sort({ _id: 1 })
    .lean<FixtureCatalogRow[]>()
}

/** Name + version projection scoped to a list of ids. Used by
 * `routes/variants.ts` to render `libraryName + libraryVersion`
 * alongside the resolved binding. Empty input returns `[]` without a
 * query. */
export async function listNameVersionByIds(ids: string[]): Promise<FixtureNameVersionRow[]> {
  if (ids.length === 0) return []
  return SystemFixture.find({ _id: { $in: ids } })
    .select('_id name version')
    .lean<FixtureNameVersionRow[]>()
}

/** URL-pattern projection used by the `match_library_fixture` MCP tool
 * — every fixture's `_id + urlPatterns` for the planner's auto-detect
 * pattern match. */
export async function listUrlPatterns(): Promise<FixtureUrlPatternsRow[]> {
  return SystemFixture.find()
    .select('_id urlPatterns negativePatterns')
    .lean<FixtureUrlPatternsRow[]>()
}

// ── Writes ─────────────────────────────────────────────────────────────

/** Idempotent upsert by `_id`. Writes every field of the catalog entry,
 * stamps `updatedAt: now`, and seeds `createdAt: now` only on insert.
 * Used by the boot seeder (`application/fixtures/seed.ts`). Behavior
 * matches the earlier inline `SystemFixture.updateOne(..., { upsert: true })`
 * call the seeder made. */
export async function upsertById(id: string, input: UpsertFixtureInput): Promise<void> {
  await SystemFixture.updateOne(
    { _id: id },
    {
      $set: {
        name: input.name,
        description: input.description,
        urlPatterns: input.urlPatterns,
        negativePatterns: input.negativePatterns,
        specTemplate: input.specTemplate,
        requiredFields: input.requiredFields,
        version: input.version,
        lockoutSignals: input.lockoutSignals,
        authEntryPathHints: input.authEntryPathHints,
        updatedAt: new Date(),
      },
      $setOnInsert: { createdAt: new Date() },
    },
    { upsert: true },
  )
}

// ── Deletes ────────────────────────────────────────────────────────────

/** Delete a single fixture by `_id`. Used by the boot seeder's orphan
 * pass when `forceDeleteOrphans` is enabled and no live `TestCase` still
 * references the row. */
export async function deleteById(id: string): Promise<void> {
  await SystemFixture.deleteOne({ _id: id })
}
