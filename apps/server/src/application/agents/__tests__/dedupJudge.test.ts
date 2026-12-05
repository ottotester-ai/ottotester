/**
 * Dedup judge — unit tests for the pure user-prompt renderer and
 * the exported wiring constants. The adjudicator's decision path (escalate
 * → same/different/uncertain/fail) is exercised against
 * `partitionBySemanticSimilarity` with an injected fake in
 * `semanticDedup.test.ts` — no LLM in tests, per the issue.
 */
import { describe, it, expect, vi } from 'vitest'

// Mock the two collaborators so we can assert what model + temperature
// `buildDedupAdjudicator` hands to the judge. The real runJudge/getActive
// never run (no LLM in tests).
const hoisted = vi.hoisted(() => ({ lastJudgeOpts: undefined as Record<string, unknown> | undefined }))
vi.mock('@server/application/agents/auditor/judge.js', () => ({
  runJudge: vi.fn(async (opts: Record<string, unknown>) => {
    hoisted.lastJudgeOpts = opts
    return { verdict: 'different', reason: 'stub' }
  }),
}))
vi.mock('@server/domain/prompts/promptRepository.js', () => ({
  getActive: vi.fn(async () => ({ body: 'SYSTEM', version: 0, versionId: null, name: 'dedup.judge' })),
  // dedupJudge.prompt.ts calls this at module load — it must exist in the mock.
  registerPromptDefault: vi.fn(),
}))

import {
  buildDedupAdjudicator,
  renderDedupJudgeUserPrompt,
  DEDUP_JUDGE_TOOL_NAME,
  DEDUP_JUDGE_AGENT_LABEL,
} from '@server/application/agents/dedupJudge.js'

describe('renderDedupJudgeUserPrompt', () => {
  it('includes both test names, the score, and the keep-when-in-doubt nudge', () => {
    const out = renderDedupJudgeUserPrompt({
      newCase: { name: 'Search with AND operator', description: 'Two keywords joined by AND' },
      existingName: 'Search with OR operator',
      score: 0.91,
    })
    expect(out).toContain('Search with AND operator')
    expect(out).toContain('Two keywords joined by AND')
    expect(out).toContain('Search with OR operator')
    expect(out).toContain('0.91')
    expect(out).toMatch(/only "same" drops/i)
  })

  it('omits the description line when the new case has none', () => {
    const out = renderDedupJudgeUserPrompt({
      newCase: { name: 'A test' },
      existingName: 'Another test',
      score: 0.9,
    })
    expect(out).not.toMatch(/- description:/)
  })
})

describe('dedup judge wiring constants', () => {
  it('uses a distinct forced-tool name (no collision with the auditor)', () => {
    expect(DEDUP_JUDGE_TOOL_NAME).toBe('submitDedupVerdict')
  })

  it('labels spend to a distinct agent that canonicalizes to "dedupJudge"', () => {
    expect(DEDUP_JUDGE_AGENT_LABEL).toBe('agent:dedupJudge')
    // Mirror tokenTracker.canonicalAgentName (module-private): the first
    // segment after "agent:". This is the key that must be in RUN_AGENTS.
    const canonical = DEDUP_JUDGE_AGENT_LABEL.slice('agent:'.length).split(':')[0]
    expect(canonical).toBe('dedupJudge')
  })
})

describe('buildDedupAdjudicator — model + temperature flow', () => {
  const invoke = async (deps: { model: string; temperature?: number }) => {
    const adjudicate = buildDedupAdjudicator({ ...deps, traceId: 'run-1', billing: { orgId: 'org-test' } })
    await adjudicate({ newCase: { name: 'A' }, existingName: 'B', score: 0.9 })
    return hoisted.lastJudgeOpts!
  }

  it('passes the Deduper model straight through to the judge', async () => {
    const opts = await invoke({ model: 'anthropic:claude-3-5-haiku' })
    expect(opts.model).toBe('anthropic:claude-3-5-haiku')
  })

  it('defaults temperature to 0 when the Deduper temperature is unset (deterministic verdict)', async () => {
    const opts = await invoke({ model: 'x:y' })
    expect(opts.temperature).toBe(0)
  })

  it('uses an explicit dedup-specific temperature when one is set', async () => {
    const opts = await invoke({ model: 'x:y', temperature: 0.5 })
    expect(opts.temperature).toBe(0.5)
  })
})
