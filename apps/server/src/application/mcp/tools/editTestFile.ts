/**
 * `edit_test_file` tool.
 *
 * Custom (non-MCP) tool handled in-process by the caller's
 * additionalToolHandler. Today only the healer registers it — it's the
 * only sanctioned way for the healer to modify a test file, and absent
 * it the healer hallucinates file-edit workarounds via
 * require()/browser_run_code_unsafe. Schema is caller-agnostic, so
 * future agents that need scoped find-and-replace can register the
 * same tool without forking it.
 *
 * AI-SDK-shaped exports (`editTestFileTool`, etc.) sit alongside the
 * legacy `getEditTestFileTool()` factory. The factory still returns the
 * OpenAI `ChatCompletionTool` shape because the healer agent runs
 * through `AgentRunner`, which still takes tools in that shape. The
 * AI-SDK shape is ready for the healer migration follow-up; until then
 * the two shapes coexist.
 */
import { tool } from 'ai'
import { z } from 'zod'

const EDIT_TEST_FILE_DESCRIPTION =
  'Apply a find-and-replace edit to the failing test file. Pass the exact ' +
  'substring to find and the replacement substring. The search must match ' +
  'exactly once in the file; if zero or multiple matches are found, the ' +
  'edit is rejected and you should retry with more surrounding context to ' +
  'make the search unique. This is the ONLY way to modify the test file ' +
  'in the healer context — do not attempt browser_run_code_unsafe, require(), ' +
  'or any other mechanism. You can call this tool multiple times in one ' +
  'healing session if the test has several orthogonal issues.'

export const editTestFileInputSchema = z.object({
  file: z
    .string()
    .describe(
      'Path to the test file, relative to the run directory. ' +
        'Example: "tests/search/happy-path-keyword-search.spec.ts". ' +
        'Use the file path from the failure details in the user message.',
    ),
  search: z
    .string()
    .describe(
      'The exact substring to find in the file. Include enough ' +
        'surrounding context (e.g., the full line or the function call ' +
        'including its arguments) so the match is unique.',
    ),
  replace: z
    .string()
    .describe('The replacement substring that will be written in place of the search.'),
})

export type EditTestFileInput = z.infer<typeof editTestFileInputSchema>

/** AI SDK tool object for the healer's `edit_test_file` call. */
export const editTestFileTool = tool({
  description: EDIT_TEST_FILE_DESCRIPTION,
  inputSchema: editTestFileInputSchema,
})

/** Back-compat factory: returns the legacy OpenAI `ChatCompletionTool`
 * shape, which `AgentRunner` still takes its tools in, so the healer
 * agent keeps working. Once `AgentRunner` takes AI-SDK tools, delete
 * this function and its callers' imports. */
export function getEditTestFileTool() {
  return {
    type: 'function' as const,
    function: {
      name: 'edit_test_file',
      description: EDIT_TEST_FILE_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          file: {
            type: 'string',
            description:
              'Path to the test file, relative to the run directory. ' +
              'Example: "tests/search/happy-path-keyword-search.spec.ts". ' +
              'Use the file path from the failure details in the user message.',
          },
          search: {
            type: 'string',
            description:
              'The exact substring to find in the file. Include enough ' +
              'surrounding context (e.g., the full line or the function call ' +
              'including its arguments) so the match is unique.',
          },
          replace: {
            type: 'string',
            description: 'The replacement substring that will be written in place of the search.',
          },
        },
        required: ['file', 'search', 'replace'],
      },
    },
  }
}
