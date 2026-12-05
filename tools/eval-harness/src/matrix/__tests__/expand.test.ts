/**
 * Unit tests for the matrix expander.
 *
 * In-memory fixtures only — these tests do not touch disk. Filter
 * semantics, default fallback for `maxTestCases`, and the unknown-id
 * guard are exercised explicitly.
 */
import { describe, expect, it } from 'vitest'

import { expandMatrix } from '../expand.js'
import type { Config, Scenario } from '../types.js'

const SCENARIOS: Scenario[] = [
  {
    id: 'checkout',
    intent: 'Checkout flow.',
    variantName: 'eval-checkout-v1',
    siteUrl: 'https://demo.example.com',
    maxTestCases: 4,
  },
  {
    id: 'search',
    intent: 'Search flow.',
    variantName: 'eval-search-v1',
    siteUrl: 'https://demo.example.com',
  },
]

const CONFIGS: Config[] = [
  {
    id: 'opus-haiku',
    models: {
      planner: 'claude-opus-4-7',
      generator: 'claude-haiku-4-5',
      healer: 'claude-opus-4-7',
      auditor: 'claude-haiku-4-5',
    },
  },
  {
    id: 'sonnet-haiku',
    models: {
      planner: 'claude-sonnet-4-6',
      generator: 'claude-haiku-4-5',
      healer: 'claude-sonnet-4-6',
      auditor: 'claude-haiku-4-5',
    },
  },
]

describe('expandMatrix', () => {
  it('produces every (scenario, config) pair for an unfiltered 2x2 matrix', () => {
    const cells = expandMatrix(SCENARIOS, CONFIGS)
    expect(cells).toHaveLength(4)
    const pairs = cells.map((c) => `${c.scenarioId}/${c.configId}`).sort()
    expect(pairs).toEqual([
      'checkout/opus-haiku',
      'checkout/sonnet-haiku',
      'search/opus-haiku',
      'search/sonnet-haiku',
    ])
  })

  it('falls back to the default expectedTestCases when the scenario omits it', () => {
    const cells = expandMatrix(SCENARIOS, CONFIGS)
    const searchCell = cells.find((c) => c.scenarioId === 'search' && c.configId === 'opus-haiku')!
    const checkoutCell = cells.find((c) => c.scenarioId === 'checkout' && c.configId === 'opus-haiku')!
    expect(searchCell.expectedTestCases).toBe(3)
    expect(checkoutCell.expectedTestCases).toBe(4)
  })

  it('copies the full model set onto every cell', () => {
    const cells = expandMatrix(SCENARIOS, CONFIGS)
    for (const cell of cells) {
      const expected = CONFIGS.find((c) => c.id === cell.configId)!.models
      expect(cell.models).toEqual(expected)
    }
  })

  it('--scenarios filter restricts the scenario axis', () => {
    const cells = expandMatrix(SCENARIOS, CONFIGS, { scenarios: ['search'] })
    expect(cells).toHaveLength(2)
    expect(cells.every((c) => c.scenarioId === 'search')).toBe(true)
  })

  it('--configs filter restricts the config axis', () => {
    const cells = expandMatrix(SCENARIOS, CONFIGS, { configs: ['sonnet-haiku'] })
    expect(cells).toHaveLength(2)
    expect(cells.every((c) => c.configId === 'sonnet-haiku')).toBe(true)
  })

  it('combined filter restricts both axes', () => {
    const cells = expandMatrix(SCENARIOS, CONFIGS, {
      scenarios: ['search'],
      configs: ['sonnet-haiku'],
    })
    expect(cells).toHaveLength(1)
    expect(cells[0]!.scenarioId).toBe('search')
    expect(cells[0]!.configId).toBe('sonnet-haiku')
  })

  it('empty filter arrays are treated as "no filter"', () => {
    const cells = expandMatrix(SCENARIOS, CONFIGS, { scenarios: [], configs: [] })
    expect(cells).toHaveLength(4)
  })

  it('throws when a filter mentions an unknown scenario id', () => {
    expect(() => expandMatrix(SCENARIOS, CONFIGS, { scenarios: ['nope'] })).toThrow(
      /Unknown scenario id.*nope/,
    )
  })

  it('throws when a filter mentions an unknown config id', () => {
    expect(() => expandMatrix(SCENARIOS, CONFIGS, { configs: ['nope'] })).toThrow(
      /Unknown config id.*nope/,
    )
  })

  it('returns an empty array when either axis is empty after filtering', () => {
    const cells = expandMatrix([], CONFIGS)
    expect(cells).toEqual([])
  })
})
