/**
 * Type narrowing helpers for OpenAI v6's discriminated tool-call types.
 *
 * v6 split `ChatCompletionTool` and `ChatCompletionMessageToolCall`
 * into discriminated unions of function-style and custom-style tools.
 * We only ever use function-style; these guards centralize the
 * narrowing so call sites stay readable instead of repeating
 * `tc.type === 'function'` everywhere.
 *
 * If we ever start using OpenAI's custom tools, this file is the
 * single place to revisit.
 */
import type {
  ChatCompletionMessageToolCall,
  ChatCompletionMessageFunctionToolCall,
  ChatCompletionTool,
  ChatCompletionFunctionTool,
} from 'openai/resources/chat/completions'

/** Type guard: is this tool-call a function-call (vs custom)? */
export function isFunctionToolCall(
  tc: ChatCompletionMessageToolCall,
): tc is ChatCompletionMessageFunctionToolCall {
  return tc.type === 'function'
}

/** Type guard: is this tool definition a function tool (vs custom)? */
export function isFunctionTool(
  t: ChatCompletionTool,
): t is ChatCompletionFunctionTool {
  return t.type === 'function'
}

/** Filter a list of tool-calls down to function-style only. We
 * never emit custom tools, so anything else is unexpected; the
 * caller treats this as the canonical full list. */
export function filterFunctionToolCalls(
  toolCalls: ChatCompletionMessageToolCall[] | undefined,
): ChatCompletionMessageFunctionToolCall[] {
  return (toolCalls ?? []).filter(isFunctionToolCall)
}
