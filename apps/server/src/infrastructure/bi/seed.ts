/**
 * Boot-time seed of `bi.modelPricing` from the vendored upstream
 * rate-card data.
 *
 * Called from the backend boot path right after `connectBiDB()`.
 * Reads `apps/server/data/model-prices-seed.json` and upserts each row
 * via the race-safe `refreshModelPricingFromUpstream` repository
 * method.
 *
 * Cold-start bootstrap only. The vendored seed file gives a
 * brand-new environment pricing before its first refresh tick.
 * Day-to-day refreshes no longer route through this file: an in-app
 * scheduled job (`application/scheduling/modelPricingRefresh.ts`)
 * refreshes `bi.modelPricing` directly per environment. The seed file
 * is rolled forward manually via
 * `scripts/refreshPricingSeedFile.ts`.
 *
 * Behavior per row:
 *   - **No existing row** → insert with `_source: 'litellm'`,
 *     `_unpriced: false`.
 *   - **Existing row, `_source: 'litellm'`** → update rates and the
 *     model details the file gives. A daily refresh that bumps a public
 *     rate propagates on the next deploy.
 *     No row is exempt: the pin that let a hand-saved rate survive every
 *     refresh is gone, along with the route that set it.
 *   - **Existing row, `_source: 'discovery'` or no `_source`** →
 *     skip. A discovery placeholder is preserved until either an
 *     operator fills it in or the model surfaces in the upstream
 *     refresh — in which case the row is inserted FRESH (we don't
 *     auto-promote discovery rows to 'litellm' rows; that would
 *     mask the seam between discovery and curated rates).
 *
 * Model details travel with the prices. Each row goes through
 * `toPricingRow`, the same builder the daily refreshes use, so every
 * detail the file carries (reasoning, image input, context size,
 * retirement date and the rest) reaches the database. On an install with
 * no key the rate card covers, nothing else ever writes them, and the
 * Frontier collection needs the first four alongside the prices. The
 * seed is never authoritative: a detail the
 * file leaves out is left as it is, never cleared. A detail the file
 * gives replaces the stored one, as its prices do, so a newer value from
 * the daily refresh can be replaced until that refresh runs again.
 *
 * Boot-resilience: if the vendored file is unreadable / malformed /
 * empty, the function logs a warning and returns. The server STILL
 * BOOTS — the cost rollup degrades to "missing rates" warnings
 * rather than crashing the deploy. This matches the broader
 * "warn + skip" posture in `TokenTracker.summarize`.
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { getMetricsRepository } from './mongoMetricsRepository.js'
import { toPricingRow } from './modelCatalog/pricingRow.js'
// Type only, erased at build: the startup path loads no converter code.
import type { ConvertedPricingRow } from './modelCatalog/rateCardConverter.js'

/** Shape of the vendored seed file. Its rows are the converter's output,
 * written by `scripts/refreshPricingSeedFile.ts`. */
interface SeedFile {
  generatedAt: string
  source: string
  schemaVersion: number
  rows: ConvertedPricingRow[]
}

/** Candidate on-disk locations for the vendored seed file. Resolved
 * relative to this module's URL so the function works in:
 *
 *   - **Dev (tsx)** — module URL is
 *     `apps/server/src/infrastructure/bi/seed.ts`; the data dir is
 *     `apps/server/data/` (three directories up + `data/`).
 *   - **Vitest** — same as dev.
 *   - **Production (esbuild bundle)** — module URL is
 *     `apps/server/dist/index.js` (everything is bundled into the
 *     single entry); the data dir is `apps/server/dist/data/`,
 *     copied by `scripts/build.mjs`. Adjacent `data/` directory.
 *
 * The function returns the first candidate that exists. If none
 * exist the caller's `readFile` errors and the warn-and-continue
 * branch fires — same observable behavior as a malformed file. */
function resolveSeedFilePathCandidates(): string[] {
  const here = path.dirname(fileURLToPath(import.meta.url))
  return [
    // Dev / vitest: src/infrastructure/bi → up 3 → apps/server → data/
    path.resolve(here, '..', '..', '..', 'data', 'model-prices-seed.json'),
    // Production bundle: dist → data/ (adjacent)
    path.resolve(here, 'data', 'model-prices-seed.json'),
  ]
}

/** Parse the vendored seed file. Returns null on any failure so the
 * caller can warn + continue rather than crash boot. Tries every
 * candidate path in order; the first one that exists wins. */
async function readSeedFile(
  log?: (level: 'info' | 'warn', msg: string) => void,
): Promise<SeedFile | null> {
  const candidates = resolveSeedFilePathCandidates()
  let body: string | null = null
  let usedPath: string | null = null
  let lastErr: unknown = null
  for (const candidate of candidates) {
    try {
      body = await readFile(candidate, 'utf-8')
      usedPath = candidate
      break
    } catch (err) {
      lastErr = err
    }
  }
  if (body === null || usedPath === null) {
    log?.('warn',
      `failed to read seed file from any candidate path ` +
      `(${candidates.join(', ')}): ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
    )
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch (err) {
    log?.('warn', `failed to parse seed file at ${usedPath}: ${err instanceof Error ? err.message : String(err)}`)
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    log?.('warn', `seed file at ${usedPath} is not an object`)
    return null
  }
  const obj = parsed as Partial<SeedFile>
  if (!Array.isArray(obj.rows)) {
    log?.('warn', `seed file at ${usedPath} is missing 'rows' array`)
    return null
  }
  return obj as SeedFile
}

/**
 * Apply the vendored seed file to the `modelPricing` collection.
 *
 * On every boot — NOT just first install. The race-safe
 * `refreshModelPricingFromUpstream` repository method preserves
 * discovery placeholders, so repeatedly
 * applying the seed is the right behavior (the seed file's content
 * is the canonical upstream snapshot for this deploy's version).
 *
 * The function name and the `IfEmpty` suffix are kept for
 * back-compat with the existing boot path import — the semantics
 * have changed (no longer "only if empty") but the call site is the
 * same. A follow-up PR can rename to `seedModelPricingFromUpstream`
 * once the dust settles.
 *
 * Idempotent at the contract level: re-running this function with
 * the same seed file converges to the same Mongo state.
 */
export async function seedModelPricingIfEmpty(
  log?: (level: 'info' | 'warn', msg: string) => void,
): Promise<void> {
  const repo = getMetricsRepository()

  // Migration: re-stamp any `openrouter:*` rows a prior deploy
  // seeded as `_source: 'litellm'` to `_source: 'openrouter'`, now that
  // OpenRouter has its own source and was dropped from both the LiteLLM
  // converter AND this seed file. Idempotent — zero matches after the
  // first boot, and a fresh deploy (seed already OpenRouter-free) has
  // nothing to re-stamp. Runs before the seed apply so the LiteLLM seed
  // never reclaims an OpenRouter namePattern.
  try {
    const restamped = await repo.restampLegacyCatalogProvenance()
    if (restamped > 0) {
      log?.('info', `re-stamped ${restamped} legacy openrouter:* row(s) from litellm → openrouter source`)
    }
  } catch (err) {
    log?.('warn', `openrouter source re-stamp failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`)
  }

  const seed = await readSeedFile(log)
  if (!seed) {
    log?.('warn', 'seed file unavailable; modelPricing collection NOT refreshed (run will degrade to "missing rates" warnings if rows are absent)')
    return
  }
  let inserted = 0
  let updated = 0
  let skipped = 0
  let failed = 0

  for (const row of seed.rows) {
    if (!row || typeof row.namePattern !== 'string' || !row.namePattern) {
      failed++
      continue
    }
    try {
      const outcome = await repo.refreshModelPricingFromUpstream(
        toPricingRow(row, { source: 'litellm', authoritativeCapabilities: false }),
      )
      if (outcome === 'inserted') inserted++
      else if (outcome === 'updated') updated++
      else skipped++
    } catch (err) {
      failed++
      log?.('warn', `failed to upsert pricing row '${row.namePattern}': ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  log?.('info',
    `applied ${seed.rows.length} row(s) from ${seed.source} (generatedAt=${seed.generatedAt}): ` +
    `${inserted} inserted, ${updated} updated, ${skipped} skipped (discovery / other source), ${failed} failed`,
  )
}
