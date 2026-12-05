/**
 * Test-case embedding backfill — stamps embeddings onto regular
 * test cases that predate the embedding fields (or whose live embed
 * failed at create time).
 *
 * **Why.** Plan-time semantic dedup compares a freshly-planned test
 * against the variant's EXISTING tests' vectors. New tests get embedded
 * on create; existing rows (written before this feature) carry no
 * vector and would contribute no dedup signal until re-embedded. This
 * boot pass closes that gap so dedup works against the full corpus.
 *
 * **Idempotent.** Matches only rows that need an embed (pendingEmbed,
 * missing vector, or a stale embedding model), embeds them, and stamps
 * the result. After a clean pass nothing matches, so a re-run embeds
 * zero rows — safe on every boot (additive optional field + boot-time
 * idempotent backfill, per the repo's schema-change discipline).
 *
 * **Best-effort.** A failed embed re-flags `pendingEmbed: true` so the
 * next boot retries; it never throws into the boot path. Fixtures are
 * excluded — they dedup by role, not meaning.
 *
 * **Shape mirrors `candidateTests/embedBackfill.ts`** (find-needing →
 * batch-embed → per-row update → report); the body is test-case-typed.
 */
import { TestCase, type TestCaseRow } from '@server/db/models/TestCase.js'
import { testCaseRepo } from './caseRepository.js'
import { embedTestCasesMany, resolveEmbeddingModel } from './retrieval/embed.js'

export type LogFn = (level: 'info' | 'warn' | 'error', msg: string) => void
const noop: LogFn = () => {}

export interface TestCaseEmbedBackfillReport {
  /** Rows the scan found needing an embed. */
  scanned: number
  /** Successfully embedded this pass. */
  embedded: number
  /** Embed failed; re-flagged pendingEmbed for the next pass. */
  failed: number
}

export interface TestCaseEmbedBackfillOpts {
  /** Actually write. When false, scan + report only. */
  apply: boolean
  /** Cap the per-invocation batch (avoid hammering the embed provider). */
  limit?: number
}

/** Find regular test cases needing an embed. Same `$or` shape the hint
 * + candidate sweepers use. Fixtures excluded. */
async function findNeedingEmbed(
  opts: TestCaseEmbedBackfillOpts,
  currentModel: string,
): Promise<TestCaseRow[]> {
  const filter = {
    // `as const` keeps the literal from widening to `string`, which Mongoose
    // 9.7's stricter filter typing rejects against the enum-typed `type` field.
    type: { $ne: 'fixture' as const },
    $or: [
      { pendingEmbed: true },
      { vector: { $exists: false } },
      { vector: null },
      { embeddingModel: { $exists: true, $ne: currentModel } },
      // A vector present but no model metadata can't be model-matched at
      // dedup time, so it's effectively dead signal — re-embed it. Same
      // arm the hint/candidate sweepers include.
      { embeddingModel: { $exists: false }, vector: { $exists: true } },
    ],
  }
  const query = TestCase.find(filter).sort({ createdAt: 1 })
  if (opts.limit) query.limit(opts.limit)
  return query.lean<TestCaseRow[]>().exec()
}

/** Run one backfill pass. The three counters satisfy
 * `embedded + failed === scanned` after an APPLY pass. */
export async function runTestCaseEmbedBackfill(
  opts: TestCaseEmbedBackfillOpts,
  log: LogFn = noop,
): Promise<TestCaseEmbedBackfillReport> {
  const currentModel = resolveEmbeddingModel()
  const report: TestCaseEmbedBackfillReport = { scanned: 0, embedded: 0, failed: 0 }

  const rows = await findNeedingEmbed(opts, currentModel)
  report.scanned = rows.length
  if (rows.length === 0) return report

  log('info', `test-case embed backfill: ${rows.length} row(s) need embedding`)
  if (!opts.apply) return report

  const results = await embedTestCasesMany(
    rows.map(r => ({ name: r.name, description: r.description, mcpSteps: r.mcpSteps })),
    { log },
  )
  for (let i = 0; i < rows.length; i++) {
    const result = results[i]
    if (result) {
      await testCaseRepo.setEmbedding(rows[i]._id, result)
      report.embedded++
    } else {
      await testCaseRepo.markPendingEmbed(rows[i]._id)
      report.failed++
    }
  }

  log('info', `test-case embed backfill: embedded=${report.embedded} failed=${report.failed} of ${report.scanned}`)
  if (report.failed > 0) log('warn', 'Failed entries flagged pendingEmbed=true; next boot retries.')
  return report
}

/** Per-boot cap on the embed batch so the first deploy after this
 * ships can't enqueue an unbounded number of embed calls (spend +
 * provider rate-limit protection — same discipline the hint/candidate
 * sweepers use). The backfill is idempotent, so a corpus larger than
 * one cap is drained across successive boots. */
const BOOT_EMBED_LIMIT = 1000

/** Boot hook — runs one capped apply pass off the critical path. Non-
 * blocking + fully guarded so a backfill error can never break boot.
 * Mirrors `startCandidatePriorityBackfillOnBoot`. */
export function startTestCaseEmbedBackfillOnBoot(
  log: LogFn = (lvl, msg) => console.log(`[testCaseEmbedBackfill] ${lvl}: ${msg}`),
): void {
  setImmediate(() => {
    void runTestCaseEmbedBackfill({ apply: true, limit: BOOT_EMBED_LIMIT }, log).catch((e) => {
      console.warn('[testCaseEmbedBackfill] bootstrap failed:', e)
    })
  })
}
