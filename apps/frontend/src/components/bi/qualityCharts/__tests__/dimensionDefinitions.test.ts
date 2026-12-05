/**
 * Locks the dimension-definitions map to the current rubric.
 * The map is the single source the tooltips read; this test is the
 * guard that it stays in step with the server-side dimension set and
 * composite weights (planner 3, generator 5, healer 4; weights summing
 * to 100 per stage). A removed dimension reappearing, or a weight
 * drifting from the real `*_WEIGHTS`, is a lie on the screen — caught
 * here.
 */
import { describe, it, expect } from 'vitest'
import {
  DIMENSION_DEFINITIONS,
  PLANNER_DIMENSION_IDS,
  GENERATOR_DIMENSION_IDS,
  HEALER_DIMENSION_IDS,
  CANDIDATE_DIMENSION_IDS,
  type DimensionId,
} from '../dimensionDefinitions'

const sumWeights = (ids: readonly DimensionId[]) =>
  ids.reduce((a, id) => a + DIMENSION_DEFINITIONS[id].weight, 0)

describe('dimensionDefinitions (current set)', () => {
  it('has exactly the set: planner 3, generator 5, healer 4, candidate 2', () => {
    expect(PLANNER_DIMENSION_IDS).toHaveLength(3)
    expect(GENERATOR_DIMENSION_IDS).toHaveLength(5)
    expect(HEALER_DIMENSION_IDS).toHaveLength(4)
    expect(CANDIDATE_DIMENSION_IDS).toHaveLength(2)
    const all = [
      ...PLANNER_DIMENSION_IDS,
      ...GENERATOR_DIMENSION_IDS,
      ...HEALER_DIMENSION_IDS,
      ...CANDIDATE_DIMENSION_IDS,
    ]
    // The map's keys are exactly the four stages' ids — nothing extra,
    // nothing missing.
    expect(Object.keys(DIMENSION_DEFINITIONS).sort()).toEqual([...all].sort())
  })

  it('does not carry a dimension removed from the rubric', () => {
    expect(DIMENSION_DEFINITIONS).not.toHaveProperty('instructionAdherence')
    expect(DIMENSION_DEFINITIONS).not.toHaveProperty('robustnessImprovement')
    expect(DIMENSION_DEFINITIONS).not.toHaveProperty('coverageContribution')
  })

  it('each stage’s weights sum to 100 and match the server composites', () => {
    expect(sumWeights(PLANNER_DIMENSION_IDS)).toBe(100)
    expect(sumWeights(GENERATOR_DIMENSION_IDS)).toBe(100)
    expect(sumWeights(HEALER_DIMENSION_IDS)).toBe(100)
    expect(sumWeights(CANDIDATE_DIMENSION_IDS)).toBe(100)
    // Spot-check the load-bearing weights against PQI/TQI/HQI/CQI_WEIGHTS.
    expect(DIMENSION_DEFINITIONS.objectiveCompletion.weight).toBe(40)
    expect(DIMENSION_DEFINITIONS.oracleQuality.weight).toBe(35)
    expect(DIMENSION_DEFINITIONS.behaviorCorrectness.weight).toBe(30)
    expect(DIMENSION_DEFINITIONS.repairCorrectness.weight).toBe(35)
    expect(DIMENSION_DEFINITIONS.requirementsFidelity.weight).toBe(60)
    expect(DIMENSION_DEFINITIONS.testability.weight).toBe(40)
  })

  it('has exactly one validation dimension per stage; the rest verification', () => {
    for (const ids of [PLANNER_DIMENSION_IDS, GENERATOR_DIMENSION_IDS, HEALER_DIMENSION_IDS, CANDIDATE_DIMENSION_IDS]) {
      const validation = ids.filter(id => DIMENSION_DEFINITIONS[id].kind === 'validation')
      expect(validation).toHaveLength(1)
    }
  })

  it("describes the plan review's objective score as one test's, not the whole plan's", () => {
    expect(DIMENSION_DEFINITIONS.objectiveCompletion.plainDescription).toMatch(/^Is this test aimed at/)
    expect(DIMENSION_DEFINITIONS.objectiveCompletion.plainDescription).not.toMatch(/the plan/i)
  })

  it('every dimension has a Sentence-case label and a plain description', () => {
    for (const def of Object.values(DIMENSION_DEFINITIONS)) {
      expect(def.label.length).toBeGreaterThan(0)
      expect(def.plainDescription.length).toBeGreaterThan(10)
      // No camelCase schema id leaking through as a user-facing label.
      expect(def.label).not.toMatch(/[a-z][A-Z]/)
    }
  })

  it('labels use plain words, not test-theory terms', () => {
    expect(Object.fromEntries(Object.entries(DIMENSION_DEFINITIONS).map(([id, d]) => [id, d.label]))).toMatchObject({
      objectiveCompletion: 'Covers test objective',
      behaviorCorrectness: 'Covers test objective',
      oracleQuality: 'Strong checks',
      stepExecutability: 'Steps can run',
      flakeResistance: 'Reliable on re-runs',
      locatorStrategy: 'Finds elements reliably',
      intentPreservation: 'Covers test objective',
      repairCorrectness: 'Fixes the real cause',
      oraclePreservation: 'Checks not weakened',
      patchMinimality: 'Makes the smallest needed change',
      assertionQuality: 'Strong checks',
      maintainability: 'Easy to maintain',
    })
    for (const def of Object.values(DIMENSION_DEFINITIONS)) {
      expect(def.label).not.toMatch(/oracle|executability|minimality|,/i)
    }
  })
})
