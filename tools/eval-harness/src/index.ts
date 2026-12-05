/**
 * Eval harness entrypoint.
 *
 * Drives a CSV-defined batch of ottotester runs sequentially, captures
 * per-dimension auditor scores for each, and writes a results CSV plus
 * a pairwise-comparison report block.
 *
 * Usage:
 *   pnpm --filter @ottotester/eval-harness eval \
 *     --input knobs.csv --output results.csv \
 *     --base-url http://localhost:3001 \
 *     --api-token 'otto_pat_…'
 *
 * Args:
 *   --input           path to knob CSV
 *   --output          path to write results CSV
 *   --base-url        ottotester API base (default http://localhost:3001)
 *   --api-token       PAT (mint one at Account → API tokens). Falls back
 *                     to the OTTOTESTER_API_TOKEN env var if omitted.
 *                     For back-compat the older raw Cookie shape
 *                     (`better-auth.session_token=…`) is still accepted
 *                     with a deprecation warning — see apiClient.ts.
 *   --poll-interval   seconds between status polls (default 10)
 *   --timeout         per-run max wait in seconds (default 1800 = 30 min)
 *
 * Runs are executed SEQUENTIALLY — pipeline runs contend on the same
 * Playwright browser / LLM rate limits, so parallel execution would
 * make the comparison noisy. Each failed/timed-out run produces a
 * partial output row (knob columns + status=failed) so the operator
 * can see which configurations regressed without losing the whole
 * batch.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { parseCsv, stringifyCsv } from './csv.js'
import { ApiClient, type RunScoresResponse } from './apiClient.js'
import { buildPairwiseComparisons, formatComparisonReport, type EvalResultRow } from './compare.js'
import { parseListCellsArgs, runListCells } from './matrix/listCells.js'
import type { TestRunRequest, PipelinePhase } from './types.js'

interface CliArgs {
  input: string
  output: string
  baseUrl: string
  apiToken: string
  pollIntervalSeconds: number
  timeoutSeconds: number
}

/** Flags that take no value (intentionally empty today — every flag
 * needs a value). Listed explicitly so the value-required check is
 * not silently relaxed if a future bool flag gets added. */
const BOOLEAN_FLAGS = new Set<string>()

function requirePositiveInteger(name: string, raw: string): number {
  const n = parseInt(raw, 10)
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`--${name} must be a positive integer (got '${raw}')`)
  }
  return n
}

function parseArgs(argv: readonly string[]): CliArgs {
  const args: Record<string, string> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a || !a.startsWith('--')) continue
    const key = a.slice(2)
    const next = argv[i + 1]
    const isBoolean = BOOLEAN_FLAGS.has(key)
    if (next === undefined || next.startsWith('--')) {
      if (!isBoolean) {
        throw new Error(`--${key} requires a value (got: ${next === undefined ? '<end of args>' : next})`)
      }
      args[key] = 'true'
    } else {
      args[key] = next
      i++
    }
  }
  if (!args.input) throw new Error('--input is required')
  if (!args.output) throw new Error('--output is required')
  // Token resolution: CLI flag wins, then env var. Trim leading /
  // trailing whitespace (and surrounding quotes) defensively — shell
  // quoting or env files commonly leak a trailing newline or stray
  // space, and the value goes straight into an HTTP header. A Bearer
  // header with internal whitespace is itself invalid, but a leading /
  // trailing strip handles the common copy-paste case without
  // surprising anyone whose token legitimately contains '=' (cookie
  // shape).
  const apiToken = (args['api-token'] ?? process.env.OTTOTESTER_API_TOKEN ?? '')
    .trim()
    .replace(/^['"]|['"]$/g, '')
  if (!apiToken) {
    throw new Error('--api-token is required (or set OTTOTESTER_API_TOKEN). Mint one at Account → API tokens.')
  }
  return {
    input: args.input,
    output: args.output,
    baseUrl: args['base-url'] ?? 'http://localhost:3001',
    apiToken,
    pollIntervalSeconds: requirePositiveInteger('poll-interval', args['poll-interval'] ?? '10'),
    timeoutSeconds: requirePositiveInteger('timeout', args['timeout'] ?? '1800'),
  }
}

/** Convert one CSV row into a `TestRunRequest` body. Empty cells
 * fall through (the server applies its own defaults).
 *
 * Nested `categories.*` columns are folded into the
 * `request.categories` object — same shape the server's
 * `TestCategory` interface expects. The harness validates that
 * `applicationId` + `variantId` columns are present and non-empty
 * since the run can't be authorized without them (the server's
 * `resolveStartRunWorkspace` middleware reads `variant.id` to
 * resolve workspace tenancy). */
export function rowToRunRequest(
  row: Record<string, string>,
  runId: string,
): TestRunRequest {
  const applicationId = (row.applicationId ?? '').trim()
  const variantId = (row.variantId ?? '').trim()
  if (!applicationId) {
    throw new Error(`Row ${row.knob_id || '<no knob_id>'}: applicationId is required`)
  }
  if (!variantId) {
    throw new Error(`Row ${row.knob_id || '<no knob_id>'}: variantId is required`)
  }

  const req: TestRunRequest = {
    id: runId,
    applicationId,
    variant: { id: variantId },
  }

  const model = (row.model ?? '').trim()
  if (model) req.model = model

  const aiInstructions = (row.aiInstructions ?? '').trim()
  if (aiInstructions) req.aiInstructions = aiInstructions

  const maxTestCases = (row.maxTestCases ?? '').trim()
  if (maxTestCases) {
    const n = parseInt(maxTestCases, 10)
    if (!Number.isFinite(n)) {
      throw new Error(`Row ${row.knob_id}: maxTestCases must be an integer (got '${maxTestCases}')`)
    }
    req.maxTestCases = n
  }

  const phases = (row.phases ?? '').trim()
  if (phases) {
    const VALID_PHASES: ReadonlySet<PipelinePhase> = new Set(['plan', 'generate', 'execute', 'heal'])
    const parsed = phases.split('+').map((p) => p.trim()).filter(Boolean)
    for (const p of parsed) {
      if (!VALID_PHASES.has(p as PipelinePhase)) {
        throw new Error(
          `Row ${row.knob_id || '<no knob_id>'}: unknown phase '${p}' (allowed: plan, generate, execute, heal)`,
        )
      }
    }
    req.phases = parsed as PipelinePhase[]
  }

  // Categories live under nested column names like `categories.crud`.
  // Read each known category key and only attach the parent if at
  // least one was set — otherwise let the server's default fall
  // through.
  const categories: Record<string, boolean> = {}
  let anyCategory = false
  for (const k of ['crud', 'search', 'accessibility', 'readability', 'performance'] as const) {
    const raw = (row[`categories.${k}`] ?? '').trim()
    if (raw === '') continue
    categories[k] = raw.toLowerCase() === 'true' || raw === '1'
    anyCategory = true
  }
  if (anyCategory) req.categories = categories

  return req
}

/** Poll a run's status until it reaches a terminal state or the
 * timeout fires. Returns the final progress or `null` when the run
 * 404s after starting (server eventually drops the in-memory entry —
 * we treat that as "the run is over, query scores"). */
async function pollUntilTerminal(
  client: ApiClient,
  runId: string,
  pollIntervalMs: number,
  timeoutMs: number,
  log: (msg: string) => void,
): Promise<{ status: EvalResultRow['status'] }> {
  const start = Date.now()
  let lastPhase: string | undefined
  while (Date.now() - start < timeoutMs) {
    const progress = await client.getRunStatus(runId)
    if (progress === null) {
      // 404 — orchestrator dropped the run from memory. Treat as
      // completed; the scores endpoint will read from Langfuse anyway.
      return { status: 'completed' }
    }
    if (progress.status !== 'running') {
      if (progress.status === 'completed' || progress.status === 'failed' || progress.status === 'cancelled') {
        return { status: progress.status }
      }
      return { status: 'failed' }
    }
    if (progress.phase !== lastPhase) {
      log(`  phase: ${progress.phase ?? '(unknown)'} (${progress.progress ?? 0}%)`)
      lastPhase = progress.phase as string
    }
    await sleep(pollIntervalMs)
  }
  return { status: 'timeout' }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

function generateRunId(): string {
  // crypto.randomUUID is on Node 18+; the runtime here is the same
  // engine the server uses.
  return globalThis.crypto.randomUUID()
}

/** Pull the score envelope into a flat object of per-dimension
 * columns for the output CSV. */
function scoresToColumns(scores: RunScoresResponse): Record<string, string | number> {
  return {
    composite_score: scores.summary.composite.toFixed(4),
    robustness: scores.summary.perDimension.robustness?.toFixed(4) ?? '',
    assertionMateriality: scores.summary.perDimension.assertionMateriality?.toFixed(4) ?? '',
    oracleAlignment: scores.summary.perDimension.oracleAlignment?.toFixed(4) ?? '',
    flakinessRisk: scores.summary.perDimension.flakinessRisk?.toFixed(4) ?? '',
    test_count: scores.summary.testCount,
  }
}

export async function runHarness(args: CliArgs): Promise<EvalResultRow[]> {
  const text = readFileSync(resolve(args.input), 'utf8')
  const { headers: inputHeaders, rows } = parseCsv(text)
  if (rows.length === 0) {
    console.log('No knob rows in input CSV. Nothing to do.')
    return []
  }
  if (!inputHeaders.includes('knob_id')) {
    throw new Error("Input CSV must include a 'knob_id' column")
  }

  const client = new ApiClient({ baseUrl: args.baseUrl, apiToken: args.apiToken })

  const results: EvalResultRow[] = []
  const outputRows: Record<string, string | number>[] = []
  const outputColumns: string[] = [
    ...inputHeaders,
    'run_id',
    'status',
    'composite_score',
    'robustness',
    'assertionMateriality',
    'oracleAlignment',
    'flakinessRisk',
    'test_count',
    'wall_clock_seconds',
  ]

  for (const row of rows) {
    const knobId = row.knob_id || '<unnamed>'
    console.log(`\n=== Running knob: ${knobId} ===`)
    const start = Date.now()
    let runId: string | undefined
    let request: TestRunRequest
    try {
      runId = generateRunId()
      request = rowToRunRequest(row, runId)
    } catch (err) {
      console.error(`  ✗ ${(err as Error).message}`)
      const failed: EvalResultRow = { knobId, status: 'failed' }
      results.push(failed)
      outputRows.push({ ...row, run_id: '', status: 'failed' })
      continue
    }

    try {
      const startRes = await client.startRun(request)
      runId = startRes.runId
      console.log(`  started: runId=${runId}`)
      const terminal = await pollUntilTerminal(
        client,
        runId,
        args.pollIntervalSeconds * 1000,
        args.timeoutSeconds * 1000,
        (msg) => console.log(msg),
      )
      const wallClockSeconds = (Date.now() - start) / 1000
      if (terminal.status !== 'completed') {
        console.log(`  ✗ run ended: ${terminal.status} after ${wallClockSeconds.toFixed(1)}s`)
        results.push({ knobId, status: terminal.status, runId, wallClockSeconds })
        outputRows.push({
          ...row,
          run_id: runId,
          status: terminal.status,
          wall_clock_seconds: wallClockSeconds.toFixed(1),
        })
        continue
      }
      const scores = await client.getRunScores(runId)
      console.log(`  ✓ completed in ${wallClockSeconds.toFixed(1)}s, composite=${scores.summary.composite.toFixed(3)}, tests=${scores.summary.testCount}`)
      const cols = scoresToColumns(scores)
      results.push({
        knobId,
        status: 'completed',
        runId,
        composite: scores.summary.composite,
        perDimension: scores.summary.perDimension,
        testCount: scores.summary.testCount,
        wallClockSeconds,
      })
      outputRows.push({
        ...row,
        run_id: runId,
        status: 'completed',
        ...cols,
        wall_clock_seconds: wallClockSeconds.toFixed(1),
      })
    } catch (err) {
      const wallClockSeconds = (Date.now() - start) / 1000
      console.error(`  ✗ ${(err as Error).message}`)
      results.push({ knobId, status: 'failed', runId, wallClockSeconds })
      outputRows.push({
        ...row,
        run_id: runId ?? '',
        status: 'failed',
        wall_clock_seconds: wallClockSeconds.toFixed(1),
      })
    }
  }

  // Build comparison report and append to output CSV as comment lines
  // prefixed with `#`. CSV consumers typically treat these as
  // unparseable rows; the report is also printed to stdout so it's
  // never hidden by tooling that strips comments.
  const deltas = buildPairwiseComparisons(results)
  const report = formatComparisonReport(deltas)
  console.log('\n' + report)

  const csvBody = stringifyCsv(outputColumns, outputRows)
  const reportComment = report
    .split('\n')
    .map((line) => `# ${line}`)
    .join('\n')
  writeFileSync(resolve(args.output), csvBody + '\n\n' + reportComment + '\n', 'utf8')
  console.log(`\nResults written to ${args.output}`)
  return results
}

// Entry: only run if invoked directly (not when imported by tests).
// `pathToFileURL(argv[1])` normalizes Windows/POSIX drive prefixes so
// the comparison works on both platforms.
//
// Subcommand dispatch:
//   - `list-cells [...]`       → matrix preview
//   - `study [...]`            → full study runner
//   - everything else          → CSV-driven A/B/N runner, the
//                                original mode. We keep this as the
//                                default so existing `--input ...`
//                                invocations don't need to change.
async function main(): Promise<void> {
  try {
    const rawArgs = process.argv.slice(2)
    const first = rawArgs[0]
    if (first === 'list-cells') {
      const args = parseListCellsArgs(rawArgs.slice(1))
      runListCells(args)
      return
    }
    if (first === 'study') {
      const { parseStudyArgs, runStudyCommand } = await import('./study/cli.js')
      const studyArgs = parseStudyArgs(rawArgs.slice(1))
      await runStudyCommand(studyArgs)
      return
    }
    const args = parseArgs(rawArgs)
    await runHarness(args)
  } catch (err) {
    console.error(`[eval-harness] ${(err as Error).message}`)
    process.exit(1)
  }
}

if (process.argv[1]) {
  const { pathToFileURL } = await import('node:url')
  if (pathToFileURL(process.argv[1]).href === import.meta.url) {
    await main()
  }
}
