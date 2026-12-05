/**
 * Unit tests for the corpus loader.
 *
 * Uses a per-test tmp directory under `os.tmpdir()`. Tests cover the
 * success path, the missing-field surface, the unknown-directory
 * surface, and the duplicate-id guard.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { DEFAULT_MAX_TEST_CASES, loadConfigs, loadScenarios } from '../corpus.js'

let workDir: string

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'eval-corpus-'))
})

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true })
})

function writeScenario(name: string, body: object): string {
  const dir = join(workDir, 'scenarios')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, name)
  writeFileSync(path, JSON.stringify(body), 'utf8')
  return dir
}

function writeConfig(name: string, body: object): string {
  const dir = join(workDir, 'configs')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, name)
  writeFileSync(path, JSON.stringify(body), 'utf8')
  return dir
}

describe('loadScenarios', () => {
  it('loads a valid scenario, applies defaults, and sorts by id', () => {
    const dir = writeScenario('a.json', {
      id: 'search',
      intent: 'Search flow corpus.',
      variantName: 'eval-search-v1',
      siteUrl: 'https://demo.example.com',
      maxTestCases: 5,
    })
    writeScenario('b.json', {
      id: 'checkout',
      intent: 'Checkout flow corpus.',
      variantName: 'eval-checkout-v1',
      siteUrl: 'https://demo.example.com',
    })

    const scenarios = loadScenarios(dir)
    expect(scenarios).toHaveLength(2)
    // Sorted by id: checkout < search
    expect(scenarios[0]!.id).toBe('checkout')
    expect(scenarios[0]!.maxTestCases).toBeUndefined()
    expect(scenarios[1]!.id).toBe('search')
    expect(scenarios[1]!.maxTestCases).toBe(5)
  })

  it('exposes DEFAULT_MAX_TEST_CASES = 3 for matrix consumers', () => {
    expect(DEFAULT_MAX_TEST_CASES).toBe(3)
  })

  it('throws naming both the file and the missing field', () => {
    const dir = writeScenario('bad.json', {
      id: 'search',
      // intent missing
      variantName: 'eval-search-v1',
      siteUrl: 'https://demo.example.com',
    })

    expect(() => loadScenarios(dir)).toThrow(/bad\.json.*'intent'/)
  })

  it('throws when siteUrl is the wrong type', () => {
    const dir = writeScenario('bad.json', {
      id: 'search',
      intent: 'Search flow.',
      variantName: 'eval-search-v1',
      siteUrl: 42,
    })

    expect(() => loadScenarios(dir)).toThrow(/bad\.json.*'siteUrl'/)
  })

  it('throws when maxTestCases is not a positive integer', () => {
    const dir = writeScenario('bad.json', {
      id: 'search',
      intent: 'Search flow.',
      variantName: 'eval-search-v1',
      siteUrl: 'https://demo.example.com',
      maxTestCases: -1,
    })

    expect(() => loadScenarios(dir)).toThrow(/bad\.json.*'maxTestCases'/)
  })

  it('throws with a clear message when the directory does not exist', () => {
    expect(() => loadScenarios(join(workDir, 'nope'))).toThrow(/does not exist/)
  })

  it('throws when no JSON files are present', () => {
    const dir = join(workDir, 'scenarios')
    mkdirSync(dir, { recursive: true })
    expect(() => loadScenarios(dir)).toThrow(/no \.json files/)
  })

  it('rejects duplicate scenario ids across files', () => {
    const dir = writeScenario('a.json', {
      id: 'search',
      intent: 'A',
      variantName: 'v',
      siteUrl: 'https://x',
    })
    writeScenario('b.json', {
      id: 'search',
      intent: 'B',
      variantName: 'v',
      siteUrl: 'https://x',
    })

    expect(() => loadScenarios(dir)).toThrow(/Duplicate scenario id/)
  })
})

describe('loadConfigs', () => {
  it('loads a valid config and sorts by id', () => {
    const dir = writeConfig('a.json', {
      id: 'sonnet-haiku',
      models: {
        planner: 'claude-sonnet-4-6',
        generator: 'claude-haiku-4-5',
        healer: 'claude-sonnet-4-6',
        auditor: 'claude-haiku-4-5',
      },
    })
    writeConfig('b.json', {
      id: 'opus-haiku',
      models: {
        planner: 'claude-opus-4-7',
        generator: 'claude-haiku-4-5',
        healer: 'claude-opus-4-7',
        auditor: 'claude-haiku-4-5',
      },
    })

    const configs = loadConfigs(dir)
    expect(configs).toHaveLength(2)
    expect(configs[0]!.id).toBe('opus-haiku')
    expect(configs[1]!.id).toBe('sonnet-haiku')
    expect(configs[1]!.models.planner).toBe('claude-sonnet-4-6')
  })

  it('throws when a model role is missing', () => {
    const dir = writeConfig('bad.json', {
      id: 'broken',
      models: {
        planner: 'claude-sonnet-4-6',
        generator: 'claude-haiku-4-5',
        // healer missing
        auditor: 'claude-haiku-4-5',
      },
    })

    expect(() => loadConfigs(dir)).toThrow(/bad\.json.*'models\.healer'/)
  })

  it('throws when models is not an object', () => {
    const dir = writeConfig('bad.json', {
      id: 'broken',
      models: 'just a string',
    })

    expect(() => loadConfigs(dir)).toThrow(/bad\.json.*'models'/)
  })

  it('throws with a clear message when the directory does not exist', () => {
    expect(() => loadConfigs(join(workDir, 'nope'))).toThrow(/does not exist/)
  })
})
