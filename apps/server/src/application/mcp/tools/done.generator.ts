/**
 * `done` tool — generator variant.
 *
 * Submitted by the generator once a test script has been written.
 * Schema includes per-script learnings that get promoted to hints.
 *
 * AI-SDK-shaped exports (`generatorDoneTool`, etc.) sit alongside the
 * legacy `getGeneratorDoneTool()` factory. The factory still returns
 * the OpenAI `ChatCompletionTool` shape because the generator agent
 * runs through `AgentRunner`, which still takes tools in that shape.
 * The AI-SDK shape is ready for the planner/generator/healer migration
 * follow-ups; until then the two shapes coexist.
 */
import { tool } from 'ai'
import { z } from 'zod'

import { hintQualityGatesAsPromptText } from '@server/domain/hints/hintSpec.js'
import { HINT_EMISSION_CATEGORIES, hintCategorySchema } from './_shared/schemas.js'

/**
 * Something the generator noticed while writing a test.
 *
 * An observation, not a stored lesson. These used to be written
 * straight to agent memory by the generator itself; now they are handed
 * to the analyzer after Playwright verification, and it decides which
 * are worth keeping. The wording below says so, because a model told it
 * is filing a record behaves differently from one told it is reporting.
 */
export const generatorLearningSchema = z.object({
  category: hintCategorySchema.describe(
    'What the observation is about: selector (element locators), timing (waits/delays), navigation (page flow), interaction (click/type behaviors), assertion (verification patterns), syntax (how the test framework itself behaves)',
  ),
  description: z
    .string()
    .describe('What you noticed (e.g., "Results load async - wait for loading spinner to disappear")'),
  element: z
    .string()
    .optional()
    .describe('For selector hints: the UI element name (e.g., "search input", "results table")'),
  selector: z
    .string()
    .optional()
    .describe('For selector hints: the Playwright selector (e.g., "getByRole(\'searchbox\')")'),
  antipattern: z
    .string()
    .optional()
    .describe('What NOT to do (e.g., "Don\'t use exact count - results vary")'),
})

export type GeneratorLearning = z.infer<typeof generatorLearningSchema>

/** Backward-compat alias entry for older runs that still emit
 * selectorLearnings. Kept on the schema so legacy tool calls validate. */
const generatorSelectorLearningSchema = z.object({
  element: z.string(),
  selector: z.string(),
  note: z.string().optional(),
  antipattern: z.string().optional(),
})

export const generatorDoneInputSchema = z.object({
  file: z.string().describe('The file path where the test was saved'),
  summary: z.string().describe('Brief summary of the test that was generated'),
  learnings: z
    .array(generatorLearningSchema)
    .optional()
    .describe(
      'Things you noticed while writing this test that a future run would not work out on its own. ' +
        'These are observations, not entries: the analyzer reads them after verification and decides which are worth keeping. ' +
        'Report what SURPRISED you, where the page did something other than a reasonable guess would expect. ' +
        'Do not report what is plainly visible on the page (a field\'s name, a URL you navigated to) or generic Playwright advice; ' +
        'those are dropped, and reporting nothing is a perfectly good answer.\n\n' +
        'Observations that survive must also meet these rules:\n' +
        hintQualityGatesAsPromptText(),
    ),
  // Backward-compat alias for older runs that still emit selectorLearnings
  selectorLearnings: z
    .array(generatorSelectorLearningSchema)
    .optional()
    .describe('DEPRECATED: Use learnings instead. Kept for backward compatibility.'),
})

export type GeneratorDoneInput = z.infer<typeof generatorDoneInputSchema>

/** AI SDK tool object for the generator's terminal `done` call. */
export const generatorDoneTool = tool({
  description:
    'Signal that the test script has been generated and saved. Include learnings that would help future test generation - both selector patterns and behavioral insights.',
  inputSchema: generatorDoneInputSchema,
})

/** Back-compat factory: returns the legacy OpenAI `ChatCompletionTool`
 * shape, which `AgentRunner` still takes its tools in, so the generator
 * agent keeps working. Once `AgentRunner` takes AI-SDK tools, delete
 * this function and its callers' imports. */
export function getGeneratorDoneTool() {
  return {
    type: 'function' as const,
    function: {
      name: 'done',
      description: 'Signal that the test script has been generated and saved. Include learnings that would help future test generation - both selector patterns and behavioral insights.',
      parameters: {
        type: 'object',
        properties: {
          file: {
            type: 'string',
            description: 'The file path where the test was saved',
          },
          summary: {
            type: 'string',
            description: 'Brief summary of the test that was generated',
          },
          learnings: {
            type: 'array',
            description:
              'Things you noticed while writing this test that a future run would not work out on its own. ' +
        'These are observations, not entries: the analyzer reads them after verification and decides which are worth keeping. ' +
        'Report what SURPRISED you, where the page did something other than a reasonable guess would expect. ' +
        'Do not report what is plainly visible on the page (a field\'s name, a URL you navigated to) or generic Playwright advice; ' +
        'those are dropped, and reporting nothing is a perfectly good answer.\n\n' +
              'Observations that survive must also meet these rules:\n' +
              hintQualityGatesAsPromptText(),
            items: {
              type: 'object',
              properties: {
                category: {
                  type: 'string',
                  enum: [...HINT_EMISSION_CATEGORIES],
                  description: 'What the observation is about: selector (element locators), timing (waits/delays), navigation (page flow), interaction (click/type behaviors), assertion (verification patterns), syntax (how the test framework itself behaves)',
                },
                description: {
                  type: 'string',
                  description: 'The hint learned (e.g., "Results load async - wait for loading spinner to disappear")',
                },
                element: {
                  type: 'string',
                  description: 'For selector hints: the UI element name (e.g., "search input", "results table")',
                },
                selector: {
                  type: 'string',
                  description: 'For selector hints: the Playwright selector (e.g., "getByRole(\'searchbox\')")',
                },
                antipattern: {
                  type: 'string',
                  description: 'What NOT to do (e.g., "Don\'t use exact count - results vary")',
                },
              },
              required: ['category', 'description'],
            },
          },
          // Backward-compat alias for older runs that still emit selectorLearnings
          selectorLearnings: {
            type: 'array',
            description: 'DEPRECATED: Use learnings instead. Kept for backward compatibility.',
            items: {
              type: 'object',
              properties: {
                element: { type: 'string' },
                selector: { type: 'string' },
                note: { type: 'string' },
                antipattern: { type: 'string' },
              },
              required: ['element', 'selector'],
            },
          },
        },
        required: ['file', 'summary'],
      },
    },
  }
}
