/**
 * refreshPricingSeedFile — regenerate the vendored
 * `model-prices-seed.json` cold-start bootstrap file.
 *
 * History: this script was the engine of the daily
 * `Refresh model pricing seed` GitHub Actions workflow. That
 * workflow is now retired — model pricing is refreshed per-environment
 * by an in-app scheduled job that writes straight to `bi.modelPricing`,
 * not by a seed-file commit → PR → deploy.
 *
 * The script SURVIVES as a manual bootstrap-refresh tool. The vendored
 * seed file is still the cold-start bootstrap: a brand-new environment
 * needs pricing in `bi.modelPricing` before its first cron tick, and
 * `seedModelPricingIfEmpty` reads this file at boot. The file simply
 * stops being daily-refreshed. Run this script by hand to roll the
 * vendored snapshot forward (e.g. before cutting a release, or after a
 * notable upstream rate-card change) and commit the result.
 *
 * The fetch and convert logic is shared with the in-app scheduled job
 * via `infrastructure/bi/modelCatalog/` — this script only adds the
 * seed-file write on top. It does NOT talk to Mongo.
 *
 * The file was once named for the supplier. That was wrong: it seeds
 * the rate-card catalog, and which supplier publishes that catalog is a
 * fact about the source entry, not about this script.
 *
 * Usage:
 *   pnpm tsx apps/server/src/scripts/refreshPricingSeedFile.ts
 *
 * Exit codes:
 *   0 — wrote the file (changed OR identical; check via `git diff`)
 *   1 — fetch failed, JSON parse failed, or zero rows came out of the
 *       converter (a structural change upstream that should surface as
 *       a hard failure, not a silently emptied file).
 */
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { convertUpstreamToRows, type ConvertedPricingRow } from '@server/infrastructure/bi/modelCatalog/rateCardConverter.js'
import { fetchUpstreamRateCard, UPSTREAM_URL } from '@server/infrastructure/bi/modelCatalog/rateCard.js'

/** Schema of the vendored output file. The boot seeder reads this
 * shape verbatim and feeds rows to the upsert path. */
export interface SeedFile {
  /** ISO timestamp the converter ran. Surfaced in the admin UI's
   * "last refreshed" badge. */
  generatedAt: string
  /** Free-text upstream source URL — operators can click through to
   * the source data. */
  source: string
  /** Converter version — bump when the conversion contract changes in
   * a way the boot seeder needs to detect. */
  schemaVersion: number
  rows: ConvertedPricingRow[]
}

const SCHEMA_VERSION = 1

/** Resolve the on-disk path to the vendored seed file. Built from this
 * script's URL so it works whether the script runs from the repo root
 * or the `apps/server/` subdirectory. */
function resolveSeedFilePath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url))
  // This file lives at apps/server/src/scripts/; the vendored seed
  // file lives at apps/server/data/model-prices-seed.json — two
  // directories up, then into `data/`.
  return path.resolve(here, '..', '..', 'data', 'model-prices-seed.json')
}

async function main(): Promise<void> {
  console.log(`[refresh-model-pricing] fetching ${UPSTREAM_URL}`)
  const upstream = await fetchUpstreamRateCard()
  const totalUpstream = Object.keys(upstream).length
  console.log(`[refresh-model-pricing] upstream returned ${totalUpstream} entries`)

  const rows = convertUpstreamToRows(upstream)
  console.log(`[refresh-model-pricing] converter produced ${rows.length} rows`)
  if (rows.length === 0) {
    throw new Error(
      'Converter produced zero rows — upstream schema may have changed. Aborting to avoid clobbering the seed file with an empty list.',
    )
  }

  const seedFile: SeedFile = {
    generatedAt: new Date().toISOString(),
    source: UPSTREAM_URL,
    schemaVersion: SCHEMA_VERSION,
    rows,
  }

  const outPath = resolveSeedFilePath()
  // Two-space indent matches the rest of the repo's JSON files; the
  // diff stays line-by-line reviewable. Trailing newline keeps
  // `git diff` clean on POSIX tooling.
  const json = JSON.stringify(seedFile, null, 2) + '\n'
  await writeFile(outPath, json, 'utf-8')
  console.log(`[refresh-model-pricing] wrote ${outPath}`)
}

main().catch(err => {
  console.error('[refresh-model-pricing] fatal:', err instanceof Error ? err.message : String(err))
  process.exit(1)
})
