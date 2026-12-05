/**
 * Tests for the `list-cells` CLI surface — argv parsing + table
 * rendering. Pure functions; no filesystem. Added to address review
 * feedback.
 */
import { describe, it, expect } from 'vitest'

import { parseListCellsArgs, renderCellsTable } from '../listCells.js'
import type { Cell } from '../types.js'

describe('parseListCellsArgs', () => {
  it('returns the default corpus dir anchored on the repo root when no flag given', () => {
    const args = parseListCellsArgs([])
    // The exact path is computed from import.meta.url at module load;
    // we don't assert the literal absolute path (it differs across
    // machines), only that it's absolute and ends with the expected
    // tail. Anchoring on import.meta means it works regardless of CWD.
    expect(args.corpusDir).toMatch(/[/\\]research[/\\]eval-corpus$/)
    expect(args.scenarioIds).toBeUndefined()
    expect(args.configIds).toBeUndefined()
  })

  it('honors --corpus-dir when provided', () => {
    const args = parseListCellsArgs(['--corpus-dir', '/some/path'])
    expect(args.corpusDir).toBe('/some/path')
  })

  it('parses --scenarios as a comma-separated id list', () => {
    const args = parseListCellsArgs(['--scenarios', 'search,checkout'])
    expect(args.scenarioIds).toEqual(['search', 'checkout'])
  })

  it('parses --configs as a comma-separated id list', () => {
    const args = parseListCellsArgs(['--configs', 'sonnet-haiku,opus-haiku'])
    expect(args.configIds).toEqual(['sonnet-haiku', 'opus-haiku'])
  })

  it('trims whitespace inside the comma-separated id lists', () => {
    const args = parseListCellsArgs(['--scenarios', ' search , checkout '])
    expect(args.scenarioIds).toEqual(['search', 'checkout'])
  })

  it('drops empty entries from the id list (e.g. `,,` or trailing `,`)', () => {
    const args = parseListCellsArgs(['--scenarios', 'search,,checkout,'])
    expect(args.scenarioIds).toEqual(['search', 'checkout'])
  })

  it('throws on an unknown flag', () => {
    expect(() => parseListCellsArgs(['--bogus', 'x'])).toThrow(/Unknown flag/)
  })

  it('throws when a flag is missing its value', () => {
    expect(() => parseListCellsArgs(['--scenarios'])).toThrow(/requires a value/)
  })

  it('throws when a flag is followed by another flag (not a value)', () => {
    expect(() => parseListCellsArgs(['--scenarios', '--configs', 'x'])).toThrow(/requires a value/)
  })

  it('combines multiple flags correctly', () => {
    const args = parseListCellsArgs([
      '--corpus-dir', '/x/y',
      '--scenarios', 'a,b',
      '--configs', 'c',
    ])
    expect(args).toEqual({
      corpusDir: '/x/y',
      scenarioIds: ['a', 'b'],
      configIds: ['c'],
    })
  })
})

describe('renderCellsTable', () => {
  function cell(overrides: Partial<Cell> = {}): Cell {
    return {
      configId: 'sonnet-haiku',
      scenarioId: 'search',
      expectedTestCases: 3,
      models: {
        planner: 'claude-sonnet-4-6',
        generator: 'claude-haiku-4-5',
        healer: 'claude-sonnet-4-6',
        auditor: 'claude-haiku-4-5',
      },
      scenarioRef: { id: 'search' } as Cell['scenarioRef'],
      configRef: { id: 'sonnet-haiku' } as Cell['configRef'],
      ...overrides,
    }
  }

  it('produces a header line, separator, and one row per cell', () => {
    const out = renderCellsTable([cell()])
    const lines = out.split('\n')
    // header + sep + 1 row = 3 lines
    expect(lines).toHaveLength(3)
    expect(lines[0]).toContain('configSlug')
    expect(lines[0]).toContain('scenarioSlug')
    expect(lines[0]).toContain('maxTests')
    expect(lines[0]).toMatch(/models.*planner.*generator.*healer.*auditor/)
  })

  it('renders an empty list as just the header + separator (zero data rows)', () => {
    const out = renderCellsTable([])
    const lines = out.split('\n')
    expect(lines).toHaveLength(2) // header + separator only
    expect(lines[0]).toContain('configSlug')
  })

  it('pads columns so every row aligns to the widest cell in that column', () => {
    const out = renderCellsTable([
      cell({ configId: 'short' }),
      cell({ configId: 'a-much-longer-config-id' }),
    ])
    const lines = out.split('\n').filter(l => !l.match(/^-+/))
    // The configSlug column in every line should have the same prefix width
    // up to the first ' | ' separator.
    const widths = lines.map(l => l.indexOf(' | '))
    expect(widths.every(w => w === widths[0])).toBe(true)
  })

  it('collapses the per-cell models map into a pipe-delimited single column', () => {
    const out = renderCellsTable([cell({
      models: {
        planner: 'gpt-4o',
        generator: 'gpt-4o-mini',
        healer: 'gpt-4o',
        auditor: 'gpt-4o-mini',
      },
    })])
    // Last column should contain all four model ids separated by |
    expect(out).toMatch(/gpt-4o\|gpt-4o-mini\|gpt-4o\|gpt-4o-mini/)
  })

  it('does not crash on cells with very long model ids', () => {
    const long = 'a'.repeat(80)
    const out = renderCellsTable([cell({
      models: { planner: long, generator: long, healer: long, auditor: long },
    })])
    // Just verify it produces output and the row contains the long id.
    expect(out).toContain(long)
  })
})
