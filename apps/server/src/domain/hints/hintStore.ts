/**
 * HintStore - Phase-aware, capped storage for hints.
 *
 * Stores hints per phase (generation, execution, healing) with:
 * - Deduplication by error fingerprint
 * - Hit count tracking for relevance
 * - Capped storage (20 per phase)
 * - Prompt formatting (top 10 by relevance)
 */

import type { Hint, Phase, StoredHints } from './types.js'

const MAX_PER_PHASE = 20
const MAX_IN_PROMPT = 10

export class HintStore {
  private hints: Map<Phase, Hint[]>
  private dirty = false

  constructor(initialHints?: Partial<StoredHints>) {
    this.hints = new Map([
      ['generation', initialHints?.generation ? [...initialHints.generation] : []],
      ['execution', initialHints?.execution ? [...initialHints.execution] : []],
      ['healing', initialHints?.healing ? [...initialHints.healing] : []],
    ])
  }

  /**
   * Add a hint to the store.
   * If a hint with the same fingerprint exists, increment its hitCount.
   * Returns true if a new hint was added, false if an existing one was updated.
   */
  add(phase: Phase, hint: Omit<Hint, 'hitCount' | 'createdAt'>): boolean {
    const phaseList = this.hints.get(phase)!
    const existing = phaseList.find(l => l.errorFingerprint === hint.errorFingerprint)

    if (existing) {
      existing.hitCount++
      this.dirty = true
      return false
    }

    const newHint: Hint = {
      ...hint,
      phase,
      hitCount: 1,
      createdAt: new Date(),
    }

    phaseList.push(newHint)
    this.dirty = true

    // Cap: keep top by hitCount if over limit
    if (phaseList.length > MAX_PER_PHASE) {
      phaseList.sort((a, b) => b.hitCount - a.hitCount)
      phaseList.splice(MAX_PER_PHASE)
    }

    return true
  }

  /**
   * Get hints formatted for prompt injection.
   * Returns top 10 by hitCount, then by recency.
   */
  getForPrompt(phase: Phase): string {
    const phaseList = this.hints.get(phase) || []

    if (!phaseList.length) return ''

    const sorted = [...phaseList]
      .sort((a, b) => {
        // Primary: hitCount (higher = more relevant)
        if (b.hitCount !== a.hitCount) return b.hitCount - a.hitCount
        // Secondary: recency
        return b.createdAt.getTime() - a.createdAt.getTime()
      })
      .slice(0, MAX_IN_PROMPT)

    const lines = sorted.map((l, i) => `${i + 1}. [${l.category}] ${l.text}`)

    return `## Hints from Previous Failures

The following hints were learned from past failures. Apply them to avoid repeating mistakes:

${lines.join('\n')}`
  }

  /**
   * Get all hints for a phase (for persistence).
   */
  getHints(phase: Phase): Hint[] {
    return this.hints.get(phase) || []
  }

  /**
   * Get all hints across all phases (for persistence).
   */
  getAllHints(): StoredHints {
    return {
      generation: [...this.hints.get('generation')!],
      execution: [...this.hints.get('execution')!],
      healing: [...this.hints.get('healing')!],
    }
  }

  /**
   * Check if the store has been modified.
   */
  isDirty(): boolean {
    return this.dirty
  }

  /**
   * Mark the store as clean (after persistence).
   */
  markClean(): void {
    this.dirty = false
  }

  /**
   * Get total hint count across all phases.
   */
  get totalCount(): number {
    return (
      this.hints.get('generation')!.length +
      this.hints.get('execution')!.length +
      this.hints.get('healing')!.length
    )
  }

  /**
   * Get hint count for a specific phase.
   */
  getCount(phase: Phase): number {
    return this.hints.get(phase)!.length
  }
}
