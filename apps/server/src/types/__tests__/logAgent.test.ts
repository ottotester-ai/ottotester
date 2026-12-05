/**
 * Log-agent attribution.
 *
 * `orchestrator.log()` stamps every run-log entry with a `LogAgent`
 * tag via `resolveLogAgent(agentOverride, progress.phase)`:
 *   - no override  → the tag is derived from the run phase (`phaseToAgent`)
 *   - an override  → that tag wins, regardless of phase
 *
 * The override exists for the two agents that run *inside* another
 * phase — the `auditor` (runs inside planning / generation / healing)
 * and `rag` hint retrieval (runs inside agent phases) — which the
 * coarse `progress.phase` alone cannot express. `log()` itself is
 * module-private; `resolveLogAgent` is the extracted, directly
 * unit-testable resolution rule it calls.
 */
import { describe, it, expect } from 'vitest'
import { phaseToAgent, resolveLogAgent } from '@server/types/index.js'

describe('phaseToAgent — phase-derived default tag', () => {
  it('maps each phase to its owning agent', () => {
    expect(phaseToAgent('planning')).toBe('planner')
    expect(phaseToAgent('generating')).toBe('generator')
    expect(phaseToAgent('executing')).toBe('executor')
    expect(phaseToAgent('healing')).toBe('healer')
    // `verifying` is the healer re-running its own fixes.
    expect(phaseToAgent('verifying')).toBe('healer')
    // `processing` is hint extraction — runtime agent name `extractor`.
    expect(phaseToAgent('processing')).toBe('extractor')
  })

  it('falls back to `system` for non-agent phases and absent phase', () => {
    expect(phaseToAgent('preparing')).toBe('system')
    expect(phaseToAgent('healed')).toBe('system')
    expect(phaseToAgent(undefined)).toBe('system')
  })

  it('never derives `auditor` or `rag` — they are not phases', () => {
    // The auditor + RAG retrieval run inside another phase, so they
    // can only be attributed via the explicit override, never derived.
    const allPhases = [
      'planning', 'generating', 'executing', 'processing',
      'preparing', 'healing', 'verifying', 'healed', undefined,
    ] as const
    for (const phase of allPhases) {
      expect(phaseToAgent(phase)).not.toBe('auditor')
      expect(phaseToAgent(phase)).not.toBe('rag')
    }
  })
})

describe('resolveLogAgent — override vs phase-derived default', () => {
  it('derives the tag from the phase when no override is passed', () => {
    expect(resolveLogAgent(undefined, 'planning')).toBe('planner')
    expect(resolveLogAgent(undefined, 'generating')).toBe('generator')
    expect(resolveLogAgent(undefined, 'healing')).toBe('healer')
    expect(resolveLogAgent(undefined, undefined)).toBe('system')
  })

  it('an `auditor` override wins over the phase-derived tag', () => {
    // The auditor runs inside planning / generation / healing — without
    // the override its lines would be mis-tagged planner/generator/healer.
    expect(resolveLogAgent('auditor', 'planning')).toBe('auditor')
    expect(resolveLogAgent('auditor', 'generating')).toBe('auditor')
    expect(resolveLogAgent('auditor', 'healing')).toBe('auditor')
  })

  it('a `rag` override wins over the phase-derived tag', () => {
    // RAG hint retrieval runs inside the generator / healer phases —
    // without the override its lines would be mis-tagged with the
    // calling agent.
    expect(resolveLogAgent('rag', 'generating')).toBe('rag')
    expect(resolveLogAgent('rag', 'healing')).toBe('rag')
  })

  it('a `system` override is still honored over the phase tag', () => {
    // The override is unconditional — any explicit tag wins.
    expect(resolveLogAgent('system', 'planning')).toBe('system')
  })
})
