/**
 * `otto-bakeoff report`. Reads `results.csv` and writes a
 * self-contained, date-stamped `report-<date>-<time>.html` — per-agent
 * model recommendations on a quality↔cost trade-off. Each build lands in
 * its own file so earlier reports aren't overwritten. No runs launched;
 * pure local aggregation.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ConfigError, loadConfig } from '../config.js'
import { readResultRows } from '../csv.js'
import { aggregate, buildReportHtml, uniqueReportFileName } from '../report.js'

export interface ReportOptions {
  config: string
  out?: string
}

export function reportCommand(opts: ReportOptions): void {
  let config
  try {
    config = loadConfig(resolve(opts.config))
    if (opts.out) config.output.dir = opts.out
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`Config error: ${err.message}\n`)
      process.exitCode = 1
      return
    }
    throw err
  }

  const csvPath = join(config.output.dir, 'results.csv')
  const rows = readResultRows(csvPath)
  if (rows.length === 0) {
    process.stderr.write(`No results at ${csvPath}. Run "otto-bakeoff run" first.\n`)
    process.exitCode = 1
    return
  }

  const data = aggregate(rows)
  const dir = config.output.dir
  mkdirSync(dir, { recursive: true })
  const html = buildReportHtml(data)

  // Write under a name nothing else holds, with an exclusive-create flag so a
  // lost race (two reports in the same second) retries rather than clobbers.
  let outPath = ''
  for (let attempt = 0; attempt < 100; attempt++) {
    const name = uniqueReportFileName(new Date(), (n) => existsSync(join(dir, n)))
    try {
      writeFileSync(join(dir, name), html, { flag: 'wx' })
      outPath = join(dir, name)
      break
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw err
    }
  }

  process.stdout.write(
    `Report written: ${outPath}\n` +
      `  ${data.summary.runs} runs · ${data.agents.length} agent(s) swept · ${data.summary.totalSpend}\n`,
  )
}
