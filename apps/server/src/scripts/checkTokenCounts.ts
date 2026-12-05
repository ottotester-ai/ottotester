/**
 * checkTokenCounts: for one run, compare every model call's total input
 * and total output tokens with what the AI supplier says it billed.
 *
 * A calibration check for our own counting, to run after an AI SDK or
 * supplier update. It asks OttoCloud and OpenRouter, the suppliers that
 * keep a per-call record we can read back; a call straight to OpenAI,
 * Anthropic or Google is listed as "can't be checked". Cache read, cache
 * write and thinking are shown beside the totals for information only.
 * The summary gives each agent's share of input read from the cache, the
 * figure that shows a prompt cache that stopped working.
 *
 * Exit code: 1 when a total differs, 2 when nothing could be compared (or
 * the run has no per-call record, as a run saved before calls were kept
 * does not), otherwise 0. So an automated check never passes on nothing.
 *
 * Prints ids, counts and amounts only: never prompt or reply text, and
 * never a key. It writes nothing.
 *
 * Runs outside the API on purpose: a read-only maintainer tool that no
 * user asks for, named as an exception in ADR 0034. If a user need for it
 * appears, it moves behind the API.
 *
 * Run where the databases and the supplier settings are. In the dev
 * container:
 *   docker exec ottotester-backend-1 pnpm exec tsx \
 *     src/scripts/checkTokenCounts.ts --run <runId>
 * In a release image, which carries no TypeScript:
 *   docker compose exec backend node dist/scripts/checkTokenCounts.js --run <runId>
 */
import { config } from 'dotenv'
import { fileURLToPath } from 'node:url'
import { dirname, resolve as resolvePath } from 'node:path'
// The repo-root .env, found from this file. dotenv never overrides a value
// already set, so a container's own environment wins.
config({
  path: resolvePath(dirname(fileURLToPath(import.meta.url)), '../../../../.env'),
  quiet: true,
})

import mongoose from 'mongoose'
import { connectDB } from '@server/db/connection.js'
// The run's per-call record is in the analytics database, which a script
// must open itself.
import { connectBiDB } from '@server/db/biConnection.js'
import { callLines, checkRunTokenCounts, summaryLines } from '@server/application/spend/tokenCountCheck.js'

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(name)
  if (i < 0) return undefined
  const v = process.argv[i + 1]
  return v === undefined || v.startsWith('--') ? undefined : v
}

async function main(): Promise<void> {
  const runId = arg('--run')
  if (!runId) {
    console.error('usage: checkTokenCounts --run <runId>')
    process.exit(2)
  }
  // Read-only: no index sync, which can drop an index its schema does
  // not declare, and no index built when a model loads.
  mongoose.set('autoIndex', false)
  await connectDB({ syncIndexes: false })
  await connectBiDB({ syncIndexes: false })
  const check = await checkRunTokenCounts(runId)
  if (check.noRecord === 'run_not_found') {
    console.log(`No run analytics for ${runId}, so nothing could be checked.`)
  } else if (check.noRecord === 'no_model_calls') {
    console.log(`Run ${runId} made no model calls, so nothing could be checked. A replay whose tests all pass makes none.`)
  } else if (check.noRecord === 'no_per_call_record') {
    console.log(`Run ${runId} has no per-call record, as runs saved before calls were kept do not, so nothing could be checked.`)
  } else {
    check.calls.forEach((c, i) => console.log(callLines(c, i).join('\n')))
    console.log(summaryLines(check).join('\n'))
  }
  await mongoose.disconnect()
  process.exit(check.exitCode)
}

main().catch((e) => {
  console.error('[checkTokenCounts] failed:', e instanceof Error ? e.message : String(e))
  process.exit(2)
})
