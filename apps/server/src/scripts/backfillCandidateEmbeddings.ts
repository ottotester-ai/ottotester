/**
 * backfillCandidateEmbeddings — recurring + one-off admin script.
 *
 * Mirrors `backfillHintEmbeddings` for the candidate-tests collection.
 * The candidate write path persists rows with `pendingEmbed: true` and
 * `vector: null` when the live OpenAI embed call fails (revoked key,
 * quota, network blip, etc.) — the operator still gets their candidate
 * saved; only the vector-similarity retrieval misses the row until a
 * later sweep fills the embedding in. This script is that sweep.
 *
 * Before this script existed, a transient embed failure stranded a
 * candidate in pending-embed limbo permanently — the row's "Incorrect
 * API key" error surfaced repeatedly even after the key was rotated,
 * because nothing went back to retry the row against the new key.
 *
 * **Where the body lives.** The actual
 * scan + embed + write loop lives in `runCandidateEmbedBackfill` under
 * `domain/candidateTests/`. This script is now a thin CLI wrapper that
 * parses flags and forwards. The scheduled-job catalog calls the same
 * domain function so the two paths never drift.
 *
 * Dry-run by default. Pass `--apply` to commit.
 *
 * Usage (run from repo root):
 *   pnpm --filter @ottotester/server tsx src/scripts/backfillCandidateEmbeddings.ts                   # dry-run, all workspaces
 *   pnpm --filter @ottotester/server tsx src/scripts/backfillCandidateEmbeddings.ts --apply           # commit
 *   pnpm --filter @ottotester/server tsx src/scripts/backfillCandidateEmbeddings.ts --workspace W     # scope to one workspace
 *   pnpm --filter @ottotester/server tsx src/scripts/backfillCandidateEmbeddings.ts --limit 100       # cap batch size
 *   pnpm --filter @ottotester/server tsx src/scripts/backfillCandidateEmbeddings.ts --skip-stale-model
 *
 * Flags:
 *   --apply              Actually write updates (default: dry-run)
 *   --workspace <id>     Scope to a single workspace
 *   --limit N            Process at most N candidates this invocation
 *   --skip-stale-model   Don't re-embed candidates whose embeddingModel
 *                        differs from the current env-configured model.
 *
 * The gap it closes: candidates inherited best-effort embedding without
 * the matching sweeper.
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
} from '@server/domain/candidateTests/index.js'
import {
  runCandidateEmbedBackfill,
  type CandidateEmbedBackfillOpts,
} from '@server/domain/candidateTests/embedBackfill.js'

/** Read the value following a flag, throwing if it's missing or looks
 * like another flag (so `--workspace --limit 5` doesn't quietly adopt
 * `--limit` as the workspace id). Same shape as the hint script. */
function requireFlagValue(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag)
  if (idx === -1) return undefined
  const next = argv[idx + 1]
  if (!next || next.startsWith('--')) {
    throw new Error(`${flag} requires a value (got: ${next ?? '<end-of-args>'})`)
  }
  return next
}

function parseArgs(): CandidateEmbedBackfillOpts {
  const argv = process.argv.slice(2)
  const apply = argv.includes('--apply')
  const skipStaleModel = argv.includes('--skip-stale-model')
  const workspace = requireFlagValue(argv, '--workspace')
  const limitRaw = requireFlagValue(argv, '--limit')
  const limit = limitRaw ? parseInt(limitRaw, 10) || undefined : undefined
  return { apply, workspace, limit, skipStaleModel }
}

async function main() {
  const opts = parseArgs()
  const currentModel = resolveEmbeddingModel()
  const currentDims = resolveEmbeddingDimensions()

  console.log(`backfillCandidateEmbeddings — ${opts.apply ? 'APPLY' : 'DRY-RUN'} mode`)
  console.log(`  current model: ${currentModel} (${currentDims} dims)`)
  if (opts.workspace) console.log(`  scoped to workspace ${opts.workspace}`)
  if (opts.limit) console.log(`  limit: ${opts.limit}`)
  if (opts.skipStaleModel) console.log(`  skipping stale-model candidates`)
  console.log()

  await connectDB()

  try {
    const log = (level: 'info' | 'warn' | 'error', msg: string) =>
      console.log(`  [${level}] ${msg}`)
    const report = await runCandidateEmbedBackfill(opts, log)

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

main().catch((err) => {
  console.error('backfillCandidateEmbeddings failed:', err)
  process.exit(1)
})
