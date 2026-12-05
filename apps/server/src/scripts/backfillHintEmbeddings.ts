/**
 * backfillHintEmbeddings — one-off + recurring admin script for hint embeddings.
 *
 * Computes embeddings for hints that are missing a vector, are flagged
 * `pendingEmbed: true` (a previous best-effort embed failed), or whose
 * stored vector was produced by a different model than the one
 * currently configured via `HINT_EMBEDDING_MODEL`. Idempotent — safe
 * to re-run.
 *
 * Dry-run by default — prints what would change without writing.
 * Pass `--apply` to commit.
 *
 * **Where the body lives.** The actual
 * scan + embed + write loop lives in `runHintEmbedBackfill` under
 * `domain/hints/`. This script is now a thin CLI wrapper that parses
 * flags and forwards. The scheduled-job catalog calls the same
 * domain function so the two paths never drift.
 *
 * Usage (run from repo root; `pnpm --filter` resolves the workspace
 * package's dir so the relative paths in this file work regardless of
 * where you invoked from):
 *   pnpm --filter @ottotester/server tsx src/scripts/backfillHintEmbeddings.ts                  # dry-run, all variants
 *   pnpm --filter @ottotester/server tsx src/scripts/backfillHintEmbeddings.ts --apply          # commit
 *   pnpm --filter @ottotester/server tsx src/scripts/backfillHintEmbeddings.ts --variant X      # scope to one variant
 *   pnpm --filter @ottotester/server tsx src/scripts/backfillHintEmbeddings.ts --limit 100      # cap batch size
 *   pnpm --filter @ottotester/server tsx src/scripts/backfillHintEmbeddings.ts --skip-stale-model
 *
 * Flags:
 *   --apply              Actually write updates (default: dry-run)
 *   --variant <id>       Scope to a single variant
 *   --limit N            Process at most N hints this invocation
 *   --skip-stale-model   Don't re-embed hints whose embeddingModel
 *                        differs from the current env-configured model.
 *                        Useful when a corpus mismatch is intentional.
 */

import { config } from 'dotenv'
config({ path: '../.env' })

if (process.env.MONGODB_HOST_URI) {
  process.env.MONGODB_URI = process.env.MONGODB_HOST_URI
}

import { connectDB, disconnectDB } from '@server/db/connection.js'
import {
  resolveEmbeddingModel,
  resolveEmbeddingDimensions,
} from '@server/domain/hints/retrieval/embed.js'
import {
  runHintEmbedBackfill,
  type HintEmbedBackfillOpts,
} from '@server/domain/hints/embedBackfill.js'

/** Read the value following a flag, throwing if it's missing or looks
 * like another flag (so e.g. `--variant --limit 5` doesn't quietly
 * adopt `--limit` as the variant id). */
function requireFlagValue(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag)
  if (idx === -1) return undefined
  const next = argv[idx + 1]
  if (!next || next.startsWith('--')) {
    throw new Error(`${flag} requires a value (got: ${next ?? '<end-of-args>'})`)
  }
  return next
}

function parseArgs(): HintEmbedBackfillOpts {
  const argv = process.argv.slice(2)
  const apply = argv.includes('--apply')
  const skipStaleModel = argv.includes('--skip-stale-model')
  const variant = requireFlagValue(argv, '--variant')
  const limitRaw = requireFlagValue(argv, '--limit')
  const limit = limitRaw ? parseInt(limitRaw, 10) || undefined : undefined
  return { apply, variant, limit, skipStaleModel }
}

async function main() {
  const opts = parseArgs()
  const currentModel = resolveEmbeddingModel()
  const currentDims = resolveEmbeddingDimensions()

  console.log(`backfillHintEmbeddings — ${opts.apply ? 'APPLY' : 'DRY-RUN'} mode`)
  console.log(`  current model: ${currentModel} (${currentDims} dims)`)
  if (opts.variant) console.log(`  scoped to variant ${opts.variant}`)
  if (opts.limit) console.log(`  limit: ${opts.limit}`)
  if (opts.skipStaleModel) console.log(`  skipping stale-model hints`)
  console.log()

  await connectDB()

  try {
    const log = (level: 'info' | 'warn' | 'error', msg: string) =>
      console.log(`  [${level}] ${msg}`)
    const report = await runHintEmbedBackfill(opts, log)

    if (report.candidates === 0) {
      console.log('No candidates need backfill. Done.')
      return
    }

    if (!opts.apply) {
      console.log()
      console.log('Dry-run complete. Re-run with --apply to commit changes.')
      return
    }

    console.log()
    console.log(
      `Done. embedded=${report.embedded} failed=${report.failed} of ${report.candidates}`,
    )
    if (report.failed > 0) {
      console.log('Failed entries flagged pendingEmbed=true; re-run later to retry.')
    }
  } finally {
    await disconnectDB()
  }
}

main().catch(err => {
  console.error('backfillHintEmbeddings failed:', err)
  process.exit(1)
})
