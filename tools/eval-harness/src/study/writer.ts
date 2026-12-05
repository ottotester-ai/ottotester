/**
 * On-disk artifact writer for the study runner.
 *
 * Two surfaces:
 *   - per-trial directory with `run.json` (the full TrialResult) +
 *     `<numbered-script>.spec.ts` files copied from `testScripts`.
 *   - top-level `summary.csv` with one row per trial.
 *
 * Output paths come from `paths.ts`; this module is pure formatting +
 * fs writes.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

import type { ScriptRow } from './apiClient.js'
import { trialDir } from './paths.js'
import type { Trial, TrialResult } from './types.js'

/** Write one trial's on-disk artifacts. Idempotent: rewrites if the
 * trial is re-run (which the runner doesn't do today, but the
 * writer doesn't assume single-shot). */
export function writeTrialArtifacts(
  studyDir: string,
  trial: Trial,
  result: TrialResult,
  scripts: ScriptRow[],
): void {
  const dir = trialDir(studyDir, trial.cell.scenarioId, trial.cell.configId, trial.sample)
  mkdirSync(dir, { recursive: true })
  writeFileSync(resolve(dir, 'run.json'), JSON.stringify(result, null, 2) + '\n', 'utf8')
  scripts.forEach((script, i) => {
    if (!script.code) return
    // `sanitizeFilename` always strips the `.spec.ts` suffix, so we
    // unconditionally re-append it here — the intermediate slug never
    // ends in `.spec.ts`.
    const nameSlug = sanitizeFilename(script.fileName ?? script.name ?? `test-${i + 1}`)
    const fileName = `${String(i + 1).padStart(2, '0')}-${nameSlug}.spec.ts`
    writeFileSync(resolve(dir, fileName), script.code, 'utf8')
  })
}

/** Columns in `summary.csv`, in stable order. Read sites pivot on
 * the (scenarioId, configId, sample) tuple. */
export const SUMMARY_COLUMNS: readonly string[] = [
  'scenarioId',
  'configId',
  'sample',
  'status',
  'runId',
  'testCount',
  'passed',
  'passRate',
  'costCents',
  'auditScore',
  'composite',
  'wallClockSeconds',
  'errorMessage',
]

/** Build the CSV body from a sequence of TrialResults. Pure — no
 * fs side effect, so callers can pipe into a test assertion.
 *
 * Every string cell goes through `csvEscape` even when the column is
 * "expected" to be safe (e.g. status / runId). The corpus loader only
 * validates that ids are non-empty strings; commas / quotes / newlines
 * in a scenario or config id are technically allowed and would
 * otherwise produce a malformed CSV. Numeric cells use `numCell`
 * which never produces escapable characters, so they go in directly. */
export function buildSummaryCsv(results: readonly TrialResult[]): string {
  const lines = [SUMMARY_COLUMNS.join(',')]
  for (const r of results) {
    const row = [
      csvEscape(r.scenarioId),
      csvEscape(r.configId),
      String(r.sample),
      csvEscape(r.status),
      csvEscape(r.runId ?? ''),
      numCell(r.testCount),
      numCell(r.passed),
      numCell(r.passRate, 4),
      numCell(r.costCents),
      numCell(r.auditScore, 4),
      numCell(r.composite, 6),
      r.wallClockSeconds.toFixed(1),
      csvEscape(r.errorMessage ?? ''),
    ]
    lines.push(row.join(','))
  }
  return lines.join('\n') + '\n'
}

export function writeSummaryCsv(studyDir: string, results: readonly TrialResult[]): void {
  mkdirSync(studyDir, { recursive: true })
  writeFileSync(resolve(studyDir, 'summary.csv'), buildSummaryCsv(results), 'utf8')
}

function numCell(v: number | undefined, decimals?: number): string {
  if (v === undefined) return ''
  if (decimals === undefined) return String(v)
  return v.toFixed(decimals)
}

/** Minimal CSV escape — quotes the value and doubles any embedded
 * quotes when the value contains a comma, quote, or newline. */
function csvEscape(value: string): string {
  if (!/[,"\n\r]/.test(value)) return value
  return `"${value.replace(/"/g, '""')}"`
}

/** Sanitize a name into a filesystem-safe slug. Lowercases, replaces
 * runs of non-alphanumeric with `-`, trims edges. */
function sanitizeFilename(name: string): string {
  const cleaned = name
    .replace(/\.spec\.ts$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned || 'unnamed'
}
