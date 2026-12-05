/**
 * How much of its source a proposed test is graded on.
 *
 * Runs `scoreCandidatePasses` down to the judge's prompt with only the model
 * call, the model's size and the published prompt replaced, since the size is
 * worked out in one module and used two modules down: a value dropped on the
 * way would leave the judge with the wrong text and nothing would fail.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const hoisted = vi.hoisted(() => ({ runJudge: vi.fn(), inputRoomChars: vi.fn() }))
vi.mock('@server/application/agents/auditor/judge.js', () => ({ runJudge: hoisted.runJudge }))
vi.mock('@server/application/agents/auditor/promptFallback.js', () => ({
  fetchAuditorPrompt: vi.fn(async () => ({ body: 'S'.repeat(1_000), name: 'auditor.candidate.system', version: 7, versionId: null })),
}))
vi.mock('@server/application/agents/getModelCapabilities.js', () => ({ inputRoomChars: hoisted.inputRoomChars }))
vi.mock('@server/application/agents/resolveAgentConfig.js', () => ({
  resolveAgentConfig: (agent: string) => ({ model: `openai:the-${agent}s`, temperature: 0 }),
}))

import { AGENT_CAPABILITY_REQUIREMENTS } from '@server/application/agents/agentCapabilityRequirements.js'
import { judgeSource } from '@server/application/agents/auditor/stages/proposer.prompt.js'
import { scoreCandidatePasses } from '../proposalScoring.js'
import { SOURCE_TEXT_MAX_CHARS } from '../sourceText.js'
import type { ProposedCandidateRaw } from '../proposeCandidates.js'

const CUT = '…(cut here: the rest of the document was too long to show)'
const cand = (name: string) => ({
  name, intent: 'happy-path', description: 'd', tags: [],
  steps: [{ perform: 'Open the page', expect: [{ kind: 'freeform', description: 'The page shows' }] }],
}) as unknown as ProposedCandidateRaw

const grade = (extractedText: string, kept = [cand('A'), cand('B')], refined = [cand('A, reworded'), cand('B')]) =>
  scoreCandidatePasses({
    proposalId: 'p1', billing: { orgId: 'o1' }, scope: { workspaceId: 'w1' }, filename: 'suite.zip', extractedText,
    kept, refined, refinedSourceOrdinals: refined.map((_, i) => i), proposerModel: 'openai:p', refinerModel: 'openai:r',
  })
const prompts = () => hoisted.runJudge.mock.calls.map(c => c[0] as { systemPrompt: string; userPrompt: string })
/** The source as a prompt shows it: what is between its fences. */
const shown = (userPrompt: string) => /^# Source document: suite\.zip\n\n<<<OUTSIDE TEXT: source document: suite\.zip>>>\n([\s\S]*)\n<<<END OUTSIDE TEXT: source document: suite\.zip>>>\n\n# Candidates to score\n/.exec(userPrompt)![1]!

beforeEach(() => {
  vi.clearAllMocks()
  hoisted.inputRoomChars.mockResolvedValue(1_000_000)
  hoisted.runJudge.mockImplementation(async (req: { userPrompt: string }) => ({
    candidates: [...req.userPrompt.matchAll(/## Candidate (\d+):/g)].map(m => ({
      ordinal: Number(m[1]), evidence: { requestSummary: '', fidelityEvidence: '', testabilityEvidence: '' }, requirementsFidelity: 4, testability: 4,
    })),
  }))
})

describe('the source a proposed test is graded on', () => {
  it('is all of it when there is room, a check far into it included, for both passes', async () => {
    const text = `${'filler line\n'.repeat(30_000)}export const NO_MATCH = 'No grants match'\n`
    const result = await grade(text)
    expect(prompts().map(p => shown(p.userPrompt))).toEqual([text, text])
    for (const r of result!.records) expect(r).not.toHaveProperty('sourceTooLong')
  })

  it('is sized by the model that grades, with its own bar when no size is known', async () => {
    await grade('text')
    expect(hoisted.inputRoomChars.mock.calls).toEqual([['openai:the-auditors', AGENT_CAPABILITY_REQUIREMENTS.auditor.bar.minContextTokens]])
    expect(AGENT_CAPABILITY_REQUIREMENTS.auditor.bar.minContextTokens).toBe(128_000)
  })

  it('is cut at its end to what fits beside the first pass, says so, and is the same for both', async () => {
    const text = Array.from({ length: 2_000 }, (_, i) => `line ${i}`).join('\n')
    hoisted.inputRoomChars.mockResolvedValue(5_000)
    const result = await grade(text)
    const [first, second] = prompts()
    // The first pass's prompts fill the room exactly, the note that it was cut included.
    expect(first!.systemPrompt.length + first!.userPrompt.length).toBe(5_000)
    expect(shown(first!.userPrompt).endsWith(`\n${CUT}`)).toBe(true)
    expect(text.startsWith(shown(first!.userPrompt).slice(0, -CUT.length - 1))).toBe(true)
    // The second pass holds one test of two, and gets the same excerpt all the same.
    expect(second!.userPrompt.match(/## Candidate/g)).toHaveLength(1)
    expect(shown(second!.userPrompt)).toBe(shown(first!.userPrompt))
    // Every row says so, one that shares its grade too.
    expect(result!.records.map(r => [r.pass, r.candidateOrdinal, r.sameGrade, r.sourceTooLong])).toEqual([
      ['proposer', 0, undefined, true], ['proposer', 1, undefined, true],
      ['refiner', 0, undefined, true], ['refiner', 1, true, true],
    ])
  })

  it('is sized beside the longer of the two lists, whichever that is', async () => {
    const text = 'x'.repeat(20_000)
    hoisted.inputRoomChars.mockResolvedValue(6_000)
    const long = cand(`A, ${'reworded '.repeat(100)}`)
    for (const [kept, refined, fullest] of [[[cand('A')], [long], 1], [[long], [cand('A')], 0]] as const) {
      hoisted.runJudge.mockClear()
      await grade(text, [...kept], [...refined])
      const sizes = prompts().map(p => p.systemPrompt.length + p.userPrompt.length)
      // Neither call is over the room, and the longer fills it.
      expect(Math.max(...sizes)).toBe(6_000)
      expect(sizes[fullest]).toBe(6_000)
      expect(shown(prompts()[0]!.userPrompt)).toBe(shown(prompts()[1]!.userPrompt))
    }
  })

  it('is whole when it fits exactly, and cut one character short of that', async () => {
    const text = 'x'.repeat(3_000)
    await grade(text)
    const size = prompts()[0]!.systemPrompt.length + prompts()[0]!.userPrompt.length
    for (const [room, cut] of [[size, undefined], [size - 1, true]] as const) {
      hoisted.runJudge.mockClear()
      hoisted.inputRoomChars.mockResolvedValue(room)
      const result = await grade(text)
      expect(shown(prompts()[0]!.userPrompt) === text).toBe(!cut)
      expect(result!.records.map(r => r.sourceTooLong)).toEqual(Array(4).fill(cut))
    }
  })

  it('is never more than the most a round is given, whatever the model takes, and that is the whole of a round of that size', async () => {
    const most = 'x'.repeat(SOURCE_TEXT_MAX_CHARS)
    hoisted.inputRoomChars.mockResolvedValue(5_000_000)
    for (const [text, cut] of [[most, undefined], [`${most}x`, true]] as const) {
      hoisted.runJudge.mockClear()
      const result = await grade(text)
      expect(prompts()).toHaveLength(2)
      for (const p of prompts()) {
        expect(shown(p.userPrompt)).toHaveLength(SOURCE_TEXT_MAX_CHARS)
        expect(shown(p.userPrompt).endsWith(CUT)).toBe(cut === true)
      }
      expect(result!.records.map(r => r.sourceTooLong)).toEqual(Array(4).fill(cut))
    }
  })

  it('is shorter beside more tests, and none of it when they leave no room', async () => {
    const text = 'x'.repeat(10_000)
    hoisted.inputRoomChars.mockResolvedValue(6_000)
    const many = Array.from({ length: 10 }, (_, i) => cand(`Test ${i}`))
    await grade(text, many, many)
    const beside = shown(prompts()[0]!.userPrompt).length
    hoisted.runJudge.mockClear()
    await grade(text)
    expect(shown(prompts()[0]!.userPrompt).length).toBeGreaterThan(beside)

    for (const room of [100, -5_000]) {
      hoisted.runJudge.mockClear()
      hoisted.inputRoomChars.mockResolvedValue(room)
      const result = await grade(text)
      // Nothing of it, not even the note that it was cut.
      expect(shown(prompts()[0]!.userPrompt)).toBe('')
      expect(result!.records.every(r => r.sourceTooLong)).toBe(true)
    }
  })
})

describe('judgeSource', () => {
  it('is never over what it may be, the note included, and leaves the note out only when that has no room', () => {
    const text = 'x'.repeat(500)
    for (let max = 0; max < text.length; max++) {
      const { text: shownText, cut } = judgeSource(text, max)
      expect(cut).toBe(true)
      expect(shownText.length).toBeLessThanOrEqual(max)
      expect(shownText).toBe(max < CUT.length + 1 ? '' : `${'x'.repeat(max - CUT.length - 1)}\n${CUT}`)
    }
    expect(judgeSource(text, 500)).toEqual({ text, cut: false })
  })

  it('never leaves half a character at the cut', () => {
    const text = `${'a'.repeat(50)}${'😀'.repeat(50)}`
    for (let max = 60; max < text.length; max++) {
      const { text: shownText, cut } = judgeSource(text, max)
      expect(cut).toBe(true)
      expect(shownText.length).toBeLessThanOrEqual(max)
      expect(shownText).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
    }
  })
})
