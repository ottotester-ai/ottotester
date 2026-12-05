/**
 * Stand-in model results for the gate's tests, in the shape an AI SDK 7
 * model returns (`LanguageModelV4`): usage split into input and output
 * details, and a finish reason that carries both the unified value and the
 * supplier's own word. One place, so each test reads as what it checks.
 */
import { MockLanguageModelV4 } from 'ai/test'

export { MockLanguageModelV4 }

type Unified = 'stop' | 'length' | 'content-filter' | 'tool-calls' | 'error' | 'other'

/** A finish reason, with the supplier's word the same as the unified one. */
export function finish(unified: Unified) {
  return { unified, raw: unified }
}

/** Usage as a model reports it: `input` is the whole input, cache reads and
 * writes included, as AI SDK 7 counts it. */
export function v4Usage(
  input: number,
  output: number,
  details: { cacheRead?: number; cacheWrite?: number; reasoning?: number } = {},
) {
  return {
    inputTokens: {
      total: input,
      noCache: input - (details.cacheRead ?? 0) - (details.cacheWrite ?? 0),
      cacheRead: details.cacheRead,
      cacheWrite: details.cacheWrite,
    },
    outputTokens: {
      total: output,
      text: output - (details.reasoning ?? 0),
      reasoning: details.reasoning,
    },
  }
}

/** A reply that makes one tool call. */
export function toolCallResult(toolName: string, args: object, usage = v4Usage(100, 20)) {
  return {
    content: [{ type: 'tool-call' as const, toolCallId: 'call_test_1', toolName, input: JSON.stringify(args) }],
    finishReason: finish('tool-calls'),
    usage,
    warnings: [],
  }
}

/**
 * The fields of a `generateText` result that carry the reply's messages and
 * its final step, in AI SDK 7's shape, for tests that stand in for
 * `generateText` itself. Spread into the stand-in result beside `toolCalls`,
 * `text`, `finishReason` and `usage`.
 */
export function stepResponse(
  messages: unknown[] = [],
  extra: { providerMetadata?: unknown; headers?: Record<string, string> } = {},
) {
  return {
    responseMessages: messages,
    finalStep: { providerMetadata: extra.providerMetadata, response: { messages, headers: extra.headers } },
  }
}

/** A reply that is text alone. */
export function textResult(text: string, usage = v4Usage(10, 5)) {
  return {
    content: [{ type: 'text' as const, text }],
    finishReason: finish('stop'),
    usage,
    warnings: [],
  }
}
