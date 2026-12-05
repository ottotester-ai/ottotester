/**
 * Config loading + fail-fast validation. Everything that can be
 * checked WITHOUT touching the instance is checked here, before a single
 * run is launched — a bad config should fail in milliseconds, not after
 * spending money on half a sweep.
 */
import { readFileSync } from 'node:fs'
import { WORKER_AGENTS, type BakeoffConfig, type BakeoffWorkerAgent } from './types.js'

/** Raised for any config problem. Carries a plain, actionable message. */
export class ConfigError extends Error {}

/** The env var holding the personal access token that launches runs.
 * Also a secret, also never read from the config file. */
export const SEED_TOKEN_ENV = 'OTTO_TOKEN'

/** The one credential the CLI needs. Carries its owner's workspace
 * authority, which is enough for everything: seeding, copying a plan,
 * launching, and reading results. */
export function getSeedToken(): string {
  const token = process.env[SEED_TOKEN_ENV]?.trim()
  if (!token) {
    throw new ConfigError(
      `No token. Set ${SEED_TOKEN_ENV} to a personal access token ` +
        `(Account Settings → API tokens).`,
    )
  }
  return token
}

function fail(msg: string): never {
  throw new ConfigError(msg)
}

/** Load + validate a `bakeoff.config.json`. Throws `ConfigError` with a
 * plain message on any problem. */
export function loadConfig(path: string): BakeoffConfig {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    fail(`Can't read config at "${path}". Pass a path with --config, or create bakeoff.config.json.`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    fail(`Config at "${path}" isn't valid JSON: ${err instanceof Error ? err.message : String(err)}`)
  }

  return validateConfig(parsed)
}

/** Validate an already-parsed config object. Exported so tests can drive
 * it without touching the filesystem. */
export function validateConfig(parsed: unknown): BakeoffConfig {
  if (typeof parsed !== 'object' || parsed === null) fail('Config must be a JSON object.')
  const c = parsed as Record<string, unknown>

  // otto.baseUrl
  const otto = c.otto as Record<string, unknown> | undefined
  const baseUrl = typeof otto?.baseUrl === 'string' ? otto.baseUrl.trim() : ''
  if (!baseUrl) fail('otto.baseUrl is required — e.g. "http://localhost:3001" or "https://app.ottotester.ai".')
  try {
    new URL(baseUrl)
  } catch {
    fail(`otto.baseUrl "${baseUrl}" is not a valid URL.`)
  }

  // otto.workspaceId — required, because every route this CLI
  // reaches is workspace-scoped, results included. It lives here rather than
  // in the environment: it is not a secret, and it identifies the target the
  // same way the URL does.
  const workspaceId = typeof otto?.workspaceId === 'string' ? otto.workspaceId.trim() : ''
  if (!workspaceId) {
    fail('otto.workspaceId is required — the id of the workspace this sweep runs in.')
  }

  // tests
  if (!Array.isArray(c.tests) || c.tests.length === 0) fail('tests must be a non-empty array.')
  const tests = c.tests.map((t, i) => {
    const row = t as Record<string, unknown>
    const templateId = typeof row?.templateId === 'string' ? row.templateId.trim() : ''
    if (!templateId) fail(`tests[${i}].templateId is required (the run template to bake off).`)
    const label = typeof row.label === 'string' && row.label.trim() ? row.label.trim() : templateId
    const targetUrlOverride =
      typeof row.targetUrlOverride === 'string' ? row.targetUrlOverride : undefined
    return { templateId, label, targetUrlOverride }
  })

  // sweep
  const sweep = c.sweep as Record<string, unknown> | undefined
  if (!Array.isArray(sweep?.agents) || sweep.agents.length === 0) {
    fail(`sweep.agents must be a non-empty array of: ${WORKER_AGENTS.join(', ')}.`)
  }
  const agents = sweep.agents.map((a, i) => {
    if (a === 'auditor') {
      fail(
        `sweep.agents[${i}] is "auditor", which the bake-off never sweeps — the auditor produces the ` +
          `scores, so it's held fixed (a varying scorer would make quality numbers incomparable).`,
      )
    }
    if (typeof a !== 'string' || !WORKER_AGENTS.includes(a as BakeoffWorkerAgent)) {
      fail(`sweep.agents[${i}] must be one of: ${WORKER_AGENTS.join(', ')}.`)
    }
    return a as BakeoffWorkerAgent
  })
  if (new Set(agents).size !== agents.length) fail('sweep.agents contains duplicates.')
  if (!Array.isArray(sweep?.models) || sweep.models.length === 0) {
    fail('sweep.models must be a non-empty array of "provider:model" strings.')
  }
  const models = sweep.models.map((m, i) => {
    if (typeof m !== 'string' || !m.trim()) fail(`sweep.models[${i}] must be a non-empty string.`)
    const model = (m as string).trim()
    // A model id is a single token; whitespace / a pasted URL is a mistake.
    if (/\s/.test(model)) fail(`sweep.models[${i}] "${model}" contains whitespace — model ids are single tokens.`)
    return model
  })
  if (new Set(models).size !== models.length) fail('sweep.models contains duplicates.')
  const repeats = sweep.repeats
  if (typeof repeats !== 'number' || !Number.isInteger(repeats) || repeats < 1) {
    fail('sweep.repeats must be an integer >= 1.')
  }

  // run (all optional, but if present must be sane)
  const run = (c.run ?? {}) as Record<string, unknown>
  const posInt = (v: unknown, name: string): number | undefined => {
    if (v === undefined) return undefined
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) fail(`run.${name} must be an integer >= 1.`)
    return v
  }
  const runOpts = {
    concurrency: posInt(run.concurrency, 'concurrency'),
    maxTotalRuns: posInt(run.maxTotalRuns, 'maxTotalRuns'),
    maxSpendCents: posInt(run.maxSpendCents, 'maxSpendCents'),
    perRunTimeoutMin: posInt(run.perRunTimeoutMin, 'perRunTimeoutMin'),
  }

  // output
  const output = c.output as Record<string, unknown> | undefined
  const dir = typeof output?.dir === 'string' && output.dir.trim() ? output.dir.trim() : ''
  if (!dir) fail('output.dir is required (where results.csv is written).')

  return {
    otto: { baseUrl, workspaceId },
    tests,
    sweep: { agents, models, repeats },
    run: runOpts,
    output: { dir },
  }
}
