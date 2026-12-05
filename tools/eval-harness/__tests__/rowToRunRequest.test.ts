/**
 * rowToRunRequest unit tests.
 *
 * Verifies:
 *   - applicationId + variantId required-column enforcement
 *   - empty cells fall through (server defaults)
 *   - phases parsed as plus-delimited list
 *   - nested categories.* columns folded into a single object
 */
import { describe, it, expect } from 'vitest'
import { rowToRunRequest } from '../src/index.js'

describe('rowToRunRequest', () => {
  it('throws when applicationId is missing', () => {
    const row = { knob_id: 'x', variantId: 'v' }
    expect(() => rowToRunRequest(row, 'run-1')).toThrow(/applicationId is required/)
  })

  it('throws when variantId is missing', () => {
    const row = { knob_id: 'x', applicationId: 'a' }
    expect(() => rowToRunRequest(row, 'run-1')).toThrow(/variantId is required/)
  })

  it('attaches model/maxTestCases/aiInstructions only when populated', () => {
    const row = {
      knob_id: 'baseline',
      applicationId: 'app-1',
      variantId: 'var-1',
      model: '',
      maxTestCases: '',
      aiInstructions: '',
    }
    const req = rowToRunRequest(row, 'run-1')
    expect(req.applicationId).toBe('app-1')
    expect(req.variant).toEqual({ id: 'var-1' })
    expect(req.model).toBeUndefined()
    expect(req.maxTestCases).toBeUndefined()
    expect(req.aiInstructions).toBeUndefined()
  })

  it('parses phases as a plus-delimited list', () => {
    const row = {
      knob_id: 'v1',
      applicationId: 'app',
      variantId: 'var',
      phases: 'plan+generate+execute+heal',
    }
    const req = rowToRunRequest(row, 'run-1')
    expect(req.phases).toEqual(['plan', 'generate', 'execute', 'heal'])
  })

  it('folds categories.* columns into the categories object', () => {
    const row = {
      knob_id: 'v1',
      applicationId: 'app',
      variantId: 'var',
      'categories.crud': 'true',
      'categories.search': 'false',
      'categories.accessibility': '',
    }
    const req = rowToRunRequest(row, 'run-1')
    expect(req.categories).toEqual({ crud: true, search: false })
  })

  it('rejects non-numeric maxTestCases', () => {
    const row = {
      knob_id: 'x',
      applicationId: 'app',
      variantId: 'var',
      maxTestCases: 'lots',
    }
    expect(() => rowToRunRequest(row, 'run-1')).toThrow(/maxTestCases/)
  })
})
