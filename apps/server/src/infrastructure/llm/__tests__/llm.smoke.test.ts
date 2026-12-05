/**
 * LLM wrapper — opt-in smoke test against real OpenAI.
 *
 * Skipped by default. Run with:
 *
 *   RUN_LLM_SMOKE=1 OPENAI_API_KEY=... pnpm --filter @ottotester/server test
 *
 * Purpose: prove the wrapper end-to-end against a real LLM before the
 * three migration agents start their parallel work in Stage 1. CI does
 * not run this — it requires an API key and burns a few cents per run.
 *
 * Cost guard: tiny prompt, tight `max output tokens` cap implicitly
 * via the `gpt-4o-mini` default. Should resolve in 1–3 seconds for
 * well under $0.01.
 */
import { describe, it, expect } from 'vitest'
import { tool } from 'ai'
import { z } from 'zod'

import { callLlm } from '@server/infrastructure/llm/index.js'

const SHOULD_RUN = process.env.RUN_LLM_SMOKE === '1' && !!process.env.OPENAI_API_KEY

const echoTool = tool({
  description: 'Echo the message back to confirm the call round-tripped.',
  inputSchema: z.object({
    message: z.string().describe('The message to echo back, verbatim.'),
  }),
})

describe.skipIf(!SHOULD_RUN)('callLlm — real OpenAI smoke test', () => {
  it('round-trips a forced tool call against the configured model', async () => {
    const result = await callLlm({
      billing: { orgId: 'org-test' },
      // Use the cheapest competent OpenAI model available for the smoke
      // test regardless of what `OPENAI_MODEL` is configured to.
      model: 'gpt-4o-mini',
      systemPrompt: 'You echo messages verbatim using the provided `echo` tool.',
      userPrompt: 'Call the echo tool with the message: "ok"',
      tools: { echo: echoTool },
      toolChoice: { toolName: 'echo' },
    })

    expect(result.toolCalls.length).toBeGreaterThanOrEqual(1)
    expect(result.toolCalls[0].toolName).toBe('echo')
    const args = result.toolCalls[0].args as { message: string }
    // The model reliably echoes the literal "ok" given the explicit
    // instruction; this isn't a fragile string-match because the
    // alternative outcomes (timeout, schema violation, API error)
    // produce a different failure mode.
    expect(args.message.toLowerCase()).toContain('ok')

    // Token usage should round-trip the AI SDK → wrapper mapping for
    // a real provider, not just the mock. Cheapest end-to-end coverage
    // of the `inputTokens / outputTokens / totalTokens` flattening.
    expect(result.usage.totalTokens).toBeGreaterThan(0)
    expect(result.usage.promptTokens).toBeGreaterThan(0)
    expect(result.usage.completionTokens).toBeGreaterThan(0)
  }, 30_000)
})
