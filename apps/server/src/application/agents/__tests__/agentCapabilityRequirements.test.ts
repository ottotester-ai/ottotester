/**
 * Tests for the agent capability requirement map + gate.
 *
 * The catalog read is mocked at the `getModelCapabilities` boundary; the
 * requirement map, the admin↔runtime label mapping and the gate's tri-state
 * logic all run for real.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const hoisted = vi.hoisted(() => ({
  getModelCapabilities: vi.fn<(spec: string) => Promise<Record<string, unknown>>>(),
}))

vi.mock('@server/application/agents/getModelCapabilities.js', () => ({
  getModelCapabilities: hoisted.getModelCapabilities,
}))

const {
  AGENT_CAPABILITY_REQUIREMENTS,
  checkAgentModelCapabilities,
  requirementsForAdminAgent,
  capabilityBlockedMessage,
  capabilityOverrideInUseMessage,
} = await import('@server/application/agents/agentCapabilityRequirements.js')
const { ADMIN_AGENT_NAMES } = await import('@server/db/models/AppSettings.js')
const { ADMIN_TO_RUNTIME } = await import('@server/routes/admin/agentModelsAdmin.js')

beforeEach(() => {
  hoisted.getModelCapabilities.mockReset()
  // Default: catalog says nothing. Unknown must never block.
  hoisted.getModelCapabilities.mockResolvedValue({ imageInput: false })
})

describe('requirement map exhaustiveness', () => {
  it('declares every MODEL-ASSIGNABLE agent, not a dashboard rollup', () => {
    // Keyed off ADMIN_AGENT_NAMES deliberately. `RUN_AGENTS` is a BI rollup
    // that omits `scanner` and `proposer` — both assignable — and includes
    // `dedupJudge`, which is not. Using it would have silently skipped two
    // real agents, so this asserts against the assignable set specifically.
    for (const agent of ADMIN_AGENT_NAMES) {
      expect(
        AGENT_CAPABILITY_REQUIREMENTS[agent],
        `${agent} is model-assignable but has no capability declaration`,
      ).toBeDefined()
    }
    // And nothing extra: a declaration for an agent that cannot receive a
    // model assignment is dead weight that will drift.
    expect(Object.keys(AGENT_CAPABILITY_REQUIREMENTS).sort()).toEqual([...ADMIN_AGENT_NAMES].sort())
  })

  it('requires tool calling for the three agent loops and nothing else', () => {
    expect(requirementsForAdminAgent('planner')).toEqual(['toolCalling'])
    expect(requirementsForAdminAgent('generator')).toEqual(['toolCalling'])
    expect(requirementsForAdminAgent('healer')).toEqual(['toolCalling'])
  })

  it('declares the remaining agents as intentionally ungated, not merely absent', () => {
    // An empty `required` is an assertion, not an oversight. Without these
    // entries, "intentionally ungated" and "someone forgot" look identical —
    // to a reader and to the exhaustiveness check above.
    for (const agent of ['analyzer', 'auditor', 'scanner', 'proposer', 'refiner', 'dedupJudge'] as const) {
      expect(requirementsForAdminAgent(agent)).toEqual([])
    }
  })
})

describe('each agent\'s bar', () => {
  // The bar is advisory (a chip and a warning), so it is pinned here as a
  // table: a change to it is a product decision, not a refactor.
  it('puts every agent in one of the three context buckets, with the agreed needs', () => {
    const bars = Object.fromEntries(
      Object.entries(AGENT_CAPABILITY_REQUIREMENTS).map(([agent, d]) => [
        agent,
        { min: d.bar.minContextTokens, needs: [...d.bar.needs] },
      ]),
    )
    expect(bars).toEqual({
      planner: { min: 200_000, needs: ['toolCalling', 'reasoning', 'imageInput'] },
      generator: { min: 200_000, needs: ['toolCalling', 'reasoning', 'imageInput'] },
      healer: { min: 128_000, needs: ['toolCalling', 'reasoning'] },
      proposer: { min: 128_000, needs: [] },
      auditor: { min: 128_000, needs: [] },
      refiner: { min: 64_000, needs: [] },
      analyzer: { min: 64_000, needs: [] },
      scanner: { min: 64_000, needs: [] },
      dedupJudge: { min: 64_000, needs: [] },
    })
  })

  it('leaves the run-time gate on tool calling alone, whatever the bar says', async () => {
    // A model that fails the bar on reasoning or vision must still run: the
    // bar only warns. Only a known `false` on tool calling stops a loop.
    hoisted.getModelCapabilities.mockResolvedValue({ imageInput: false, toolCalling: true })
    expect(await checkAgentModelCapabilities('generator', 'openai:no-vision')).toEqual({ outcome: 'allowed' })
  })
})

describe('admin ↔ runtime label mapping', () => {
  it('resolves the runtime `extractor` to the admin `analyzer` declaration', async () => {
    // The assignment surface says `analyzer`; runtime code says `extractor`.
    // The gate is called from runtime, so it must map back — and it derives
    // that from the existing ADMIN_TO_RUNTIME rather than a second hand-kept
    // table, so the two cannot disagree.
    expect(ADMIN_TO_RUNTIME.analyzer).toBe('extractor')
    hoisted.getModelCapabilities.mockResolvedValue({ imageInput: false, toolCalling: false })
    // `analyzer` requires nothing, so even a model that positively cannot call
    // tools is allowed through under its runtime name.
    expect(await checkAgentModelCapabilities('extractor', 'openrouter:x/y')).toEqual({
      outcome: 'allowed',
    })
  })
})

describe('the gate', () => {
  it('blocks a loop agent whose model positively cannot call tools', async () => {
    hoisted.getModelCapabilities.mockResolvedValue({ imageInput: false, toolCalling: false })
    const result = await checkAgentModelCapabilities('healer', 'openrouter:g/no-tools')
    expect(result).toEqual({
      outcome: 'blocked',
      capability: 'toolCalling',
      modelSpec: 'openrouter:g/no-tools',
    })
  })

  it('allows an UNKNOWN capability — the case that must never block', async () => {
    // A model absent from both upstream catalogs must keep running exactly as
    // it does today. This is why the capability is tri-state and why the
    // fail-safe path leaves it undefined rather than false.
    hoisted.getModelCapabilities.mockResolvedValue({ imageInput: false, toolCalling: undefined })
    expect(await checkAgentModelCapabilities('healer', 'openrouter:unknown/model')).toEqual({
      outcome: 'allowed',
    })
  })

  it('allows a supported model with no override fuss', async () => {
    hoisted.getModelCapabilities.mockResolvedValue({
      imageInput: false,
      toolCalling: true,
      toolCallingUpstream: true,
    })
    expect(await checkAgentModelCapabilities('planner', 'openrouter:good/model')).toEqual({
      outcome: 'allowed',
    })
  })

  it('reports an override only when the override is what rescued it', async () => {
    // Catalog said no, operator said proceed → worth a run-log line, because
    // otherwise the run reads as entirely normal in hindsight.
    hoisted.getModelCapabilities.mockResolvedValue({
      imageInput: false,
      toolCalling: true,
      toolCallingUpstream: false,
    })
    expect(await checkAgentModelCapabilities('generator', 'openrouter:a/b')).toEqual({
      outcome: 'allowed-by-override',
      capability: 'toolCalling',
      modelSpec: 'openrouter:a/b',
    })

    // Unknown upstream + override → NOT an override-rescue. Unknown would have
    // been allowed anyway, so announcing an override would overstate it.
    hoisted.getModelCapabilities.mockResolvedValue({
      imageInput: false,
      toolCalling: true,
      toolCallingUpstream: undefined,
    })
    expect(await checkAgentModelCapabilities('generator', 'openrouter:a/b')).toEqual({
      outcome: 'allowed',
    })
  })

  it('does not read the catalog at all for an agent with no requirements', async () => {
    // Keeps the gate free to call at every seam: no catalog read, no latency,
    // for the four agents that declare nothing.
    const result = await checkAgentModelCapabilities('scanner', 'openrouter:whatever/model')
    expect(result).toEqual({ outcome: 'allowed' })
    expect(hoisted.getModelCapabilities).not.toHaveBeenCalled()
  })

  it('allows an unrecognized runtime agent rather than throwing', async () => {
    // A name with no admin mapping has no declaration to check. This gate must
    // never be the reason a run fails to start. (The Deduper used to be the
    // example here; it has since become model-assignable, so use a name that
    // genuinely has no mapping.)
    expect(await checkAgentModelCapabilities('not-a-real-agent', 'openrouter:a/b')).toEqual({
      outcome: 'allowed',
    })
    expect(hoisted.getModelCapabilities).not.toHaveBeenCalled()
  })
})

describe('operator-facing copy', () => {
  const BANNED = [
    'toolCalling', 'toolCallingUpstream', 'toolCallingOverride',
    'supported_parameters', 'supports_function_calling',
    'capability', 'flag', 'provenance', 'upstream', 'resolver', 'gate', 'catalog',
    'MAX_AGENT_LLM_CALL_SECONDS', 'MAX_COMPLETION_TOKENS',
  ]

  it('names the agent and the resolved model, and points at where to fix it', () => {
    const msg = capabilityBlockedMessage('healer', 'openrouter:moonshotai/kimi-k2.6')
    expect(msg).toContain('healer')
    // The operator needs to know WHICH model to change, not just that
    // something was wrong.
    expect(msg).toContain('openrouter:moonshotai/kimi-k2.6')
    expect(msg).toContain('Global Admin')
  })

  it('never advises raising a timeout or a token cap', () => {
    // A capability problem is fixed by changing the model. Advising the clock
    // is the same wrong instinct as an earlier bug, where an apparent timeout
    // was really TOTP reuse and raising it was actively harmful.
    for (const msg of [
      capabilityBlockedMessage('healer', 'openrouter:a/b'),
      capabilityOverrideInUseMessage('healer', 'openrouter:a/b'),
    ]) {
      expect(msg.toLowerCase()).not.toContain('timeout')
      expect(msg.toLowerCase()).not.toContain('raise')
    }
  })

  it('uses no internal vocabulary', () => {
    for (const msg of [
      capabilityBlockedMessage('generator', 'openrouter:a/b'),
      capabilityOverrideInUseMessage('generator', 'openrouter:a/b'),
    ]) {
      for (const word of BANNED) {
        expect(msg, `"${word}" leaked into operator-facing copy`).not.toContain(word)
      }
    }
  })

  it('tells the operator why the override line matters later', () => {
    // The closing clause is the entire reason this line exists: months on,
    // whoever diagnoses a bad run needs to know an override was in play.
    const msg = capabilityOverrideInUseMessage('healer', 'openrouter:a/b')
    expect(msg).toContain('an admin marked it as able to')
    expect(msg).toContain('check that setting first')
  })
})

/**
 * Source-scan guard for the placement decision, in the style of
 * `runLogCostLeak.test.ts`.
 *
 * The binding decision is "gate per agent, immediately before its first
 * billable call — never abort the whole run". That is a WIRING invariant, not a
 * value a unit test can assert: it is decided by *which module calls the gate*.
 *
 * The failure it prevents is concrete and was the original design: a run-start
 * preflight over every configured agent aborts a run because of an agent that
 * never executes. The healer is conditional — most successful runs never invoke
 * it — so a run whose tests all passed would die over an unused model. Testing
 * that behaviorally means standing up a whole pipeline run; testing it as
 * wiring is exact and cheap.
 */
describe('gate placement — per agent, never run-start', () => {
  const AGENTS_DIR = new URL('../', import.meta.url)

  /** Anchor positional assertions on the CALL, never the bare identifier.
   * `indexOf('checkAgentModelCapabilities')` finds the IMPORT at the top of the
   * file, which precedes every other line — so any "the gate comes before X"
   * assertion written against the identifier passes no matter where the call
   * actually sits. Verified the hard way: the first draft of the ordering test
   * below passed against the very code it was written to reject. */
  const GATE_CALL = 'await checkAgentModelCapabilities('

  async function readSource(relPath: string): Promise<string> {
    const { readFileSync } = await import('node:fs')
    return readFileSync(new URL(relPath, AGENTS_DIR), 'utf8')
  }

  it('is called by each agent that requires a capability', async () => {
    for (const file of ['planner.ts', 'generator.ts', 'healer.ts']) {
      const src = await readSource(file)
      expect(src, `${file} must consult the gate before its first billable call`)
        .toContain(GATE_CALL)
    }
  })

  it('is NOT called from the orchestrator or the heal runner', async () => {
    // These are the run-level modules. A call here would mean a whole-run
    // preflight, which is the design this slice deliberately rejected.
    const { readFileSync } = await import('node:fs')
    for (const rel of ['../pipeline/orchestrator.ts', '../pipeline/healRunner.ts']) {
      const src = readFileSync(new URL(rel, AGENTS_DIR), 'utf8')
      expect(src, `${rel} must not gate capabilities at run level`)
        .not.toContain('checkAgentModelCapabilities')
    }
  })

  it('gates BEFORE the phase announces which model it is using', async () => {
    // The `<Agent> — using <model>` line is the activity log's statement that a
    // phase is running on a model. Emitting it before the gate produces a run
    // log that says "Healer — using X" immediately followed by "Skipped the
    // healer" — the phase reads as having run when it never made a call.
    //
    // Ordering is the fix, so ordering is what this asserts. The generator
    // already had it right; the planner and healer did not (caught in review).
    // The blocked branch carries the model spec on its own log line,
    // so a skipped phase stays attributable without the misleading "using".
    for (const [file, label] of [
      ['planner.ts', 'Planner'],
      ['generator.ts', 'Generator'],
      ['healer.ts', 'Healer'],
    ] as const) {
      const src = await readSource(file)
      const gateAt = src.indexOf(GATE_CALL)
      const usingAt = src.indexOf(`\`${label} — using`)
      expect(gateAt, `${file} must consult the gate`).toBeGreaterThan(-1)
      expect(usingAt, `${file} must log which model it uses`).toBeGreaterThan(-1)
      expect(
        gateAt,
        `${file}: the "${label} — using" line must come AFTER the gate, or a ` +
          'skipped phase reads as one that ran',
      ).toBeLessThan(usingAt)
    }
  })

  it('gates the healer AFTER the caller has decided there is something to heal', async () => {
    // The gate lives inside `runMcpHealer`, which `healRunner` calls only once
    // it has found failures worth healing. So a run with nothing to heal never
    // reaches the gate at all — the conditional-agent guarantee, expressed as
    // the position of the call rather than a mock of the pipeline.
    const src = await readSource('healer.ts')
    const gateAt = src.indexOf(GATE_CALL)
    const loopAt = src.indexOf('for (const failure of failures)')
    expect(gateAt).toBeGreaterThan(-1)
    expect(loopAt).toBeGreaterThan(-1)
    // Inside the function, before the per-failure loop: resolved once, not
    // re-checked per failure.
    expect(gateAt).toBeLessThan(loopAt)
  })
})
