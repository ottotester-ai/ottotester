/**
 * `resolveAgentConfig` — unit tests.
 *
 * Pins the three-layer chain:
 *
 *   1. `request.agentConfig.<agent>.{model,temperature}` (per-run override)
 *   2. `<AGENT>_MODEL` / `<AGENT>_TEMPERATURE` env vars
 *   3. `DEFAULT_MODEL` / `LLM_TEMPERATURE` env vars
 *   4. `OPENAI_MODEL` (deprecated, model-only, warn-once)
 *   5. `'gpt-5.4-mini'` / undefined hardcoded floor
 *
 * Covered for at least 3 agents — `planner` exercises the AgentRunner
 * path, `auditor` exercises the callLlm path, `extractor` exercises
 * the threaded-via-context path. The chain is generic; the per-agent
 * env-prefix derivation is the only piece that varies and the table
 * test below covers all six.
 *
 * The deprecation-warn contract ("fires exactly once per process,
 * only when OPENAI_MODEL is actually selected") gets its own
 * describe block with explicit reset hooks.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  resolveAgentConfig,
  resolveAgentModelEffective,
  resolveSnapshotWindow,
  resolveContextSoftTrimChars,
  resolveGeneratorRetryBudget,
  resolveAgentLlmCallSeconds,
  resolveInlineActionSnapshots,
  AGENT_RUNTIME_CAP_DEFAULTS,
  __resetResolverDeprecationWarn,
  HARDCODED_FALLBACK_MODEL,
  type AgentName,
} from '@server/application/agents/resolveAgentConfig.js'
import { _setCachedAppSettingsForTests } from '@server/db/models/AppSettings.js'

const SAVED_ENV = { ...process.env }

beforeEach(() => {
  // Wipe every env var the chain touches so each test controls its
  // own knobs without inheriting leftover state from the host shell
  // or prior cases. Vitest doesn't isolate process.env between tests.
  for (const key of [
    'DEFAULT_MODEL', 'OPENAI_MODEL', 'LLM_TEMPERATURE',
    'PLANNER_MODEL', 'PLANNER_TEMPERATURE',
    'GENERATOR_MODEL', 'GENERATOR_TEMPERATURE',
    'HEALER_MODEL', 'HEALER_TEMPERATURE',
    'EXTRACTOR_MODEL', 'EXTRACTOR_TEMPERATURE',
    'SCANNER_MODEL', 'SCANNER_TEMPERATURE',
    'AUDITOR_MODEL', 'AUDITOR_TEMPERATURE',
    'CANDIDATE_PROPOSER_MODEL', 'CANDIDATE_PROPOSER_TEMPERATURE',
    'REFINER_MODEL', 'REFINER_TEMPERATURE',
    'SNAPSHOT_WINDOW', 'CONTEXT_SOFT_TRIM_CHARS', 'GENERATOR_RETRY_BUDGET',
    'MAX_AGENT_LLM_CALL_SECONDS',
  ]) {
    delete process.env[key]
  }
  __resetResolverDeprecationWarn()
  // Reset the AppSettings cache so each test controls whether the
  // AppSettings tier participates. Without this, a prior test's
  // _setCachedAppSettingsForTests would bleed in.
  _setCachedAppSettingsForTests(null)
})

afterEach(() => {
  process.env = { ...SAVED_ENV }
  __resetResolverDeprecationWarn()
  _setCachedAppSettingsForTests(null)
})

describe('resolveAgentConfig — model chain', () => {
  it('returns the hardcoded fallback when every env var is unset', () => {
    expect(resolveAgentConfig('planner', {}).model).toBe(HARDCODED_FALLBACK_MODEL)
    expect(HARDCODED_FALLBACK_MODEL).toBe('gpt-5.4-mini')
  })

  it('prefers OPENAI_MODEL (legacy) over the hardcoded fallback', () => {
    process.env.OPENAI_MODEL = 'openai:gpt-4o'
    expect(resolveAgentConfig('planner', {}).model).toBe('openai:gpt-4o')
  })

  it('prefers DEFAULT_MODEL over OPENAI_MODEL', () => {
    process.env.DEFAULT_MODEL = 'anthropic:claude-3-5-haiku-20241022'
    process.env.OPENAI_MODEL = 'openai:gpt-4o' // should be ignored
    expect(resolveAgentConfig('planner', {}).model).toBe('anthropic:claude-3-5-haiku-20241022')
  })

  it('prefers PLANNER_MODEL over DEFAULT_MODEL for the planner agent', () => {
    process.env.DEFAULT_MODEL = 'openai:gpt-4o'
    process.env.PLANNER_MODEL = 'google:gemini-2.0-flash'
    expect(resolveAgentConfig('planner', {}).model).toBe('google:gemini-2.0-flash')
  })

  it('does not cross-talk between agents — GENERATOR_MODEL does not affect planner', () => {
    process.env.DEFAULT_MODEL = 'openai:gpt-4o'
    process.env.GENERATOR_MODEL = 'google:gemini-2.0-flash'
    expect(resolveAgentConfig('planner', {}).model).toBe('openai:gpt-4o')
    expect(resolveAgentConfig('generator', {}).model).toBe('google:gemini-2.0-flash')
  })

  it('prefers per-run agentConfig.<agent>.model over every env var', () => {
    process.env.DEFAULT_MODEL = 'openai:gpt-4o'
    process.env.PLANNER_MODEL = 'google:gemini-2.0-flash'
    const result = resolveAgentConfig('planner', {
      agentConfig: { planner: { model: 'openrouter:anthropic/claude-3.5-sonnet' } },
    })
    expect(result.model).toBe('openrouter:anthropic/claude-3.5-sonnet')
  })

  it('trims whitespace from per-run model and treats empty string as unset', () => {
    process.env.PLANNER_MODEL = 'env-model'
    // Empty string in the request should NOT override env — empty
    // means "client sent a half-filled form", not "use empty model id".
    expect(
      resolveAgentConfig('planner', { agentConfig: { planner: { model: '' } } }).model,
    ).toBe('env-model')
    // Whitespace-only also treated as unset.
    expect(
      resolveAgentConfig('planner', { agentConfig: { planner: { model: '   ' } } }).model,
    ).toBe('env-model')
  })

  it.each<AgentName>(['planner', 'generator', 'healer', 'extractor', 'scanner', 'auditor'])(
    'derives the <AGENT>_MODEL env name from the agent name for %s',
    (agent) => {
      const envName = `${agent.toUpperCase()}_MODEL`
      process.env[envName] = `model-for-${agent}`
      // Set a competing default — the per-agent env must still win.
      process.env.DEFAULT_MODEL = 'should-not-win'
      expect(resolveAgentConfig(agent, {}).model).toBe(`model-for-${agent}`)
    },
  )
})

describe('resolveAgentConfig — temperature chain', () => {
  it('returns undefined when every env var is unset (no hardcoded floor)', () => {
    // The temperature chain deliberately bottoms out at `undefined`
    // — caller passes nothing and AI SDK uses the provider's default.
    expect(resolveAgentConfig('planner', {}).temperature).toBeUndefined()
  })

  it('reads LLM_TEMPERATURE as the global fallback', () => {
    process.env.LLM_TEMPERATURE = '0.7'
    expect(resolveAgentConfig('planner', {}).temperature).toBe(0.7)
  })

  it('prefers PLANNER_TEMPERATURE over LLM_TEMPERATURE', () => {
    process.env.LLM_TEMPERATURE = '0.7'
    process.env.PLANNER_TEMPERATURE = '0.1'
    expect(resolveAgentConfig('planner', {}).temperature).toBe(0.1)
  })

  it('prefers per-run override over every env var', () => {
    process.env.LLM_TEMPERATURE = '0.7'
    process.env.PLANNER_TEMPERATURE = '0.1'
    const result = resolveAgentConfig('planner', {
      agentConfig: { planner: { temperature: 0.5 } },
    })
    expect(result.temperature).toBe(0.5)
  })

  it('accepts temperature 0 (explicit zero — not falsy-coerced to unset)', () => {
    // Scanner has explicit `temperature: 0` semantics — the chain
    // must not collapse `0` to "unset" via truthy-check.
    const result = resolveAgentConfig('scanner', {
      agentConfig: { scanner: { temperature: 0 } },
    })
    expect(result.temperature).toBe(0)
  })

  it('falls back to next layer when env value is non-numeric / NaN', () => {
    process.env.PLANNER_TEMPERATURE = 'not-a-number'
    process.env.LLM_TEMPERATURE = '0.5'
    expect(resolveAgentConfig('planner', {}).temperature).toBe(0.5)
  })

  it('falls back to next layer when env value is Infinity', () => {
    process.env.PLANNER_TEMPERATURE = 'Infinity'
    process.env.LLM_TEMPERATURE = '0.5'
    expect(resolveAgentConfig('planner', {}).temperature).toBe(0.5)
  })

  it('treats whitespace-only env value as unset', () => {
    process.env.PLANNER_TEMPERATURE = '   '
    process.env.LLM_TEMPERATURE = '0.5'
    expect(resolveAgentConfig('planner', {}).temperature).toBe(0.5)
  })

  it('does not cross-talk between agents — AUDITOR_TEMPERATURE does not affect extractor', () => {
    process.env.AUDITOR_TEMPERATURE = '0'
    process.env.LLM_TEMPERATURE = '0.7'
    expect(resolveAgentConfig('extractor', {}).temperature).toBe(0.7)
    expect(resolveAgentConfig('auditor', {}).temperature).toBe(0)
  })
})

describe('resolveAgentConfig — covers AgentRunner / callLlm / extractor call paths', () => {
  // The brief specifically asks: at least 3 agents covering the three
  // load-bearing call paths (planner → AgentRunner, auditor → callLlm,
  // extractor → threaded-via-context). The model + temperature chains
  // above are agent-agnostic; this block double-checks the resolution
  // for each call-path-specific agent.

  it('planner (AgentRunner path) resolves both model and temperature', () => {
    process.env.PLANNER_MODEL = 'anthropic:claude-3-5-haiku-20241022'
    process.env.PLANNER_TEMPERATURE = '0.3'
    const result = resolveAgentConfig('planner', {})
    expect(result.model).toBe('anthropic:claude-3-5-haiku-20241022')
    expect(result.temperature).toBe(0.3)
  })

  it('auditor (callLlm path) resolves both model and temperature', () => {
    process.env.AUDITOR_MODEL = 'openai:gpt-4o-mini'
    process.env.AUDITOR_TEMPERATURE = '0'
    const result = resolveAgentConfig('auditor', {})
    expect(result.model).toBe('openai:gpt-4o-mini')
    expect(result.temperature).toBe(0)
  })

  it('extractor (threaded-via-context path) resolves both model and temperature', () => {
    process.env.EXTRACTOR_MODEL = 'google:gemini-2.0-flash'
    process.env.EXTRACTOR_TEMPERATURE = '0.2'
    const result = resolveAgentConfig('extractor', {})
    expect(result.model).toBe('google:gemini-2.0-flash')
    expect(result.temperature).toBe(0.2)
  })
})

describe('resolveAgentConfig — OPENAI_MODEL deprecation warn', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => { /* silent */ })
  })

  afterEach(() => {
    warnSpy.mockRestore()
  })

  it('fires exactly once per process even across many resolution calls', () => {
    process.env.OPENAI_MODEL = 'openai:gpt-4o'
    // Call the resolver many times — all should hit the legacy
    // branch, but the warn must only fire on the first.
    for (let i = 0; i < 5; i++) {
      resolveAgentConfig('planner', {})
    }
    for (let i = 0; i < 5; i++) {
      resolveAgentConfig('generator', {})
    }
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy.mock.calls[0][0]).toMatch(/OPENAI_MODEL is deprecated/)
  })

  it('does NOT fire when DEFAULT_MODEL is set (legacy branch not taken)', () => {
    // OPENAI_MODEL is present but not the value being used — the warn
    // is gated on the legacy branch actually being SELECTED, not just
    // on the env var being defined.
    process.env.DEFAULT_MODEL = 'anthropic:claude-3-5-haiku-20241022'
    process.env.OPENAI_MODEL = 'openai:gpt-4o'
    resolveAgentConfig('planner', {})
    resolveAgentConfig('auditor', {})
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('does NOT fire when a per-agent env var supplies the model', () => {
    // Per-agent env wins over DEFAULT_MODEL wins over OPENAI_MODEL —
    // OPENAI_MODEL is still defined but the chain stops before it.
    process.env.PLANNER_MODEL = 'google:gemini-2.0-flash'
    process.env.OPENAI_MODEL = 'openai:gpt-4o'
    resolveAgentConfig('planner', {})
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('does NOT fire when a per-run override supplies the model', () => {
    process.env.OPENAI_MODEL = 'openai:gpt-4o'
    resolveAgentConfig('planner', {
      agentConfig: { planner: { model: 'anthropic:claude-3-5-haiku-20241022' } },
    })
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('fires only once across the whole process when OPENAI_MODEL is the selected source', () => {
    // Verify "once per process" rather than "once per call": after the
    // reset hook fires (simulating a fresh process), it should fire
    // again. This pin keeps the latch from being inverted in a future
    // refactor.
    process.env.OPENAI_MODEL = 'openai:gpt-4o'
    resolveAgentConfig('planner', {})
    expect(warnSpy).toHaveBeenCalledTimes(1)
    resolveAgentConfig('planner', {}) // second call — same process
    expect(warnSpy).toHaveBeenCalledTimes(1)
    __resetResolverDeprecationWarn() // simulate fresh process
    resolveAgentConfig('planner', {})
    expect(warnSpy).toHaveBeenCalledTimes(2)
  })
})

describe('resolveAgentConfig — modelSource (pre-flight safeguard)', () => {
  // The matrix runner's pre-flight check refuses to spend LLM cost on
  // a cell that silently inherited a model from a shared fallback.
  // Pin each branch of the chain so a future refactor can't invert
  // the source label without a test failure.

  it('source = "per-run" when the request supplies the model', () => {
    process.env.DEFAULT_MODEL = 'openai:gpt-4o'
    const result = resolveAgentConfig('planner', {
      agentConfig: { planner: { model: 'anthropic:claude-3-5-haiku-20241022' } },
    })
    expect(result.modelSource).toBe('per-run')
  })

  it('source = "per-agent-env" when only <AGENT>_MODEL is set', () => {
    process.env.PLANNER_MODEL = 'google:gemini-2.0-flash'
    process.env.DEFAULT_MODEL = 'openai:gpt-4o' // present, but per-agent wins
    expect(resolveAgentConfig('planner', {}).modelSource).toBe('per-agent-env')
  })

  it('source = "default-env" when only DEFAULT_MODEL is set', () => {
    process.env.DEFAULT_MODEL = 'openai:gpt-4o'
    expect(resolveAgentConfig('planner', {}).modelSource).toBe('default-env')
  })

  it('source = "legacy-env" when only OPENAI_MODEL is set', () => {
    process.env.OPENAI_MODEL = 'openai:gpt-4o'
    expect(resolveAgentConfig('planner', {}).modelSource).toBe('legacy-env')
  })

  it('source = "hardcoded" when nothing in the chain is set', () => {
    expect(resolveAgentConfig('planner', {}).modelSource).toBe('hardcoded')
  })

  it('each agent reports its own source independently', () => {
    // Cross-agent isolation — a per-agent env for one agent must not
    // bleed into another's source label.
    process.env.PLANNER_MODEL = 'google:gemini-2.0-flash'
    process.env.DEFAULT_MODEL = 'openai:gpt-4o'
    expect(resolveAgentConfig('planner', {}).modelSource).toBe('per-agent-env')
    expect(resolveAgentConfig('generator', {}).modelSource).toBe('default-env')
  })

  it('temperature-only per-run override still classifies model source by env chain', () => {
    // The source label tracks the MODEL chain, not temperature. A
    // request that overrides only temperature should still report
    // whatever layer the model came from.
    process.env.PLANNER_MODEL = 'google:gemini-2.0-flash'
    const result = resolveAgentConfig('planner', {
      agentConfig: { planner: { temperature: 0.5 } },
    })
    expect(result.modelSource).toBe('per-agent-env')
  })
})

describe('resolveAgentConfig — proposer cascade (PR-follow-up: model-resolution parity)', () => {
  // Pins the proposer's participation in the standard per-agent
  // cascade. The proposer is the first non-agent-loop entry in
  // `AgentName` — it runs as a one-shot `generateObject` extractor
  // out of `application/candidateProposer/`, not as a multi-turn
  // agent loop — so this block exercises specifically that the
  // resolver treats it the same as planner / generator / etc.
  //
  // The env-var prefix is `CANDIDATE_PROPOSER` (NOT `PROPOSER`) to
  // preserve back-compat with deploys that already set
  // `CANDIDATE_PROPOSER_MODEL` before the cascade widened to cover
  // this agent. Same legacy-name discipline `extractor` →
  // `EXTRACTOR_*` follows.

  it('reads CANDIDATE_PROPOSER_MODEL via the per-agent env tier', () => {
    process.env.DEFAULT_MODEL = 'openai:gpt-4o'
    process.env.CANDIDATE_PROPOSER_MODEL = 'openai:gpt-5.4-mini'
    const r = resolveAgentConfig('proposer', {})
    expect(r.model).toBe('openai:gpt-5.4-mini')
    expect(r.modelSource).toBe('per-agent-env')
  })

  it('reads CANDIDATE_PROPOSER_TEMPERATURE via the per-agent env tier', () => {
    process.env.LLM_TEMPERATURE = '0.7'
    process.env.CANDIDATE_PROPOSER_TEMPERATURE = '0.1'
    const r = resolveAgentConfig('proposer', {})
    expect(r.temperature).toBe(0.1)
    expect(r.temperatureSource).toBe('per-agent-env')
  })

  it('AppSettings doc tier beats CANDIDATE_PROPOSER_MODEL env', () => {
    process.env.CANDIDATE_PROPOSER_MODEL = 'should-be-overridden'
    _setCachedAppSettingsForTests({
      agentModels: { proposer: { provider: 'anthropic', model: 'claude-3-5-haiku' } },
    })
    const r = resolveAgentConfig('proposer', {})
    expect(r.model).toBe('anthropic:claude-3-5-haiku')
    expect(r.modelSource).toBe('app-settings')
  })

  it('AppSettings doc tier beats CANDIDATE_PROPOSER_TEMPERATURE env', () => {
    process.env.CANDIDATE_PROPOSER_TEMPERATURE = '0.9'
    _setCachedAppSettingsForTests({
      agentModels: { proposer: { temperature: 0.0 } },
    })
    const r = resolveAgentConfig('proposer', {})
    expect(r.temperature).toBe(0.0)
    expect(r.temperatureSource).toBe('app-settings')
  })

  it('falls through to DEFAULT_MODEL when neither AppSettings nor CANDIDATE_PROPOSER_MODEL is set', () => {
    process.env.DEFAULT_MODEL = 'openai:gpt-4o'
    const r = resolveAgentConfig('proposer', {})
    expect(r.model).toBe('openai:gpt-4o')
    expect(r.modelSource).toBe('default-env')
  })

  it('falls through to the hardcoded floor when every tier is unset', () => {
    const r = resolveAgentConfig('proposer', {})
    expect(r.model).toBe(HARDCODED_FALLBACK_MODEL)
    expect(r.modelSource).toBe('hardcoded')
  })

  it('does not cross-talk with PLANNER_MODEL — each agent reads its own prefix', () => {
    process.env.PLANNER_MODEL = 'google:gemini-2.0-flash'
    process.env.CANDIDATE_PROPOSER_MODEL = 'openai:gpt-5.4-mini'
    expect(resolveAgentConfig('planner', {}).model).toBe('google:gemini-2.0-flash')
    expect(resolveAgentConfig('proposer', {}).model).toBe('openai:gpt-5.4-mini')
  })
})

describe('resolveAgentConfig — refiner inherits the proposer', () => {
  // The refiner has no independent floor: with no config of its own it must
  // resolve to whatever the proposer resolves to — the earlier behavior,
  // preserved for env- AND Admin-configured proposers (Codex review).
  it('inherits the proposer floor when neither has any config', () => {
    expect(resolveAgentConfig('refiner', {}).model).toBe(resolveAgentConfig('proposer', {}).model)
    expect(resolveAgentConfig('refiner', {}).model).toBe(HARDCODED_FALLBACK_MODEL)
  })

  it('inherits a proposer configured via CANDIDATE_PROPOSER_MODEL (env)', () => {
    process.env.CANDIDATE_PROPOSER_MODEL = 'openai:gpt-4o'
    expect(resolveAgentConfig('refiner', {}).model).toBe('openai:gpt-4o')
  })

  it('inherits a proposer configured via AppSettings (Admin)', () => {
    _setCachedAppSettingsForTests({
      agentModels: { proposer: { provider: 'anthropic', model: 'claude-3-5-haiku' } },
    })
    expect(resolveAgentConfig('refiner', {}).model).toBe('anthropic:claude-3-5-haiku')
  })

  it('REFINER_MODEL overrides the proposer inherit', () => {
    process.env.CANDIDATE_PROPOSER_MODEL = 'openai:gpt-4o'
    process.env.REFINER_MODEL = 'openai:gpt-4o-mini'
    expect(resolveAgentConfig('refiner', {}).model).toBe('openai:gpt-4o-mini')
  })

  it('inherits the proposer temperature (CANDIDATE_PROPOSER_TEMPERATURE); REFINER_TEMPERATURE overrides', () => {
    process.env.CANDIDATE_PROPOSER_TEMPERATURE = '0.4'
    expect(resolveAgentConfig('refiner', {}).temperature).toBe(0.4)
    process.env.REFINER_TEMPERATURE = '0'
    expect(resolveAgentConfig('refiner', {}).temperature).toBe(0)
  })
})

describe('resolveAgentConfig — dedupJudge inherits the planner MODEL, stays deterministic', () => {
  // The Deduper has no independent MODEL floor: with no config of its own it
  // resolves to whatever the planner resolves to. Its TEMPERATURE is the
  // opposite of the refiner's — it defaults to deterministic (unset at the
  // resolver → `buildDedupAdjudicator` coalesces to 0) and NEVER inherits the
  // planner or the global LLM_TEMPERATURE, so a set planner/global temperature
  // can't make a dedup verdict non-reproducible.
  it('inherits the planner MODEL floor when neither has any config', () => {
    expect(resolveAgentConfig('dedupJudge', {}).model).toBe(resolveAgentConfig('planner', {}).model)
    expect(resolveAgentConfig('dedupJudge', {}).model).toBe(HARDCODED_FALLBACK_MODEL)
  })

  it('inherits a planner configured via PLANNER_MODEL (env)', () => {
    process.env.PLANNER_MODEL = 'openai:gpt-4o'
    expect(resolveAgentConfig('dedupJudge', {}).model).toBe('openai:gpt-4o')
  })

  it('inherits a planner configured via AppSettings (Admin)', () => {
    _setCachedAppSettingsForTests({
      agentModels: { planner: { provider: 'anthropic', model: 'claude-3-5-haiku' } },
    })
    expect(resolveAgentConfig('dedupJudge', {}).model).toBe('anthropic:claude-3-5-haiku')
  })

  it('DEDUP_JUDGE_MODEL overrides the planner inherit', () => {
    process.env.PLANNER_MODEL = 'openai:gpt-4o'
    process.env.DEDUP_JUDGE_MODEL = 'openai:gpt-4o-mini'
    expect(resolveAgentConfig('dedupJudge', {}).model).toBe('openai:gpt-4o-mini')
  })

  it('temperature stays unset (→ the judge defaults to 0) when nothing dedup-specific is set', () => {
    const r = resolveAgentConfig('dedupJudge', {})
    expect(r.temperature).toBeUndefined()
    expect(r.temperatureSource).toBe('unset')
  })

  it('does NOT inherit the planner temperature, and does NOT fall through to LLM_TEMPERATURE', () => {
    process.env.PLANNER_TEMPERATURE = '0.9'
    process.env.LLM_TEMPERATURE = '0.7'
    const r = resolveAgentConfig('dedupJudge', {})
    expect(r.temperature).toBeUndefined()
    expect(r.temperatureSource).toBe('unset')
  })

  it('honors a dedup-specific temperature (DEDUP_JUDGE_TEMPERATURE), and per-run beats env', () => {
    process.env.DEDUP_JUDGE_TEMPERATURE = '0.3'
    expect(resolveAgentConfig('dedupJudge', {}).temperature).toBe(0.3)
    expect(
      resolveAgentConfig('dedupJudge', { agentConfig: { dedupJudge: { temperature: 0.5 } } }).temperature,
    ).toBe(0.5)
  })
})

describe('resolveAgentConfig — AppSettings tier (model + temperature)', () => {
  // Models-UI widening: the resolver now consults AppSettings BEFORE
  // the per-agent env var for BOTH model and temperature. analyzer +
  // scanner participate at this tier too (analyzer's AppSettings key
  // maps from the runtime `extractor` agent — the env-var names stayed
  // `EXTRACTOR_*` to avoid breaking existing `.env` files).

  it('AppSettings model beats per-agent env for planner', () => {
    process.env.PLANNER_MODEL = 'should-be-overridden'
    _setCachedAppSettingsForTests({
      agentModels: { planner: { provider: 'anthropic', model: 'claude-3-5-sonnet' } },
    })
    const r = resolveAgentConfig('planner', {})
    expect(r.model).toBe('anthropic:claude-3-5-sonnet')
    expect(r.modelSource).toBe('app-settings')
  })

  it('per-run model still beats AppSettings model', () => {
    _setCachedAppSettingsForTests({
      agentModels: { planner: { provider: 'anthropic', model: 'claude-3-5-sonnet' } },
    })
    const r = resolveAgentConfig('planner', {
      agentConfig: { planner: { model: 'openai:gpt-4o' } },
    })
    expect(r.model).toBe('openai:gpt-4o')
    expect(r.modelSource).toBe('per-run')
  })

  it('AppSettings temperature beats per-agent env temperature', () => {
    process.env.PLANNER_TEMPERATURE = '0.9'
    _setCachedAppSettingsForTests({
      agentModels: { planner: { temperature: 0.2 } },
    })
    const r = resolveAgentConfig('planner', {})
    expect(r.temperature).toBe(0.2)
    expect(r.temperatureSource).toBe('app-settings')
  })

  it('AppSettings temperature beats LLM_TEMPERATURE global env', () => {
    process.env.LLM_TEMPERATURE = '0.9'
    _setCachedAppSettingsForTests({
      agentModels: { generator: { temperature: 0.5 } },
    })
    const r = resolveAgentConfig('generator', {})
    expect(r.temperature).toBe(0.5)
    expect(r.temperatureSource).toBe('app-settings')
  })

  it('per-run temperature still beats AppSettings temperature', () => {
    _setCachedAppSettingsForTests({
      agentModels: { healer: { temperature: 0.2 } },
    })
    const r = resolveAgentConfig('healer', {
      agentConfig: { healer: { temperature: 0.8 } },
    })
    expect(r.temperature).toBe(0.8)
    expect(r.temperatureSource).toBe('per-run')
  })

  it('falls through to per-agent env when AppSettings has no override', () => {
    process.env.AUDITOR_TEMPERATURE = '0'
    _setCachedAppSettingsForTests({ agentModels: {} })
    const r = resolveAgentConfig('auditor', {})
    expect(r.temperature).toBe(0)
    expect(r.temperatureSource).toBe('per-agent-env')
  })

  it('temperatureSource = "default-env" when only LLM_TEMPERATURE is set', () => {
    process.env.LLM_TEMPERATURE = '0.7'
    const r = resolveAgentConfig('planner', {})
    expect(r.temperature).toBe(0.7)
    expect(r.temperatureSource).toBe('default-env')
  })

  it('temperatureSource = "unset" when every tier is empty', () => {
    const r = resolveAgentConfig('planner', {})
    expect(r.temperature).toBeUndefined()
    expect(r.temperatureSource).toBe('unset')
  })

  it('analyzer (runtime AgentName=extractor) reads AppSettings.analyzer for model', () => {
    // The cross-name mapping pinned: the AppSettings key is `analyzer`
    // (matches prompt UI); the runtime agent name is `extractor` (env-var
    // prefix `EXTRACTOR_*` stayed for back-compat). A future refactor that
    // swaps either side without the mapping shim would regress here.
    _setCachedAppSettingsForTests({
      agentModels: { analyzer: { provider: 'google', model: 'gemini-2.0-flash' } },
    })
    const r = resolveAgentConfig('extractor', {})
    expect(r.model).toBe('google:gemini-2.0-flash')
    expect(r.modelSource).toBe('app-settings')
  })

  it('analyzer (runtime AgentName=extractor) STILL reads EXTRACTOR_MODEL as the legacy fallback', () => {
    // Naming wrinkle: AppSettings field is `analyzer`, env var is
    // `EXTRACTOR_MODEL`. With AppSettings unset, the legacy env var
    // must still resolve.
    process.env.EXTRACTOR_MODEL = 'openai:gpt-4o-mini'
    _setCachedAppSettingsForTests({ agentModels: {} })
    const r = resolveAgentConfig('extractor', {})
    expect(r.model).toBe('openai:gpt-4o-mini')
    expect(r.modelSource).toBe('per-agent-env')
  })

  it('scanner reads AppSettings.scanner for model', () => {
    _setCachedAppSettingsForTests({
      agentModels: { scanner: { provider: 'openai', model: 'gpt-5.4-mini' } },
    })
    const r = resolveAgentConfig('scanner', {})
    expect(r.model).toBe('openai:gpt-5.4-mini')
    expect(r.modelSource).toBe('app-settings')
  })

  it('null cache (boot window) falls through to env without error', () => {
    // _setCachedAppSettingsForTests(null) simulates the pre-boot window;
    // every resolver consumer must tolerate `null` cleanly (else the
    // first agent call after a deploy crashes).
    _setCachedAppSettingsForTests(null)
    process.env.PLANNER_MODEL = 'fallback-model'
    process.env.PLANNER_TEMPERATURE = '0.1'
    const r = resolveAgentConfig('planner', {})
    expect(r.model).toBe('fallback-model')
    expect(r.temperature).toBe(0.1)
    expect(r.modelSource).toBe('per-agent-env')
    expect(r.temperatureSource).toBe('per-agent-env')
  })
})

describe('resolveAgentModelEffective — side-effect-free helper', () => {
  // The helper walks the same AppSettings-and-below tiers as
  // `resolveAgentConfig` but accepts no per-run request override and
  // does NOT fire `ensureModelPriced`. Each test pins one tier of the
  // chain and asserts the helper picks the right layer + source label.
  // The deprecation warn for OPENAI_MODEL is still expected to fire
  // when the legacy tier is the one selected — correctness signal, not
  // an observability side effect we can skip.

  it('returns the AppSettings spec when the doc tier is populated', () => {
    // AppSettings beats per-agent env beats default env beats legacy
    // env. Set every lower tier and confirm AppSettings wins.
    process.env.PLANNER_MODEL = 'env-model-should-lose'
    process.env.DEFAULT_MODEL = 'default-should-lose'
    process.env.OPENAI_MODEL = 'legacy-should-lose'
    _setCachedAppSettingsForTests({
      agentModels: { planner: { provider: 'anthropic', model: 'claude-3-5-sonnet' } },
    })
    const r = resolveAgentModelEffective('planner')
    expect(r.model).toBe('anthropic:claude-3-5-sonnet')
    expect(r.modelSource).toBe('app-settings')
  })

  it('returns the per-agent env value when AppSettings is unset', () => {
    process.env.PLANNER_MODEL = 'google:gemini-2.0-flash'
    process.env.DEFAULT_MODEL = 'should-lose'
    const r = resolveAgentModelEffective('planner')
    expect(r.model).toBe('google:gemini-2.0-flash')
    expect(r.modelSource).toBe('per-agent-env')
  })

  it('returns the DEFAULT_MODEL value when AppSettings + per-agent env are unset', () => {
    process.env.DEFAULT_MODEL = 'openai:gpt-4o'
    const r = resolveAgentModelEffective('auditor')
    expect(r.model).toBe('openai:gpt-4o')
    expect(r.modelSource).toBe('default-env')
  })

  it('returns the legacy OPENAI_MODEL value and fires the deprecation warn when it is the selected tier', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => { /* silent */ })
    try {
      process.env.OPENAI_MODEL = 'openai:gpt-4o'
      const r = resolveAgentModelEffective('generator')
      expect(r.model).toBe('openai:gpt-4o')
      expect(r.modelSource).toBe('legacy-env')
      // Deprecation warn IS expected — correctness signal that the
      // operator needs to migrate off the legacy var.
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(warnSpy.mock.calls[0][0]).toMatch(/OPENAI_MODEL is deprecated/)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('returns the hardcoded fallback when every tier is unset', () => {
    const r = resolveAgentModelEffective('scanner')
    expect(r.model).toBe(HARDCODED_FALLBACK_MODEL)
    expect(r.modelSource).toBe('hardcoded')
  })
})

describe('resolveAgentConfig — org/plan tier', () => {
  it('org tier beats AppSettings + env for the model (source "org")', () => {
    process.env.PLANNER_MODEL = 'openai:env-model'
    _setCachedAppSettingsForTests({ agentModels: { planner: { provider: 'openai', model: 'appsettings-model' } } } as never)
    const r = resolveAgentConfig('planner', {}, { planner: { provider: 'anthropic', model: 'org-model' } })
    expect(r.model).toBe('anthropic:org-model')
    expect(r.modelSource).toBe('org')
  })

  it('composes provider:model, and uses model-only when provider is absent', () => {
    expect(resolveAgentConfig('planner', {}, { planner: { provider: 'anthropic', model: 'm' } }).model).toBe('anthropic:m')
    expect(resolveAgentConfig('planner', {}, { planner: { model: 'bare-model' } }).model).toBe('bare-model')
  })

  it('org temperature beats AppSettings + env (source "org")', () => {
    process.env.PLANNER_TEMPERATURE = '0.9'
    const r = resolveAgentConfig('planner', {}, { planner: { model: 'm', temperature: 0.1 } })
    expect(r.temperature).toBe(0.1)
    expect(r.temperatureSource).toBe('org')
  })

  it('ignores an out-of-range org temperature ([0,2] guard) and falls through', () => {
    process.env.PLANNER_TEMPERATURE = '0.7'
    const r = resolveAgentConfig('planner', {}, { planner: { model: 'm', temperature: 5 } })
    expect(r.temperature).toBe(0.7)
    expect(r.temperatureSource).toBe('per-agent-env')
  })

  it('is per-agent sparse — an agent absent from the org map falls through', () => {
    process.env.GENERATOR_MODEL = 'openai:gen-env'
    const orgModels = { planner: { model: 'planner-org' } } // only planner pinned
    expect(resolveAgentConfig('planner', {}, orgModels).model).toBe('planner-org')
    const gen = resolveAgentConfig('generator', {}, orgModels)
    expect(gen.model).toBe('openai:gen-env')
    expect(gen.modelSource).toBe('per-agent-env')
  })

  it('per-run override still beats the org tier', () => {
    const r = resolveAgentConfig('planner', { agentConfig: { planner: { model: 'per-run' } } }, { planner: { model: 'org' } })
    expect(r.model).toBe('per-run')
    expect(r.modelSource).toBe('per-run')
  })

  it('maps the runtime extractor agent to the analyzer org-map key', () => {
    const r = resolveAgentConfig('extractor', {}, { analyzer: { model: 'analyzer-org' } })
    expect(r.model).toBe('analyzer-org')
    expect(r.modelSource).toBe('org')
  })

  it('omitting orgAgentModels leaves resolution unchanged (dormant)', () => {
    process.env.PLANNER_MODEL = 'openai:env-model'
    const r = resolveAgentConfig('planner', {})
    expect(r.model).toBe('openai:env-model')
    expect(r.modelSource).toBe('per-agent-env')
  })

  it('resolveAgentModelEffective honors the org tier (pricing-coverage path)', () => {
    const r = resolveAgentModelEffective('planner', { planner: { model: 'org-model' } })
    expect(r.model).toBe('org-model')
    expect(r.modelSource).toBe('org')
  })
})

describe('agent runtime caps cascade', () => {
  // Each cap: AppSettings doc → matching env var → built-in default.
  // beforeEach already wipes the three env vars and nulls the cache.

  it('falls back to the built-in default when neither doc nor env is set', () => {
    expect(resolveSnapshotWindow()).toBe(AGENT_RUNTIME_CAP_DEFAULTS.snapshotWindow)
    expect(resolveContextSoftTrimChars()).toBe(AGENT_RUNTIME_CAP_DEFAULTS.contextSoftTrimChars)
    expect(resolveGeneratorRetryBudget()).toBe(AGENT_RUNTIME_CAP_DEFAULTS.generatorRetryBudget)
    expect(AGENT_RUNTIME_CAP_DEFAULTS).toEqual({
      snapshotWindow: 3,
      contextSoftTrimChars: 70000,
      generatorRetryBudget: 3,
      llmCallSeconds: 180,
    })
  })

  it('prefers the env var over the built-in default', () => {
    process.env.SNAPSHOT_WINDOW = '1'
    process.env.CONTEXT_SOFT_TRIM_CHARS = '40000'
    process.env.GENERATOR_RETRY_BUDGET = '5'
    expect(resolveSnapshotWindow()).toBe(1)
    expect(resolveContextSoftTrimChars()).toBe(40000)
    expect(resolveGeneratorRetryBudget()).toBe(5)
  })

  it('ignores a non-positive / non-integer env var and falls through to built-in', () => {
    process.env.SNAPSHOT_WINDOW = '0'
    process.env.CONTEXT_SOFT_TRIM_CHARS = 'abc'
    process.env.GENERATOR_RETRY_BUDGET = '-2'
    expect(resolveSnapshotWindow()).toBe(AGENT_RUNTIME_CAP_DEFAULTS.snapshotWindow)
    expect(resolveContextSoftTrimChars()).toBe(AGENT_RUNTIME_CAP_DEFAULTS.contextSoftTrimChars)
    expect(resolveGeneratorRetryBudget()).toBe(AGENT_RUNTIME_CAP_DEFAULTS.generatorRetryBudget)
  })

  it('ignores a sub-floor contextSoftTrimChars from env or doc and falls through', () => {
    // The 1000-char floor is enforced at read time too (not just the PUT
    // validator), so a fat-fingered env var or a hand-written Mongo doc
    // can't make trimming fire on essentially every iteration.
    process.env.CONTEXT_SOFT_TRIM_CHARS = '500'
    expect(resolveContextSoftTrimChars()).toBe(AGENT_RUNTIME_CAP_DEFAULTS.contextSoftTrimChars)
    delete process.env.CONTEXT_SOFT_TRIM_CHARS
    _setCachedAppSettingsForTests({ agentRuntimeCaps: { contextSoftTrimChars: 999 } })
    expect(resolveContextSoftTrimChars()).toBe(AGENT_RUNTIME_CAP_DEFAULTS.contextSoftTrimChars)
    // A value AT the floor is honored.
    _setCachedAppSettingsForTests({ agentRuntimeCaps: { contextSoftTrimChars: 1000 } })
    expect(resolveContextSoftTrimChars()).toBe(1000)
  })

  it('prefers the AppSettings doc tier over the env var', () => {
    process.env.SNAPSHOT_WINDOW = '1'
    process.env.GENERATOR_RETRY_BUDGET = '5'
    _setCachedAppSettingsForTests({
      agentRuntimeCaps: { snapshotWindow: 2, contextSoftTrimChars: 55000, generatorRetryBudget: 4 },
    })
    expect(resolveSnapshotWindow()).toBe(2)
    expect(resolveContextSoftTrimChars()).toBe(55000)
    expect(resolveGeneratorRetryBudget()).toBe(4)
  })

  it('falls through to env when the doc field is absent', () => {
    process.env.SNAPSHOT_WINDOW = '1'
    // Doc pins only the retry budget; the snapshot window should still read env.
    _setCachedAppSettingsForTests({ agentRuntimeCaps: { generatorRetryBudget: 7 } })
    expect(resolveSnapshotWindow()).toBe(1)
    expect(resolveGeneratorRetryBudget()).toBe(7)
  })
})

describe('agent time limit for one model call', () => {
  // Saved value (30–600) → MAX_AGENT_LLM_CALL_SECONDS (any positive whole
  // number) → built-in 180. Reported with its tier for the admin page.

  it('is the built-in 180 when nothing is saved and env is unset', () => {
    expect(resolveAgentLlmCallSeconds()).toEqual({ value: 180, source: 'builtIn' })
  })

  it('uses the env value when nothing is saved, including values under the saved floor', () => {
    process.env.MAX_AGENT_LLM_CALL_SECONDS = '120'
    expect(resolveAgentLlmCallSeconds()).toEqual({ value: 120, source: 'env' })
    process.env.MAX_AGENT_LLM_CALL_SECONDS = '1'
    expect(resolveAgentLlmCallSeconds()).toEqual({ value: 1, source: 'env' })
  })

  it('ignores an env value that is not a positive whole number', () => {
    for (const bad of ['0', '-5', '2.5', 'abc', '300s']) {
      process.env.MAX_AGENT_LLM_CALL_SECONDS = bad
      expect(resolveAgentLlmCallSeconds()).toEqual({ value: 180, source: 'builtIn' })
    }
  })

  it('prefers a saved value over env, at both ends of the range', () => {
    process.env.MAX_AGENT_LLM_CALL_SECONDS = '120'
    _setCachedAppSettingsForTests({ agentRuntimeCaps: { llmCallSeconds: 30 } })
    expect(resolveAgentLlmCallSeconds()).toEqual({ value: 30, source: 'doc' })
    _setCachedAppSettingsForTests({ agentRuntimeCaps: { llmCallSeconds: 600 } })
    expect(resolveAgentLlmCallSeconds()).toEqual({ value: 600, source: 'doc' })
  })

  it('ignores a stored value outside 30–600 and falls through to env, then built-in', () => {
    process.env.MAX_AGENT_LLM_CALL_SECONDS = '120'
    _setCachedAppSettingsForTests({ agentRuntimeCaps: { llmCallSeconds: 29 } })
    expect(resolveAgentLlmCallSeconds()).toEqual({ value: 120, source: 'env' })
    _setCachedAppSettingsForTests({ agentRuntimeCaps: { llmCallSeconds: 601 } })
    expect(resolveAgentLlmCallSeconds()).toEqual({ value: 120, source: 'env' })
    delete process.env.MAX_AGENT_LLM_CALL_SECONDS
    expect(resolveAgentLlmCallSeconds()).toEqual({ value: 180, source: 'builtIn' })
  })
})

describe('resolveAgentModelEffective — skipOwnSetting, the default without the agent’s own model', () => {
  it('leaves out the agent’s own Assignments model and falls back to DEFAULT_MODEL', () => {
    process.env.DEFAULT_MODEL = 'openai:gpt-4o-mini'
    _setCachedAppSettingsForTests({
      agentModels: { planner: { provider: 'anthropic', model: 'claude-3-5-haiku' } },
    })
    expect(resolveAgentModelEffective('planner').model).toBe('anthropic:claude-3-5-haiku')
    expect(resolveAgentModelEffective('planner', undefined, { skipOwnSetting: true }).model).toBe('openai:gpt-4o-mini')
  })

  it('still counts an inherited parent’s own model', () => {
    _setCachedAppSettingsForTests({
      agentModels: {
        planner: { provider: 'anthropic', model: 'claude-3-5-haiku' },
        dedupJudge: { provider: 'openai', model: 'gpt-4o' },
      },
    })
    expect(resolveAgentModelEffective('dedupJudge').model).toBe('openai:gpt-4o')
    expect(resolveAgentModelEffective('dedupJudge', undefined, { skipOwnSetting: true }).model).toBe(
      'anthropic:claude-3-5-haiku',
    )
  })

  it('keeps a per-agent environment model, which is not the agent’s Assignments model', () => {
    process.env.PLANNER_MODEL = 'openai:gpt-4o'
    _setCachedAppSettingsForTests({
      agentModels: { planner: { provider: 'anthropic', model: 'claude-3-5-haiku' } },
    })
    expect(resolveAgentModelEffective('planner', undefined, { skipOwnSetting: true }).model).toBe('openai:gpt-4o')
  })
})

describe('whether action replies carry the page snapshot', () => {
  it('is on when unset, and off only when set to false', () => {
    delete process.env.INLINE_ACTION_SNAPSHOTS_ENABLED
    expect(resolveInlineActionSnapshots()).toBe(true)
    process.env.INLINE_ACTION_SNAPSHOTS_ENABLED = ' False '
    expect(resolveInlineActionSnapshots()).toBe(false)
    process.env.INLINE_ACTION_SNAPSHOTS_ENABLED = 'true'
    expect(resolveInlineActionSnapshots()).toBe(true)
  })
})
