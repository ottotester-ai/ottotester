/**
 * `done` tool — planner variant.
 *
 * Submitted by the planner once it's explored enough and decided on a
 * test plan. Schema reflects the planner's output shape.
 *
 * AI-SDK-shaped exports (`plannerDoneTool`, etc.) sit alongside the
 * legacy `getPlannerDoneTool()` factory. The factory still returns the
 * OpenAI `ChatCompletionTool` shape because the planner agent runs
 * through `AgentRunner`, which still takes tools in that shape. The
 * AI-SDK shape is ready for the planner migration follow-up; until then
 * the two shapes coexist.
 */
import { tool } from 'ai'
import { z } from 'zod'
import {
  typedAssertionSchema,
  targetDesc,
  numberTargetDesc,
  numberMeasureDesc,
  savedNameDesc,
  againstDesc,
  urlPatternDesc,
  urlParamDesc,
  urlParamValueDesc,
  urlAddressDesc,
  NUMBER_MEASURES,
  NUMBER_COMPARE_OPS,
  observedLocatorSchema,
  OBSERVED_LOCATOR_KINDS,
} from '@server/db/models/mcpStep.js'

/** What `observedLocators` holds, for both schemas the planner is shown.
 * The order comes from `OBSERVED_LOCATOR_KINDS`, the same list the prompts'
 * locator order is built from, so the tool can't ask for a different one. */
const OBSERVED_LOCATORS_DESCRIPTION =
  `Locators you ACTUALLY USED to advance this step during exploration, in priority order (${OBSERVED_LOCATOR_KINDS.map(k => (k === 'role' ? '`role`+name' : `\`${k}\``)).join(' > ')}). Record only what worked — do not invent locators you did not try. Omit entirely on assertion-only or navigation-only steps that involved no DOM lookup.`
import {
  plannedDataFieldSchema,
  PLANNED_DATA_FIELD_SOURCES,
  PLANNED_DATA_FIELD_SOURCE_DESC,
  PLANNED_DATA_FIELD_COLUMN_DESC,
  PLANNED_DATA_FIELD_PAGE_ID_DESC,
  PLANNED_DATA_FIELD_OPENS_WHEN_DESC,
  PLANNED_TEST_DATA_SET_DESC,
  PLANNED_DATA_FIELD_FROM_DESC,
  PLANNED_DATA_FIELD_KINDS,
  PLANNED_DATA_CLASS_ORIGINS,
  PLANNED_DATA_CLASS_CONFIDENCES,
  ownCopySchema,
  OWN_COPIES_DESC,
  OWN_COPY_DETAILS_DESC,
} from '@server/db/models/plannedDataField.js'
import type { PlanUnreadable } from '@server/domain/testPlans/index.js'
import { planNotSavedMessage } from '@server/application/scriptProcessing/outputChecks.js'

/** Shared `.describe()` text for the planner's `plannedDataFields`
 * array — kept in one place so the zod schema and the
 * legacy JSON-Schema mirror in `getPlannerDoneTool()` stay in lockstep
 * (the `done.planner.test.ts` parity test fails if they drift). */
const plannedDataFieldsDesc =
  'The semantic data fields this test types in or checks — one entry per piece of test data, each with a stable `key` you name (the column name and the `data.<key>` the spec will read), an optional best-guess `value`, and whether it is a `fill` or an `assertion`. Name every data field here: provisioning seeds the Test Data Set from THIS list, so a field you fill or assert against but omit here gets no column. Use semantic lowercase camelCase keys (organizationName, confirmationNumber) — never field_1. When ONE value is referenced by several steps — searched, filled into a create form, then verified — emit ONE entry and reuse its key for all of them (never a second entry like `createdUsername` alongside `searchUsername` for the same identity, or the create and the verify drift apart). When a `fill` is a value you type in while creating a NEW thing that must be unique every run (a new username, email, account name, or record title, or the new name you give a thing when you rename it), set `freshPerRun: true` on that entry so the system gives it a fresh value each run and the test does not collide with itself; do NOT set it for a value used to sign in as, or to look up, something that already exists, and never for a password. When a prerequisite test provides the value, give the entry `from: { stateId, key }` instead of a value; a prerequisite test declares a value the app makes up, which it hands on, with `source: "handOn"`. Omit entirely for fixtures and tests that drive no data.'

/** Shared `.describe()` text for the Provides and Requires fields, so the
 * zod schema and the JSON-Schema mirror below say the same thing. */
const typeDesc =
  '`fixture` ONLY for a sign-in step (it signs in as a role). Every other test, a prerequisite test included, is `test`, the default: omit it.'
const stateIdDesc =
  'Provides: the one state this test leaves the app in for other tests to build on, as `entity:state` (lowercase words with hyphens, one colon), e.g. `employee:active`. Set it only on a prerequisite test other tests require. At most one test per label in the app.'
const stateRequiresDesc =
  'Requires: the states this test needs before it starts, each the `entity:state` label another test provides. Name only the last link of a chain; the links before it run too.'

/** Shared `.describe()` text for a test's cleanup, so the zod
 * schema and the JSON-Schema mirror below say the same thing. */
const cleanupStepsDesc =
  'The steps that remove what this test creates, run after the test whether it passed or failed. Plan them for a test that creates data, such as a new employee, team or leave request: find the record by the exact name this run typed (open the page that lists it and search for that name, never relying on the page the test ends on), delete it, and check it is gone by searching again. A test with a Provides label that other tests require plans them too: they run once, after every test that needs its data, so they find the record in the state those tests leave it. Leave them out for a test that creates nothing, such as one that only changes a record. They come out of the same per-test step budget.'
const noCleanupReasonDesc =
  'When the app gives no way to delete what this test creates, say why here instead of planning cleanup steps, for example "employees can only be archived, never deleted". No cleanup runs then.'

/** Shared `.describe()` text for a step's result numbers. */
const stepChecksDesc =
  "Only in a test marked \"Made from the team's own test\": the numbers of the results this step checks. Leave `expect` empty there."

const plannerStepSchema = z.object({
  perform: z.string().optional().describe('Action to perform'),
  expect: z
    .array(typedAssertionSchema)
    .describe('Typed assertion clauses — the expected outcomes of this step'),
  // The results of a team's own test that this step checks, by number.
  checks: z.array(z.number().int()).optional().describe(stepChecksDesc),
  // Record locators you actually used to advance this step
  // during MCP exploration. Generator reads them inline with the step
  // and prefers the first when present. Omit the field entirely on
  // steps that performed no DOM action; do not emit an empty array.
  observedLocators: z
    .array(observedLocatorSchema)
    .optional()
    .describe(
      OBSERVED_LOCATORS_DESCRIPTION,
    ),
})

const plannerTestSchema = z.object({
  name: z.string().describe('Test case name'),
  file: z.string().describe('Output file path'),
  description: z
    .string()
    .describe(
      'A 1–2 sentence articulation of what defect this test would catch if the feature broke. At least one check in this test must fail if this defect happens. Persisted to TestCase.description.',
    ),
  // Optional in v1: when present, the dispatcher prefers this over the
  // regex-based `inferIntent` fallback in dispatcher.ts. Planner-emitted
  // intent is more reliable than name-pattern inference because the
  // planner knows what it intended to test. The auditor reads
  // intent as signal for each test's `objectiveCompletion` (is this test
  // aimed at what the user's request implies?). Absent → fall back to
  // inference (backward compat with older plans, no behavior change
  // for older corpora).
  intent: z
    .enum(['happy-path', 'negative', 'edge-case'])
    .optional()
    .describe(
      "Classification of what this test is checking. Decide IN ORDER: `edge-case` if the point of the test is a boundary (a limit, an empty value, a maximum); else `happy-path` if it uses correct values expecting the feature to work; else `negative` (bad input, or the app refusing or surfacing an error). The three are exhaustive. Fixture-type tests can omit.",
    ),
  steps: z.array(plannerStepSchema),
  type: z.enum(['test', 'fixture']).optional().describe(typeDesc),
  stateId: z.string().optional().describe(stateIdDesc),
  stateRequires: z.array(z.string()).optional().describe(stateRequiresDesc),
  // The semantic data contract. Name every field this
  // test fills or asserts against; the column name and the spec's
  // `data.<key>` both come from the `key` here, fixed at plan time.
  plannedDataFields: z
    .array(plannedDataFieldSchema)
    .optional()
    .describe(plannedDataFieldsDesc),
  // The picked Test Data Set this test reads, if any.
  testDataSetId: z.string().min(1).optional().describe(PLANNED_TEST_DATA_SET_DESC),
  // ADR 0041 — a Requires whose chain this test runs on its own.
  ownCopies: z.array(ownCopySchema).optional().describe(OWN_COPIES_DESC),
  // Cleanup: removing what this test creates, or why it can't be.
  cleanupSteps: z.array(plannerStepSchema).optional().describe(cleanupStepsDesc),
  noCleanupReason: z.string().optional().describe(noCleanupReasonDesc),
})

const plannerSuiteSchema = z.object({
  name: z.string().describe('Suite name'),
  tests: z.array(plannerTestSchema),
})

const plannerPlanSchema = z.object({
  overview: z.string().describe('Brief description of the application and testing scope'),
  suites: z.array(plannerSuiteSchema),
})

export const plannerDoneInputSchema = z.object({
  plan: plannerPlanSchema.describe('The complete test plan in JSON format'),
  summary: z.string().describe('Brief summary of what was explored and planned'),
})

export type PlannerDoneInput = z.infer<typeof plannerDoneInputSchema>

/** AI SDK tool object for the planner's terminal `done` call. */
export const plannerDoneTool = tool({
  description:
    'Submit the completed test plan. Call this when you have explored enough and planned sufficient test cases.',
  inputSchema: plannerDoneInputSchema,
})

/**
 * Legacy JSON-Schema equivalent of `typedAssertionSchema`.
 * Hand-written `oneOf` of eleven branches, each with a `const` on
 * `kind` — the JSON-Schema mirror of zod's `discriminatedUnion`. Kept
 * in sync with `typedAssertionSchema` above; the
 * `done.planner.test.ts` parity test fails if they drift. Consumed by
 * `getPlannerDoneTool()` for the planner agent, whose runner still
 * takes its tools in the OpenAI shape.
 */
export const TYPED_ASSERTION_JSON_SCHEMA = {
  oneOf: [
    {
      type: 'object',
      properties: {
        kind: { type: 'string', const: 'visible' },
        target: { type: 'string', description: targetDesc },
        value: { type: 'boolean', description: 'true = the target is visible; false = the target is not visible' },
      },
      required: ['kind', 'target', 'value'],
    },
    {
      type: 'object',
      properties: {
        kind: { type: 'string', const: 'checked' },
        target: { type: 'string', description: targetDesc },
        value: { type: 'boolean', description: 'true = the checkbox/radio is checked; false = unchecked. Covers both checkbox and radio.' },
      },
      required: ['kind', 'target', 'value'],
    },
    {
      type: 'object',
      properties: {
        kind: { type: 'string', const: 'enabled' },
        target: { type: 'string', description: targetDesc },
        value: { type: 'boolean', description: 'true = the control is enabled; false = disabled' },
      },
      required: ['kind', 'target', 'value'],
    },
    {
      type: 'object',
      properties: {
        kind: { type: 'string', const: 'text_equals' },
        target: { type: 'string', description: targetDesc },
        value: { type: 'string', description: 'The exact text the target must equal' },
      },
      required: ['kind', 'target', 'value'],
    },
    {
      type: 'object',
      properties: {
        kind: { type: 'string', const: 'text_contains' },
        target: { type: 'string', description: targetDesc },
        value: { type: 'string', description: 'A substring the target text must contain' },
      },
      required: ['kind', 'target', 'value'],
    },
    {
      type: 'object',
      properties: {
        kind: { type: 'string', const: 'value_equals' },
        target: { type: 'string', description: targetDesc },
        value: { type: 'string', description: 'The exact value an input/field must hold' },
      },
      required: ['kind', 'target', 'value'],
    },
    {
      type: 'object',
      properties: {
        kind: { type: 'string', const: 'count_equals' },
        target: { type: 'string', description: targetDesc },
        value: { type: 'integer', minimum: 0, description: 'The exact number of matching elements expected' },
      },
      required: ['kind', 'target', 'value'],
    },
    {
      type: 'object',
      properties: {
        kind: { type: 'string', const: 'url_matches' },
        pattern: { type: 'string', description: urlPatternDesc },
      },
      required: ['kind', 'pattern'],
    },
    {
      type: 'object',
      properties: {
        kind: { type: 'string', const: 'url_param_equals' },
        param: { type: 'string', description: urlParamDesc },
        value: { type: 'string', description: urlParamValueDesc },
      },
      required: ['kind', 'param', 'value'],
    },
    {
      type: 'object',
      properties: {
        kind: { type: 'string', const: 'url_equals' },
        value: { type: 'string', description: urlAddressDesc },
      },
      required: ['kind', 'value'],
    },
    {
      type: 'object',
      properties: {
        kind: { type: 'string', const: 'freeform' },
        text: { type: 'string', description: 'Free-text assertion — use only when no typed kind fits the intent' },
      },
      required: ['kind', 'text'],
    },
    {
      type: 'object',
      properties: {
        kind: { type: 'string', const: 'number_saved' },
        target: { type: 'string', description: numberTargetDesc },
        measure: { type: 'string', enum: [...NUMBER_MEASURES], description: numberMeasureDesc },
        name: { type: 'string', description: savedNameDesc },
      },
      required: ['kind', 'target', 'measure', 'name'],
    },
    {
      // Exactly one of `against` / `value`. JSON Schema's `oneOf` could
      // say so, but a nested `oneOf` inside a branch has confused
      // models; the zod schema and `planSavedNumberProblems` enforce it.
      type: 'object',
      properties: {
        kind: { type: 'string', const: 'number_compare' },
        target: { type: 'string', description: numberTargetDesc },
        measure: { type: 'string', enum: [...NUMBER_MEASURES], description: numberMeasureDesc },
        op: { type: 'string', enum: [...NUMBER_COMPARE_OPS], description: 'How the number read now compares with the saved or fixed number' },
        against: { type: 'string', description: againstDesc },
        value: { type: 'number', description: 'A fixed number to compare against. Use this or `against`, never both.' },
      },
      required: ['kind', 'target', 'measure', 'op'],
    },
  ],
} as const


/**
 * What the planner is told when its `done` plan can't be read, so it can
 * send it again. A fixed sentence on purpose: it never quotes what was sent
 * or the JSON parser's own error, because it goes back to the model and
 * into the run log.
 */
export function planUnreadableMessage(why: PlanUnreadable): string {
  const problem = why === 'not-json'
    ? '`plan` was sent as text that is not valid JSON'
    : '`plan` has no `suites` list'
  return planNotSavedMessage({ why: problem, fix: 'Send `plan` as an object with an `overview` and a `suites` list' })
}

/** One planned step in the JSON-Schema mirror, kept in parity with
 * `plannerStepSchema` (zod). Shared by a test's steps and its cleanup
 * steps, so the two can't drift. */
const PLANNER_STEP_JSON_SCHEMA = {
  type: 'object',
  properties: {
    perform: { type: 'string', description: 'Action to perform' },
    expect: {
      type: 'array',
      items: TYPED_ASSERTION_JSON_SCHEMA,
      description: 'Typed assertion clauses — the expected outcomes of this step',
    },
    checks: { type: 'array', items: { type: 'integer' }, description: stepChecksDesc },
    // Locators you actually used to advance this step.
    observedLocators: {
      type: 'array',
      description:
        OBSERVED_LOCATORS_DESCRIPTION,
      items: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: [...OBSERVED_LOCATOR_KINDS] },
          selector: { type: 'string' },
        },
        required: ['kind', 'selector'],
      },
    },
  },
  required: ['expect'],
}

/** Back-compat factory: returns the legacy OpenAI `ChatCompletionTool`
 * shape, which `AgentRunner` still takes its tools in, so the planner
 * agent keeps working. Once `AgentRunner` takes AI-SDK tools, delete
 * this function and its callers' imports. */
export function getPlannerDoneTool() {
  return {
    type: 'function' as const,
    function: {
      name: 'done',
      description: 'Submit the completed test plan. Call this when you have explored enough and planned sufficient test cases.',
      parameters: {
        type: 'object',
        properties: {
          plan: {
            type: 'object',
            description: 'The complete test plan in JSON format',
            properties: {
              overview: {
                type: 'string',
                description: 'Brief description of the application and testing scope',
              },
              suites: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    name: { type: 'string', description: 'Suite name' },
                    tests: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          name: { type: 'string', description: 'Test case name' },
                          file: { type: 'string', description: 'Output file path' },
                          description: {
                            type: 'string',
                            description: 'A 1–2 sentence articulation of what defect this test would catch if the feature broke. At least one check in this test must fail if this defect happens. Persisted to TestCase.description.',
                          },
                          intent: {
                            type: 'string',
                            enum: ['happy-path', 'negative', 'edge-case'],
                            description:
                              "Classification of what this test is checking. Decide IN ORDER: `edge-case` if the point of the test is a boundary (a limit, an empty value, a maximum); else `happy-path` if it uses correct values expecting the feature to work; else `negative` (bad input, or the app refusing or surfacing an error). The three are exhaustive. Fixture-type tests can omit.",
                          },
                          type: { type: 'string', enum: ['test', 'fixture'], description: typeDesc },
                          stateId: { type: 'string', description: stateIdDesc },
                          stateRequires: { type: 'array', items: { type: 'string' }, description: stateRequiresDesc },
                          testDataSetId: { type: 'string', description: PLANNED_TEST_DATA_SET_DESC },
                          // ADR 0041 — kept in parity with `ownCopySchema` (zod).
                          ownCopies: {
                            type: 'array',
                            description: OWN_COPIES_DESC,
                            items: {
                              type: 'object',
                              properties: {
                                stateId: { type: 'string', description: 'A Requires label of this test whose chain it runs on its own.' },
                                details: {
                                  type: 'array',
                                  description: OWN_COPY_DETAILS_DESC,
                                  items: {
                                    type: 'object',
                                    properties: {
                                      stateId: { type: 'string', description: 'The label of a test in the copied chain.' },
                                      key: { type: 'string', description: 'A field that test types in.' },
                                      value: { type: 'string', description: 'What to type there for this copy.' },
                                    },
                                    required: ['stateId', 'key', 'value'],
                                    additionalProperties: false,
                                  },
                                },
                              },
                              required: ['stateId'],
                              additionalProperties: false,
                            },
                          },
                          steps: { type: 'array', items: PLANNER_STEP_JSON_SCHEMA },
                          // Cleanup, kept in parity with the zod schema above.
                          cleanupSteps: { type: 'array', description: cleanupStepsDesc, items: PLANNER_STEP_JSON_SCHEMA },
                          noCleanupReason: { type: 'string', description: noCleanupReasonDesc },
                          // Semantic data contract. Kept
                          // in parity with `plannedDataFieldSchema` (zod)
                          // above; `done.planner.test.ts` fails on drift.
                          plannedDataFields: {
                            type: 'array',
                            description: plannedDataFieldsDesc,
                            items: {
                              type: 'object',
                              properties: {
                                key: {
                                  type: 'string',
                                  description:
                                    'Semantic, stable identifier for this data field — becomes the Test Data column name and the `data.<key>` the spec reads. lowercase camelCase (organizationName, confirmationNumber). NEVER field_1 / field_N.',
                                },
                                value: {
                                  type: 'string',
                                  description:
                                    'Best-guess seed value for this field (the value you would type, or expect to see). Optional — omit when you have no concrete value yet; the system fills a realistic default.',
                                },
                                source: {
                                  type: 'string',
                                  enum: [...PLANNED_DATA_FIELD_SOURCES],
                                  description: PLANNED_DATA_FIELD_SOURCE_DESC,
                                },
                                // ADR 0041 — where a prerequisite test provides this value.
                                from: {
                                  type: 'object',
                                  description: PLANNED_DATA_FIELD_FROM_DESC,
                                  properties: {
                                    stateId: { type: 'string', description: "The Provides label of a test in this test's own chain: one it requires, or one further up." },
                                    key: { type: 'string', description: 'The key of a field that test declares.' },
                                  },
                                  required: ['stateId', 'key'],
                                  additionalProperties: false,
                                },
                                kind: {
                                  type: 'string',
                                  enum: [...PLANNED_DATA_FIELD_KINDS],
                                  description:
                                    '`text` (default — omit it) for a value field; `file` for a file-upload field the test exercises via a file input. A `file` field is read at runtime as `data.<key>.path` and carries NO seed value.',
                                },
                                freshPerRun: {
                                  type: 'boolean',
                                  description:
                                    'Set true ONLY for a value you type in while creating a NEW thing that must be unique every run — a new username, email, account name, or record title, or the new name you give a thing when you rename it. Do NOT set it for a value used to sign in as, or to look up, something that already exists, and never for a password. The system gives this field a fresh value each run so the test does not collide with itself on a re-run.',
                                },
                                // VALID input classes for this fill field. Kept in
                                // parity with `plannedDataClassSchema` (zod) above. Populated
                                // only when the user prompt asks for input variations.
                                classes: {
                                  type: 'array',
                                  description:
                                    'Distinct VALID input classes for this fill field — one representative value each — ONLY when the "Add input variations" instruction is present in the prompt. Omit entirely otherwise; never an empty array.',
                                  items: {
                                    type: 'object',
                                    properties: {
                                      key: {
                                        type: 'string',
                                        description:
                                          'Stable class identity within the field, from the observed constraint (option:express, min, max, format:email) — never the value.',
                                      },
                                      label: {
                                        type: 'string',
                                        description: 'Plain-language class name the operator reads, e.g. "Shipping method: express".',
                                      },
                                      value: { type: 'string', description: 'One representative (valid, accepting) value for this class.' },
                                      origin: {
                                        type: 'string',
                                        enum: [...PLANNED_DATA_CLASS_ORIGINS],
                                        description: 'dom-constraint | refdoc | probed | heuristic (descending trust).',
                                      },
                                      confidence: {
                                        type: 'string',
                                        enum: [...PLANNED_DATA_CLASS_CONFIDENCES],
                                        description: 'high for observed/confirmed; low for a guess (flags the seeded row for review).',
                                      },
                                    },
                                    required: ['key', 'label', 'value', 'origin', 'confidence'],
                                  },
                                },
                                column: { type: 'string', description: PLANNED_DATA_FIELD_COLUMN_DESC },
                                pageId: { type: 'string', description: PLANNED_DATA_FIELD_PAGE_ID_DESC },
                                opensWhen: { type: 'string', description: PLANNED_DATA_FIELD_OPENS_WHEN_DESC },
                              },
                              required: ['key', 'source'],
                            },
                          },
                        },
                        required: ['name', 'file', 'description', 'steps'],
                      },
                    },
                  },
                  required: ['name', 'tests'],
                },
              },
            },
            required: ['overview', 'suites'],
          },
          summary: {
            type: 'string',
            description: 'Brief summary of what was explored and planned',
          },
        },
        required: ['plan', 'summary'],
      },
    },
  }
}
