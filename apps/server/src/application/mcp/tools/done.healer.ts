/**
 * `done` tool — healer variant.
 *
 * Submitted by the healer once a failing test has been fixed (or
 * declared unfixable).
 *
 * AI-SDK-shaped exports (`healerDoneTool`, etc.) sit alongside the
 * legacy `getHealerDoneTool()` factory. The factory still returns the
 * OpenAI `ChatCompletionTool` shape because the healer agent runs
 * through `AgentRunner`, which still takes tools in that shape. The
 * AI-SDK shape is ready for the healer migration follow-up; until then
 * the two shapes coexist.
 */
import { tool } from 'ai'
import { z } from 'zod'

/** When the healer reports a used-up setup instead of a plain decline.
 * One text for both tool shapes. */
const PRECONDITION_CONSUMED_DESCRIPTION =
  'Only with fixed: false. True when the test creates something (a user, an account, a record) and the failure ' +
  'shows that thing already exists from an earlier run, for example an expected "No Records Found" that no longer ' +
  'appears because the search now finds it, so no edit to the script can fix it. Leave it out for every other decline.'

export const healerDoneInputSchema = z.object({
  fixed: z.boolean().describe('Whether the test was successfully fixed'),
  file: z.string().describe('The file that was fixed'),
  changes: z.string().optional().describe('Description of the changes made'),
  reason: z.string().optional().describe('If not fixed, explanation of why'),
  preconditionConsumed: z.boolean().optional().describe(PRECONDITION_CONSUMED_DESCRIPTION),
})

export type HealerDoneInput = z.infer<typeof healerDoneInputSchema>

/** AI SDK tool object for the healer's terminal `done` call. */
export const healerDoneTool = tool({
  description: 'Signal that the test has been fixed (or cannot be fixed).',
  inputSchema: healerDoneInputSchema,
})

/** Back-compat factory: returns the legacy OpenAI `ChatCompletionTool`
 * shape, which `AgentRunner` still takes its tools in, so the healer
 * agent keeps working. Once `AgentRunner` takes AI-SDK tools, delete
 * this function and its callers' imports. */
export function getHealerDoneTool() {
  return {
    type: 'function' as const,
    function: {
      name: 'done',
      description: 'Signal that the test has been fixed (or cannot be fixed).',
      parameters: {
        type: 'object',
        properties: {
          fixed: {
            type: 'boolean',
            description: 'Whether the test was successfully fixed',
          },
          file: {
            type: 'string',
            description: 'The file that was fixed',
          },
          changes: {
            type: 'string',
            description: 'Description of the changes made',
          },
          reason: {
            type: 'string',
            description: 'If not fixed, explanation of why',
          },
          preconditionConsumed: {
            type: 'boolean',
            description: PRECONDITION_CONSUMED_DESCRIPTION,
          },
        },
        required: ['fixed', 'file'],
      },
    },
  }
}
