/**
 * `otto-bakeoff run`. Loads + validates the config, fails fast
 * (config sane + token accepted) before spending a cent, prints the plan,
 * confirms (unless --yes / --dry-run), then runs the sweep and writes
 * results.csv. Resumable: a re-run skips rows already in the CSV.
 */
import { createInterface } from 'node:readline'
import { join, resolve } from 'node:path'
import { ConfigError, getSeedToken, loadConfig } from '../config.js'
import { BakeoffApiError, BakeoffClient } from '../client.js'
import { jobKey, readDoneKeys } from '../csv.js'
import { buildJobs, runSweep } from '../runner.js'
import type { Job } from '../types.js'

export interface RunOptions {
  config: string
  baseUrl?: string
  out?: string
  dryRun?: boolean
  yes?: boolean
}

/** Prompt y/N on stdin; resolves true only on an explicit yes. */
function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  return new Promise((res) => {
    rl.question(`${question} [y/N] `, (answer) => {
      rl.close()
      res(/^y(es)?$/i.test(answer.trim()))
    })
  })
}

const dollars = (cents: number): string => `$${(cents / 100).toFixed(2)}`

export async function runCommand(opts: RunOptions): Promise<void> {
  let config
  let seedToken: string
  try {
    config = loadConfig(resolve(opts.config))
    if (opts.baseUrl) config.otto.baseUrl = opts.baseUrl
    if (opts.out) config.output.dir = opts.out
    seedToken = getSeedToken()
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`Config error: ${err.message}\n`)
      process.exitCode = 1
      return
    }
    throw err
  }

  const client = new BakeoffClient(config.otto.baseUrl, seedToken, config.otto.workspaceId)

  // Fail-fast: confirm the instance accepts the token BEFORE launching.
  try {
    await client.checkAuth()
  } catch (err) {
    if (err instanceof BakeoffApiError) {
      // 401/403 (token rejected) or an unexpected status — the message is
      // already specific (auth vs. status). Don't mislabel it as a network
      // failure (Copilot review): the instance WAS reached.
      process.stderr.write(`${err.message}\n`)
    } else {
      process.stderr.write(
        `Can't reach ${config.otto.baseUrl}: ${err instanceof Error ? err.message : String(err)}\n`,
      )
    }
    process.exitCode = 1
    return
  }

  const allJobs = buildJobs(config)
  const csvPath = join(config.output.dir, 'results.csv')
  const done = readDoneKeys(csvPath)
  let pending = allJobs.filter((j) => !done.has(jobKey(j.task, j.agent, j.model, j.repeat)))

  // Hard cap on runs launched this invocation.
  const maxTotalRuns = config.run?.maxTotalRuns
  let cappedOut = 0
  if (maxTotalRuns !== undefined && pending.length > maxTotalRuns) {
    cappedOut = pending.length - maxTotalRuns
    pending = pending.slice(0, maxTotalRuns)
  }

  printPlan(config, allJobs.length, done.size, pending.length, cappedOut, csvPath)

  if (pending.length === 0) {
    process.stdout.write('\nNothing to run — every job is already in results.csv.\n')
    return
  }

  if (opts.dryRun) {
    process.stdout.write('\nDry run — nothing was launched.\n')
    return
  }

  if (!opts.yes) {
    const ok = await confirm(`\nLaunch ${pending.length} run(s) against ${config.otto.baseUrl}?`)
    if (!ok) {
      process.stdout.write('Aborted.\n')
      return
    }
  }

  process.stdout.write('\n')
  const summary = await runSweep(config, pending, {
    client,
    csvPath,
    onEvent: (e) => {
      if (e.type === 'done') {
        process.stdout.write(
          `  ✓ ${e.job.task} · ${e.job.model} #${e.job.repeat} — ` +
            `${e.row.outcome} ${e.row.testsPassed}/${e.row.testsPassed + e.row.testsFailed + e.row.testsSkipped}` +
            `${e.row.tqi !== null ? ` · TQI ${e.row.tqi}` : ''} · ${dollars(e.row.costCents)} ` +
            `(spent ${dollars(e.spentCents)})\n`,
        )
      } else if (e.type === 'stalled') {
        process.stdout.write(`  ✕ ${e.job.task} · ${e.job.model} #${e.job.repeat} — ${e.row.outcome}\n`)
      } else if (e.type === 'skipped-spend') {
        process.stdout.write(
          `  ⚠ spend cap reached (${dollars(e.spentCents)}) — skipping ${e.remaining} remaining run(s)\n`,
        )
      }
    },
  })

  process.stdout.write(
    `\nDone. ${summary.completed} completed, ${summary.stalled} stalled` +
      `${summary.skippedForSpend ? `, ${summary.skippedForSpend} skipped (spend cap)` : ''}. ` +
      `Spent ${dollars(summary.spentCents)}.\n` +
      `Results: ${csvPath}\n`,
  )
}

function printPlan(
  config: { tests: unknown[]; sweep: { agents: string[]; models: string[]; repeats: number }; otto: { baseUrl: string } },
  total: number,
  doneCount: number,
  pendingCount: number,
  cappedOut: number,
  csvPath: string,
): void {
  process.stdout.write(
    `Bake-off plan\n` +
      `  Instance:  ${config.otto.baseUrl}\n` +
      `  Sweep:     ${config.sweep.agents.length} agent(s) [${config.sweep.agents.join(', ')}] × ${config.sweep.models.length} model(s) × ${config.tests.length} test(s) × ${config.sweep.repeats} repeat(s) = ${total} run(s)\n` +
      `  Models:    ${config.sweep.models.join(', ')}\n` +
      `  Already done (in ${csvPath}): ${doneCount}\n` +
      `  To run now: ${pendingCount}` +
      `${cappedOut ? ` (maxTotalRuns cap — ${cappedOut} more deferred; they aren't dropped, just not launched now: run again to continue and they resume from results.csv)` : ''}\n`,
  )
}

/** Re-export for tests that exercise the filter logic. */
export function pendingJobs(allJobs: Job[], done: Set<string>): Job[] {
  return allJobs.filter((j) => !done.has(jobKey(j.task, j.agent, j.model, j.repeat)))
}
