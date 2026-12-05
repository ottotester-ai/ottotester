/**
 * Matrix expander for the matrix-sweep eval mode.
 *
 * Pure Cartesian-product function over (scenarios × configs). Optional
 * id filters whittle either axis before the cross. Pure function, no
 * I/O — corpus loading lives in `corpus.ts`.
 */
import { DEFAULT_MAX_TEST_CASES } from './corpus.js'
import type { Cell, Config, MatrixFilter, Scenario } from './types.js'

/** Build the matrix of cells from the loaded corpus.
 *
 * Order is deterministic: scenarios outer (by their input order),
 * configs inner. Filters preserve the input order — `--scenarios b,a`
 * does NOT reorder the output to `[b, a]`; the corpus's own order
 * (sorted by `id` in `loadScenarios`) wins. This keeps matrix runs
 * reproducible across invocations.
 */
export function expandMatrix(
  scenarios: readonly Scenario[],
  configs: readonly Config[],
  filter?: MatrixFilter,
): Cell[] {
  const filteredScenarios = applyIdFilter(scenarios, filter?.scenarios, 'scenario')
  const filteredConfigs = applyIdFilter(configs, filter?.configs, 'config')

  const cells: Cell[] = []
  for (const scenario of filteredScenarios) {
    for (const config of filteredConfigs) {
      cells.push({
        scenarioId: scenario.id,
        configId: config.id,
        expectedTestCases: scenario.maxTestCases ?? DEFAULT_MAX_TEST_CASES,
        models: config.models,
        scenarioRef: scenario,
        configRef: config,
      })
    }
  }
  return cells
}

function applyIdFilter<T extends { id: string }>(
  items: readonly T[],
  ids: readonly string[] | undefined,
  label: string,
): readonly T[] {
  if (!ids || ids.length === 0) return items
  const wanted = new Set(ids)
  const have = new Set(items.map((i) => i.id))
  const missing = [...wanted].filter((id) => !have.has(id))
  if (missing.length > 0) {
    throw new Error(`Unknown ${label} id(s) in filter: ${missing.join(', ')}`)
  }
  return items.filter((i) => wanted.has(i.id))
}
