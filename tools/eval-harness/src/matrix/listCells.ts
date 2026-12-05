/**
 * `list-cells` CLI subcommand.
 *
 * Reads the corpus, expands the matrix, and prints an ASCII table of
 * cells. Pure listing — no execution, no I/O beyond reading the corpus
 * directory. Future phases will add an `eval-matrix` subcommand that
 * actually runs each cell.
 *
 * The table format is intentionally simple (pipe-delimited, padded
 * columns) so it copy-pastes cleanly into PR bodies and Slack without
 * needing terminal-color support.
 */
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadConfigs, loadScenarios } from './corpus.js'
import { expandMatrix } from './expand.js'
import type { Cell } from './types.js'

// Anchor the default corpus directory at the repo root, not the CWD —
// `pnpm --filter @ottotester/eval-harness eval list-cells` runs the
// script with CWD set to `tools/eval-harness/`, where
// `research/eval-corpus` doesn't exist. Resolve from the source file
// instead: tools/eval-harness/src/matrix/listCells.ts → ../../../../
// → repo root.
const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const REPO_ROOT = resolve(PACKAGE_ROOT, '..', '..')
const DEFAULT_CORPUS_DIR = resolve(REPO_ROOT, 'research', 'eval-corpus')

export interface ListCellsArgs {
  corpusDir: string
  scenarioIds?: readonly string[]
  configIds?: readonly string[]
}

/** Parse the `list-cells` slice of argv. Caller passes argv WITHOUT the
 * subcommand token — i.e. `argv.slice(1)` if the first positional was
 * `list-cells`. Throws on unknown flags so typos surface loudly. */
export function parseListCellsArgs(argv: readonly string[]): ListCellsArgs {
  const args: Record<string, string> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a || !a.startsWith('--')) continue
    const key = a.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) {
      throw new Error(`--${key} requires a value (got: ${next === undefined ? '<end of args>' : next})`)
    }
    args[key] = next
    i++
  }
  const allowed = new Set(['corpus-dir', 'scenarios', 'configs'])
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) throw new Error(`Unknown flag for list-cells: --${key}`)
  }
  return {
    corpusDir: args['corpus-dir'] ?? DEFAULT_CORPUS_DIR,
    scenarioIds: splitIds(args.scenarios),
    configIds: splitIds(args.configs),
  }
}

function splitIds(raw: string | undefined): readonly string[] | undefined {
  if (raw === undefined) return undefined
  return raw.split(',').map((s) => s.trim()).filter((s) => s.length > 0)
}

/** Render a cell list as an ASCII table.
 *
 * Columns: configSlug | scenarioSlug | maxTests | models.
 * `models` is collapsed to `planner|generator|healer|auditor` so the
 * row stays single-line even when each is a long model id. */
export function renderCellsTable(cells: readonly Cell[]): string {
  const headers = ['configSlug', 'scenarioSlug', 'maxTests', 'models (planner|generator|healer|auditor)']
  const rows: string[][] = cells.map((c) => [
    c.configId,
    c.scenarioId,
    String(c.expectedTestCases),
    `${c.models.planner}|${c.models.generator}|${c.models.healer}|${c.models.auditor}`,
  ])
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => r[i]!.length)),
  )
  const formatRow = (cells: string[]): string =>
    cells.map((v, i) => v.padEnd(widths[i]!)).join(' | ')
  const sep = widths.map((w) => '-'.repeat(w)).join('-+-')
  const lines = [formatRow(headers), sep, ...rows.map(formatRow)]
  return lines.join('\n')
}

/** Run the `list-cells` subcommand: load the corpus, expand, render. */
export function runListCells(args: ListCellsArgs, log: (msg: string) => void = console.log): Cell[] {
  const corpusDir = resolve(args.corpusDir)
  const scenarios = loadScenarios(resolve(corpusDir, 'scenarios'))
  const configs = loadConfigs(resolve(corpusDir, 'configs'))
  const cells = expandMatrix(scenarios, configs, {
    scenarios: args.scenarioIds,
    configs: args.configIds,
  })
  log(renderCellsTable(cells))
  log(`\nTotal: ${cells.length} cells`)
  return cells
}
