/**
 * verifyModel — the smallest-valid-call probe, focused on the output-
 * limit fix.
 *
 * The load-bearing case: a reasoning model (gpt-5.x) throws "Could not
 * finish the message because max_tokens…" against the tiny probe. That
 * proves the key + model + endpoint work — the model ran and only got
 * truncated — so verifyModel must record it as WORKING, not surface a
 * false "Provider returned: …" failure. Real errors (auth, etc.) must
 * still record as notWorking.
 *
 * `generateText` / `embed` (the AI SDK), the model resolvers, and the
 * repository are mocked so the probe's decision logic is exercised
 * without a provider call or Mongo.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const mocks = vi.hoisted(() => ({
  generateText: vi.fn(),
  embed: vi.fn(),
  resolveModel: vi.fn(() => ({})),
  embedding: vi.fn(() => ({})),
  upsertStatus: vi.fn(),
}))

// vi.spyOn doesn't work on ESM namespace exports — mock the module with
// an importActual passthrough and override the two functions we drive.
vi.mock('ai', async () => {
  const actual = await vi.importActual<typeof import('ai')>('ai')
  return { ...actual, generateText: mocks.generateText, embed: mocks.embed }
})
vi.mock('@server/infrastructure/llm/index.js', () => ({
  resolveModel: mocks.resolveModel,
}))
vi.mock('@server/infrastructure/embed/index.js', () => ({
  // The probe asks for the same client the engine would use. It used
  // to reach for a provider singleton, which pinned it
  // to one supplier while the call path could already choose another.
  embeddingModelFor: mocks.embedding,
}))
vi.mock('../repository.js', () => ({ upsertStatus: mocks.upsertStatus }))

const { verifyModel, checkCandidateModel } = await import('../verifyModel.js')

function agentTarget() {
  return {
    kind: 'agent' as const,
    targetId: 'agent:scanner',
    displayName: 'Scanner',
    agentName: 'scanner' as const,
    provider: 'openrouter',
    model: 'openai/gpt-5.4-mini',
    modelSpec: 'openrouter:openai/gpt-5.4-mini',
    apiKeyEnvChain: ['OPENROUTER_API_KEY'],
    apiKeyPreview: 'sk-o…WXYZ',
    apiKeyEnvUsed: 'OPENROUTER_API_KEY',
    baseUrlEnvChain: ['OPENROUTER_BASE_URL'],
    modelEnvChain: ['SCANNER_MODEL', 'DEFAULT_MODEL'],
    modelSource: 'per-agent-env' as const,
  }
}

function embeddingTarget() {
  return {
    kind: 'embedding' as const,
    targetId: 'embedding' as const,
    displayName: 'Embedding model',
    provider: 'openai' as const,
    model: 'text-embedding-3-small',
    modelSpec: 'openai:text-embedding-3-small',
    servedLocally: false,
    expectedDimensions: 1536,
    apiKeyEnvChain: ['OPENAI_API_KEY'],
    apiKeyPreview: 'sk-a…Z9k2',
    apiKeyEnvUsed: 'OPENAI_API_KEY',
    baseUrlEnvChain: ['OPENAI_BASE_URL'],
    modelEnvChain: ['EMBEDDING_MODEL'],
  }
}

beforeEach(() => {
  for (const m of Object.values(mocks)) {
    if (typeof (m as { mockReset?: () => void }).mockReset === 'function') {
      ;(m as { mockReset: () => void }).mockReset()
    }
  }
  mocks.resolveModel.mockReturnValue({})
  mocks.upsertStatus.mockResolvedValue(undefined)
})

describe('verifyModel — output-limit is a PASS', () => {
  it('records WORKING when the probe throws a max_tokens / could-not-finish error', async () => {
    mocks.generateText.mockRejectedValue(
      new Error(
        'Could not finish the message because max_tokens or model output limit was reached. Please try again with higher max_tokens.',
      ),
    )
    const result = await verifyModel(agentTarget())
    expect(result.ok).toBe(true)
    expect(result.errorClass).toBeUndefined()
    expect(mocks.upsertStatus).toHaveBeenCalledTimes(1)
    expect(mocks.upsertStatus.mock.calls[0][0]).toMatchObject({
      targetId: 'agent:scanner',
      state: 'working',
    })
  })

  it('records WORKING when the probe returns normally', async () => {
    mocks.generateText.mockResolvedValue({ text: 'hello', finishReason: 'stop' })
    const result = await verifyModel(agentTarget())
    expect(result.ok).toBe(true)
    expect(mocks.upsertStatus.mock.calls[0][0]).toMatchObject({ state: 'working' })
  })
})

describe('verifyModel — real failures still fail', () => {
  it('records notWorking + auth class on an auth error', async () => {
    mocks.generateText.mockRejectedValue(
      Object.assign(new Error('Incorrect API key provided'), { status: 401 }),
    )
    const result = await verifyModel(agentTarget())
    expect(result.ok).toBe(false)
    expect(result.errorClass).toBe('auth')
    expect(mocks.upsertStatus.mock.calls[0][0]).toMatchObject({
      state: 'notWorking',
      errorClass: 'auth',
    })
  })

  it('records notWorking + unknown class on an unrelated error', async () => {
    mocks.generateText.mockRejectedValue(new Error('Provider went sideways'))
    const result = await verifyModel(agentTarget())
    expect(result.ok).toBe(false)
    expect(result.errorClass).toBe('unknown')
    expect(mocks.upsertStatus.mock.calls[0][0]).toMatchObject({ state: 'notWorking' })
  })

  it('uses maxOutputTokens of 16 (not 1) on the probe', async () => {
    mocks.generateText.mockResolvedValue({ text: 'x', finishReason: 'stop' })
    await verifyModel(agentTarget())
    expect(mocks.generateText.mock.calls[0][0]).toMatchObject({ maxOutputTokens: 16 })
  })

  it('does NOT treat an embedding error as a pass, even one mentioning output-limit (agent-gated)', async () => {
    // Contrived — embed has no output budget — but it locks the gate so
    // a stray embed error is never misread as working.
    mocks.embed.mockRejectedValue(new Error('could not finish the message'))
    const result = await verifyModel(embeddingTarget())
    expect(result.ok).toBe(false)
    expect(mocks.upsertStatus.mock.calls[0][0]).toMatchObject({ state: 'notWorking' })
  })
})

/**
 * Checking a model before it is saved. Same probe, nothing
 * recorded, and only a network failure or the probe's own time limit
 * counts as "could not be reached".
 */
describe('checkCandidateModel', () => {
  beforeEach(() => {
    mocks.generateText.mockReset()
    mocks.upsertStatus.mockReset()
  })

  it('answers works when the probe returns, and records nothing', async () => {
    mocks.generateText.mockResolvedValue({ text: 'hi' })
    expect(await checkCandidateModel(agentTarget())).toEqual({ outcome: 'works' })
    expect(mocks.upsertStatus).not.toHaveBeenCalled()
  })

  it('answers works when the probe hits its output limit', async () => {
    mocks.generateText.mockRejectedValue(new Error('Could not finish the message because max_tokens was reached'))
    expect((await checkCandidateModel(agentTarget())).outcome).toBe('works')
  })

  it('answers unreachable on a network failure', async () => {
    mocks.generateText.mockRejectedValue(new Error('fetch failed'))
    const result = await checkCandidateModel(agentTarget())
    expect(result.outcome).toBe('unreachable')
    expect(mocks.upsertStatus).not.toHaveBeenCalled()
  })

  it('answers unreachable when the probe runs out of time, which the classifier files under unknown', async () => {
    const expired = new AbortController()
    expired.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(expired.signal)
    mocks.generateText.mockRejectedValue(new Error('This operation was aborted'))
    try {
      expect((await checkCandidateModel(agentTarget())).outcome).toBe('unreachable')
    } finally {
      timeout.mockRestore()
    }
  })

  it.each([
    ['an unknown model', Object.assign(new Error('model not found'), { status: 404 }), 'modelNotFound'],
    ['a rejected key', Object.assign(new Error('Incorrect API key provided'), { status: 401 }), 'auth'],
    ['quota', Object.assign(new Error('rate limit exceeded'), { status: 429 }), 'quota'],
    ['a supplier error', Object.assign(new Error('Internal server error'), { status: 500 }), 'unknown'],
    ['an unclassified error', new Error('Provider went sideways'), 'unknown'],
  ])('answers fails, with a fix message, on %s', async (_label, err, errorClass) => {
    mocks.generateText.mockRejectedValue(err)
    const result = await checkCandidateModel(agentTarget())
    expect(result.outcome).toBe('fails')
    if (result.outcome !== 'fails') return
    expect(result.errorClass).toBe(errorClass)
    expect(result.fixMessage.length).toBeGreaterThan(0)
    expect(mocks.upsertStatus).not.toHaveBeenCalled()
  })

  it('tells a model picked on the Assignments page only to pick another, without naming the page', async () => {
    mocks.generateText.mockRejectedValue(Object.assign(new Error('model not found'), { status: 404 }))
    const result = await checkCandidateModel({ ...agentTarget(), modelSource: 'app-settings' as const })
    expect(result.outcome).toBe('fails')
    if (result.outcome !== 'fails') return
    expect(result.fixMessage).toBe(`OpenRouter doesn't offer "openai/gpt-5.4-mini", so the scanner won't run. Pick another model.`)
  })
})
