/**
 * Corpus loader for the matrix-sweep eval mode.
 *
 * Reads scenario and config JSON files off disk, validates each against
 * the documented schema, and returns typed arrays. Validation errors
 * always name both the offending file and the failing field so the
 * operator can fix the source file directly without spelunking through
 * a stack trace.
 *
 * No JSON Schema library — the shape is small and the errors we want
 * to surface are specific (which file, which field). A hand-rolled
 * validator gives us those messages cheaply.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import type { Config, Scenario } from './types.js'

/** Default cap when a scenario omits `maxTestCases`. Mirrors the
 * matching language in the type definition. */
export const DEFAULT_MAX_TEST_CASES = 3

/** Read every `*.json` file in `dir` (non-recursive), validate it as a
 * `Scenario`, and return them sorted by `id` for stable matrix output.
 *
 * Throws with a clear message if the directory doesn't exist, if any
 * file fails to parse as JSON, or if any required field is missing or
 * the wrong type. Duplicate ids across files also throw.
 */
export function loadScenarios(dir: string): Scenario[] {
  const entries = readJsonDir(dir, 'scenarios')
  const scenarios: Scenario[] = []
  for (const { path, raw } of entries) {
    scenarios.push(validateScenario(raw, path))
  }
  assertUniqueIds(scenarios, 'scenario')
  return scenarios.sort((a, b) => a.id.localeCompare(b.id))
}

/** Read every `*.json` file in `dir` (non-recursive), validate it as a
 * `Config`, and return them sorted by `id` for stable matrix output.
 *
 * Same error-surface contract as `loadScenarios`. */
export function loadConfigs(dir: string): Config[] {
  const entries = readJsonDir(dir, 'configs')
  const configs: Config[] = []
  for (const { path, raw } of entries) {
    configs.push(validateConfig(raw, path))
  }
  assertUniqueIds(configs, 'config')
  return configs.sort((a, b) => a.id.localeCompare(b.id))
}

interface RawEntry {
  path: string
  raw: unknown
}

function readJsonDir(dir: string, label: string): RawEntry[] {
  let stat: ReturnType<typeof statSync>
  try {
    stat = statSync(dir)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      throw new Error(`${label} directory does not exist: ${dir}`)
    }
    throw new Error(`Failed to stat ${label} directory ${dir}: ${(err as Error).message}`)
  }
  if (!stat.isDirectory()) {
    throw new Error(`${label} path is not a directory: ${dir}`)
  }
  const files = readdirSync(dir)
    .filter((f) => f.toLowerCase().endsWith('.json'))
    .sort()
  if (files.length === 0) {
    throw new Error(`${label} directory contains no .json files: ${dir}`)
  }
  return files.map((f) => {
    const path = join(dir, f)
    const text = readFileSync(path, 'utf8')
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch (err) {
      throw new Error(`Failed to parse ${path} as JSON: ${(err as Error).message}`)
    }
    return { path, raw }
  })
}

function validateScenario(raw: unknown, path: string): Scenario {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`${path}: scenario must be a JSON object`)
  }
  const obj = raw as Record<string, unknown>
  const id = requireString(obj, 'id', path)
  const intent = requireString(obj, 'intent', path)
  const variantName = requireString(obj, 'variantName', path)
  const siteUrl = requireString(obj, 'siteUrl', path)
  let maxTestCases: number | undefined
  if (obj.maxTestCases !== undefined) {
    if (typeof obj.maxTestCases !== 'number' || !Number.isInteger(obj.maxTestCases) || obj.maxTestCases <= 0) {
      throw new Error(`${path}: field 'maxTestCases' must be a positive integer`)
    }
    maxTestCases = obj.maxTestCases
  }
  return {
    id,
    intent,
    variantName,
    siteUrl,
    ...(maxTestCases !== undefined ? { maxTestCases } : {}),
  }
}

function validateConfig(raw: unknown, path: string): Config {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`${path}: config must be a JSON object`)
  }
  const obj = raw as Record<string, unknown>
  const id = requireString(obj, 'id', path)
  if (typeof obj.models !== 'object' || obj.models === null || Array.isArray(obj.models)) {
    throw new Error(`${path}: field 'models' must be an object`)
  }
  const models = obj.models as Record<string, unknown>
  // Validate AND trim each model id. Whitespace-padded ids would
  // otherwise leak through and produce surprising mismatches in
  // filters / duplicate-id guards / future runtime model lookups.
  const trimmed: Record<'planner' | 'generator' | 'healer' | 'auditor', string> = {
    planner: '', generator: '', healer: '', auditor: '',
  }
  for (const role of ['planner', 'generator', 'healer', 'auditor'] as const) {
    const v = models[role]
    if (typeof v !== 'string' || v.trim() === '') {
      throw new Error(`${path}: field 'models.${role}' must be a non-empty string`)
    }
    trimmed[role] = v.trim()
  }
  return {
    id,
    models: trimmed,
  }
}

/** Validate that `obj[field]` is a non-empty string and return the
 * trimmed value. Throws with a `path`-prefixed error on miss. */
function requireString(obj: Record<string, unknown>, field: string, path: string): string {
  const v = obj[field]
  if (typeof v !== 'string' || v.trim() === '') {
    throw new Error(`${path}: field '${field}' must be a non-empty string`)
  }
  return v.trim()
}

function assertUniqueIds(items: { id: string }[], label: string): void {
  const seen = new Map<string, number>()
  for (const item of items) {
    seen.set(item.id, (seen.get(item.id) ?? 0) + 1)
  }
  const dupes = [...seen.entries()].filter(([, n]) => n > 1).map(([id]) => id)
  if (dupes.length > 0) {
    throw new Error(`Duplicate ${label} id(s): ${dupes.join(', ')}`)
  }
}
