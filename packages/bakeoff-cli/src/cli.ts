/**
 * otto-bakeoff — entry point. Standalone operator CLI: runs the
 * same OttoTester tests under different LLM models and writes a CSV of
 * every result (the HTML report is a separate command).
 *
 * Auth: a personal access token in `OTTO_TOKEN`, minted on the TARGET
 * instance. The instance is the config's `otto.baseUrl` (or --base-url),
 * so the same binary points at localhost, dev, or prod by configuration.
 */
import { Command } from 'commander'
import { runCommand, type RunOptions } from './commands/run.js'
import { reportCommand, type ReportOptions } from './commands/report.js'

const program = new Command()

program
  .name('otto-bakeoff')
  .description('Run the same OttoTester tests under different LLM models and compare them.')
  .version('0.0.1')

program
  .command('run')
  .description('Run the bake-off sweep and write results.csv.')
  .option('-c, --config <path>', 'config file', 'bakeoff.config.json')
  .option('--base-url <url>', "override the instance URL (otto.baseUrl) from the config")
  .option('-o, --out <dir>', 'override the output directory (output.dir) from the config')
  .option('--dry-run', 'show the plan and exit without launching any runs')
  .option('-y, --yes', 'skip the confirmation prompt')
  .action(async (opts: RunOptions) => {
    await runCommand(opts)
  })

program
  .command('report')
  .description('Build a date-stamped report HTML from results.csv (no runs launched).')
  .option('-c, --config <path>', 'config file', 'bakeoff.config.json')
  .option('-o, --out <dir>', 'override the output directory (output.dir) from the config')
  .action((opts: ReportOptions) => {
    reportCommand(opts)
  })

program.parseAsync(process.argv).catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
  process.exitCode = 1
})
