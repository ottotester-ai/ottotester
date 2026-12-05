/**
 * Study runner — orchestrates the trial loop.
 *
 * Sequential: each trial waits for the previous one to finish before
 * starting. Rationale spelled out in the original issue body —
 * parallel trials would contend on the same Playwright browser + LLM
 * rate limits and add noise to the comparison.
 *
 * Failure tolerance: one bad trial logs + leaves its on-disk
 * artifacts + continues with the next. The runner only aborts on
 * setup failures (Research-org bootstrap, corpus load, output-dir
 * creation) where the whole study can't proceed.
 *
 * Resume / restart: not implemented in v1. A Ctrl-C in the middle of
 * a study leaves whatever trials completed on disk and skips the rest.
 */
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'

import { expandMatrix } from '../matrix/expand.js'
import type { Cell, MatrixFilter, Scenario, Config } from '../matrix/types.js'
import type { StudyApiClient } from './apiClient.js'
import { DEFAULT_STUDIES_DIR, studyTimestampSlug } from './paths.js'
import { findOrCreateResearchOrg } from './researchOrg.js'
import { ScanCache } from './scanCache.js'
import { executeTrial, type TrialContext } from './trial.js'
import type { Trial, TrialResult } from './types.js'
import { writeSummaryCsv, writeTrialArtifacts } from './writer.js'

export interface StudyOptions {
  scenarios: readonly Scenario[]
  configs: readonly Config[]
  filter?: MatrixFilter
  samplesPerTrial: number
  /** Per-trial timeout in seconds (default 1800 = 30 min). */
  timeoutSeconds: number
  /** Poll interval in ms (default 5000 = 5s). */
  pollIntervalMs: number
  /** Where to put `<timestamp>/` directories. Default
   * `<repo>/research/eval-studies/`. */
  outputRoot: string
  log: (line: string) => void
}

export interface StudyOutcome {
  studyDir: string
  results: TrialResult[]
}

export async function runStudy(
  client: StudyApiClient,
  opts: StudyOptions,
): Promise<StudyOutcome> {
  // ── Expand the matrix into the ordered trial list ──
  const cells = expandMatrix(opts.scenarios, opts.configs, opts.filter)
  if (cells.length === 0) {
    throw new Error('No trials matched the filter — nothing to run.')
  }
  const trials = expandTrials(cells, opts.samplesPerTrial)
  opts.log(`Study expanded to ${trials.length} trial(s) (${cells.length} cells × ${opts.samplesPerTrial} sample(s))`)

  // ── Bootstrap study dir + Research org ──
  const stamp = studyTimestampSlug()
  const studyDir = resolve(opts.outputRoot, stamp)
  mkdirSync(studyDir, { recursive: true })
  opts.log(`Study output: ${studyDir}`)

  opts.log('Resolving Research org…')
  const researchOrg = await findOrCreateResearchOrg(client)
  opts.log(`Research org: ${researchOrg.id} (${researchOrg.created ? 'created' : 'existing'})`)

  // ── Trial loop ──
  const scanCache = new ScanCache()
  const ctx: TrialContext = {
    client,
    scanCache,
    researchOrgId: researchOrg.id,
    timeoutSeconds: opts.timeoutSeconds,
    pollIntervalMs: opts.pollIntervalMs,
    log: opts.log,
  }
  const results: TrialResult[] = []
  // Track scan cache hits explicitly. `scanCache.size()` would give us
  // "unique URLs cached" rather than "trials that reused a scan", and
  // preflight-blocked trials never touch the cache — so a derived
  // metric would overstate the savings.
  let scanCacheHits = 0
  for (const trial of trials) {
    opts.log(`\n=== Trial ${results.length + 1}/${trials.length}: ${trial.slug} ===`)
    const hadCache = scanCache.has(trial.cell.scenarioRef.siteUrl)
    const { result, scripts } = await executeTrial(trial, ctx)
    if (hadCache && result.status !== 'preflight-blocked' && result.status !== 'failed') {
      scanCacheHits++
    }
    results.push(result)
    writeTrialArtifacts(studyDir, trial, result, scripts)
    opts.log(`[${trial.slug}] ${result.status}` + (result.composite !== undefined
      ? ` · composite=${result.composite.toFixed(4)}`
      : ''))
  }

  // ── Final summary CSV ──
  writeSummaryCsv(studyDir, results)
  opts.log(`\nSummary written to ${resolve(studyDir, 'summary.csv')}`)

  const completed = results.filter((r) => r.status === 'completed').length
  opts.log(`Completed: ${completed} / ${results.length}`)
  if (scanCache.size() > 0) {
    opts.log(
      `Scan cache: ${scanCache.size()} URL(s) cached, ` +
      `${scanCacheHits} scanner call(s) skipped`,
    )
  }

  return { studyDir, results }
}

/** Cross trials × samples to produce the ordered trial list. */
function expandTrials(cells: readonly Cell[], samplesPerTrial: number): Trial[] {
  const trials: Trial[] = []
  for (const cell of cells) {
    for (let s = 1; s <= samplesPerTrial; s++) {
      trials.push({
        cell,
        sample: s,
        slug: `${cell.scenarioId}__${cell.configId}__sample-${s}`,
      })
    }
  }
  return trials
}

/** Default output root — exported so the CLI's flag default + the
 * fall-through line up. */
export const DEFAULT_OUTPUT_ROOT = DEFAULT_STUDIES_DIR
