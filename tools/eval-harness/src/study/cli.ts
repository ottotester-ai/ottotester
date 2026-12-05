/**
 * CLI dispatch for the `study` subcommand.
 *
 * Parses flags, loads the corpus, constructs the `StudyApiClient`,
 * delegates to `runStudy`. Lives separate from the `tools/eval-harness/`
 * top-level `index.ts` so the subcommand can be unit-tested without
 * exercising the runner's wall-clock + HTTP paths.
 */
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadConfigs, loadScenarios } from '../matrix/corpus.js'
import { StudyApiClient } from './apiClient.js'
import { DEFAULT_STUDIES_DIR } from './paths.js'
import { runStudy, type StudyOutcome } from './runner.js'

export interface StudyCliArgs {
  corpusDir: string
  scenarios?: string[]
  configs?: string[]
  samplesPerTrial: number
  baseUrl: string
  apiToken: string
  timeoutSeconds: number
  pollIntervalSeconds: number
  outputRoot: string
}

const STUDY_DEFAULTS = {
  baseUrl: 'http://localhost:3001',
  timeoutSeconds: 1800,
  pollIntervalSeconds: 5,
  samplesPerTrial: 1,
} as const

/** Parse the `study` subcommand's argv slice (already shifted past
 * the leading `study` token). Throws with a clear message on missing
 * or malformed required flags. */
export function parseStudyArgs(argv: readonly string[]): StudyCliArgs {
  const map: Record<string, string> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    const key = a.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) {
      throw new Error(`--${key} requires a value`)
    }
    map[key] = next
    i++
  }

  const apiToken = (map['api-token'] ?? process.env.OTTOTESTER_API_TOKEN ?? '').trim().replace(/^['"]|['"]$/g, '')
  if (!apiToken) {
    throw new Error('--api-token (or OTTOTESTER_API_TOKEN env var) is required. Mint one at Account → API tokens.')
  }
  const parseList = (v: string | undefined): string[] | undefined =>
    v === undefined ? undefined : v.split(',').map((s) => s.trim()).filter(Boolean)
  const requirePositiveInt = (name: string, raw: string): number => {
    const n = parseInt(raw, 10)
    if (!Number.isFinite(n) || n <= 0) {
      throw new Error(`--${name} must be a positive integer (got '${raw}')`)
    }
    return n
  }

  // Accept both `--corpus-dir` (matches the Phase 1 `list-cells`
  // subcommand) and `--corpus` (shorter alias). Users copying flags
  // between modes shouldn't get tripped up by a one-token difference.
  return {
    corpusDir: map['corpus-dir'] ?? map.corpus ?? defaultCorpusDir(),
    scenarios: parseList(map.scenarios),
    configs: parseList(map.configs),
    samplesPerTrial: map['samples-per-trial']
      ? requirePositiveInt('samples-per-trial', map['samples-per-trial'])
      : STUDY_DEFAULTS.samplesPerTrial,
    baseUrl: map['base-url'] ?? STUDY_DEFAULTS.baseUrl,
    apiToken,
    timeoutSeconds: map.timeout
      ? requirePositiveInt('timeout', map.timeout)
      : STUDY_DEFAULTS.timeoutSeconds,
    pollIntervalSeconds: map['poll-interval']
      ? requirePositiveInt('poll-interval', map['poll-interval'])
      : STUDY_DEFAULTS.pollIntervalSeconds,
    outputRoot: map.output ?? DEFAULT_STUDIES_DIR,
  }
}

/** Run the study end-to-end. Exported (not just called by main()) so
 * an integration test can feed a fake client + bypass argv parsing. */
export async function runStudyCommand(args: StudyCliArgs): Promise<StudyOutcome> {
  const scenarios = loadScenarios(`${args.corpusDir}/scenarios`)
  const configs = loadConfigs(`${args.corpusDir}/configs`)
  const client = new StudyApiClient({ baseUrl: args.baseUrl, apiToken: args.apiToken })
  return runStudy(client, {
    scenarios,
    configs,
    filter: { scenarios: args.scenarios, configs: args.configs },
    samplesPerTrial: args.samplesPerTrial,
    timeoutSeconds: args.timeoutSeconds,
    pollIntervalMs: args.pollIntervalSeconds * 1000,
    outputRoot: args.outputRoot,
    log: (line) => console.log(line),
  })
}

/** Anchor the default corpus dir on the module's own location so
 * `tsx tools/eval-harness/src/index.ts study` works from anywhere.
 * Phase 1's `list-cells` resolves the same way. */
function defaultCorpusDir(): string {
  // .../tools/eval-harness/src/study/ → up to repo root, then research/...
  const here = dirname(fileURLToPath(import.meta.url))
  return resolve(here, '..', '..', '..', '..', 'research', 'eval-corpus')
}
