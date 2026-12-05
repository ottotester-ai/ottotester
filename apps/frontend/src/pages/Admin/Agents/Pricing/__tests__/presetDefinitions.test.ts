/**
 * The preset rules, without mounting the catalog: what a preset replaces, what
 * it keeps, and when it counts as active.
 */
import { describe, it, expect } from 'vitest'
import { activePresetId, applyPreset, catalogPresets, clearPreset } from '../presetDefinitions'
import { barShortfalls } from '@/lib/agentModelSpec'
import { matchesFilters } from '../catalogFilters'
import type { ModelPricingRow } from '@/lib/api'
import type { CatalogFilter } from '../catalogFilters'

const BAR = { minContextTokens: 200_000, needs: ['toolCalling', 'reasoning', 'imageInput'] }
const byId = (id: string) => catalogPresets(BAR).find(p => p.id === id)!

const ORIGIN: CatalogFilter = { id: 'f:origin', field: 'origin', values: ['notExcluded'] }
const NAME: CatalogFilter = { id: 'name', field: 'name', text: 'gpt' }
const COST: CatalogFilter = { id: 'f:cost', field: 'cost', values: ['premium'] }

describe('catalog presets', () => {
  it('builds "Fits every agent" from the bar it is given', () => {
    expect(byId('fitsEveryAgent').conditions).toEqual([
      { id: 'f:toolCalling', field: 'toolCalling', values: ['yes'] },
      { id: 'f:reasoning', field: 'reasoning', values: ['yes'] },
      { id: 'f:vision', field: 'vision', values: ['yes'] },
      { id: 'f:context', field: 'context', op: 'atLeast', value: 200_000 },
    ])
  })

  it('omits "Fits every agent" without a bar', () => {
    expect(catalogPresets(undefined).map(p => p.id)).not.toContain('fitsEveryAgent')
  })

  it('replaces everything but the two toggles and the name search', () => {
    const ALL: CatalogFilter = { id: 'f:availability', field: 'availability', values: ['all'] }
    const next = applyPreset([ORIGIN, ALL, NAME, COST], byId('frontier'))
    expect(next).toEqual([ORIGIN, ALL, NAME, { id: 'f:shortlist', field: 'shortlist', values: ['frontier'] }])
  })

  it('omits "Fits every agent" when the bar names a capability it cannot filter on', () => {
    const presets = catalogPresets({ minContextTokens: 200_000, needs: ['toolCalling', 'somethingNew'] })
    expect(presets.map(p => p.id)).not.toContain('fitsEveryAgent')
  })

  it('"Fits every agent" picks exactly the models the shared bar check passes', () => {
    // The catalog preset and the Assignments chip must never disagree.
    const rows = [
      { toolCalling: true, reasoning: true, imageInput: true, maxInputTokens: 400_000 },
      { toolCalling: true, reasoning: true, imageInput: true, maxInputTokens: 128_000 },
      { toolCalling: true, reasoning: true, imageInput: false, maxInputTokens: 400_000 },
      { toolCalling: true, reasoning: undefined, imageInput: true, maxInputTokens: 400_000 },
      {},
    ].map((r, i) => ({ _id: String(i), namePattern: `x:${i}`, ...r }) as unknown as ModelPricingRow)
    const ctx = { providerOf: () => null, isInUse: () => false }
    const preset = byId('fitsEveryAgent')
    for (const r of rows) {
      expect(matchesFilters(r, preset.conditions, ctx)).toBe(barShortfalls(r, BAR).length === 0)
    }
  })

  it('highlights the picked preset only while the filter row is unchanged', () => {
    const p = byId('inUse')
    const applied = applyPreset([ORIGIN], p)
    const picked = { id: p.id, filters: applied }
    expect(activePresetId(picked, applied)).toBe('inUse')
    // Same conditions in another order still count as unchanged.
    expect(activePresetId(picked, [...applied].reverse())).toBe('inUse')
    // Any chip added, removed or edited, origin and name included, clears it.
    expect(activePresetId(picked, [...applied, COST])).toBeNull()
    expect(activePresetId(picked, applied.filter(f => f.field !== 'origin'))).toBeNull()
    expect(activePresetId(null, applied)).toBeNull()
  })

  it('offers only the four presets, in order', () => {
    expect(catalogPresets(BAR).map(p => p.label)).toEqual(['Fits every agent', 'Otto Curated', 'Frontier', 'In use'])
  })

  it('clears back to origin and name', () => {
    expect(clearPreset([ORIGIN, NAME, COST])).toEqual([ORIGIN, NAME])
  })
})
