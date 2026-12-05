/**
 * Tools for proposed tests: the tests OttoTester suggests from an app's
 * references and imported issues, plus the ones a person adds by hand.
 * A proposed test is a plan in words, not yet a script; creating tests
 * from proposed ones is in `tests.ts`.
 *
 * The API's list sends each proposed test's search vector (over a thousand
 * numbers); the reply here leaves it out, with every other field it does
 * not name.
 *
 * Proposing tests again first removes the proposed tests nobody edited or
 * used, then reads the references afresh. That tool says so, and tells the
 * agent to ask first. A zip of existing tests is read again by the same
 * routes, as the screen does, but its proposed tests stay: the read rewrites
 * in place each one nobody edited.
 */
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { ToolContext } from './index.js'
import { appId, appPath, TEST_KINDS, workspaceId } from './inputs.js'
import { answer, capped, cleanOptional, cleanText, compact, list, MAX_NAME, obj, str, when } from './output.js'

/** The longest a proposed test's description may be, as the API allows. */
const MAX_DESCRIPTION = 1_000
/** The most proposed tests one reply lists. */
const MAX_LISTED = 500
/** The most steps one proposed test carries in a reply or an edit. */
const MAX_STEPS = 50
/** The most tags shown for one proposed test. */
const MAX_TAGS = 50

const intent = z
  .enum(TEST_KINDS)
  .describe('What the test checks: the usual path, a refusal, or an unusual case.')
const tags = z
  .array(z.enum(['authentication', 'search', 'create', 'read', 'update', 'delete', 'validation', 'navigation', 'permissions']))
  .max(9)
  .describe('What the test is about.')
const steps = z
  .array(
    z.object({
      perform: z.string().max(MAX_DESCRIPTION).optional().describe('What to do, such as "Click Save".'),
      expect: z.array(z.string().min(1).max(MAX_DESCRIPTION)).min(1).describe('What should be true afterwards.'),
    }),
  )
  .max(MAX_STEPS)
  .describe('The steps, each with what to do and what to expect. OttoTester works out the details when it writes the test.')

/** The API's step shape, from the plain one the agent sends. */
function toApiSteps(value: z.infer<typeof steps> | undefined) {
  return value?.map(s => compact({ perform: s.perform, expect: s.expect.map(e => ({ kind: 'freeform', description: e })) }))
}

/** One proposed test as it goes out. */
export function proposedTest(raw: unknown, secrets: readonly string[], withSteps: boolean) {
  const t = obj(raw)
  const tags = capped(list(t.tags).filter((x): x is string => typeof x === 'string'), MAX_TAGS)
  const preconditions = capped(list(t.preconditions), MAX_STEPS)
  const allSteps = capped(list(t.steps), MAX_STEPS)
  return compact({
    id: str(t._id),
    name: cleanText(t.name, secrets, MAX_NAME),
    description: cleanOptional(t.description, secrets),
    intent: str(t.intent),
    priority: str(t.priority),
    tags: tags.shown.map(tag => cleanText(tag, secrets, MAX_NAME)),
    tagsNotShown: tags.notShown,
    archived: t.active === false ? true : undefined,
    addedBy: t.source === 'user-created' ? 'person' : 'OttoTester',
    edited: t.userEdited === true ? true : undefined,
    fromReference: str(t.referenceDocId),
    fromIssue: str(t.linkedDisplayKey),
    // Kept after its reference or imported issue was deleted, because it
    // was edited or a test was made from it. The API sets the one mark for
    // both sources, so this names neither; `fromIssue` stays on an issue's.
    sourceDeleted: t.wasOrphaned === true ? true : undefined,
    preconditions: withSteps ? preconditions.shown.map(p => cleanText(p, secrets)) : undefined,
    preconditionsNotShown: withSteps ? preconditions.notShown : undefined,
    steps: withSteps
      ? allSteps.shown.map(s => {
          const step = obj(s)
          const expect = capped(list(step.expect), MAX_STEPS)
          return compact({
            perform: cleanOptional(step.perform, secrets),
            expect: expect.shown.map(e => cleanText(obj(e).description, secrets)),
            expectNotShown: expect.notShown,
          })
        })
      : undefined,
    stepsNotShown: withSteps ? allSteps.notShown : undefined,
    updatedAt: when(t.updatedAt),
  })
}

export function registerProposedTestTools(server: McpServer, ctx: ToolContext): void {
  const { api, secrets } = ctx

  server.registerTool(
    'list_proposed_tests',
    {
      title: 'List proposed tests',
      description:
        "Lists an app's proposed tests: the tests OttoTester suggests from its references and imported issues, and " +
        'the ones people added. A proposed test is a plan in words; create_tests_from_proposed turns some into real tests. ' +
        'One marked sourceDeleted was kept after the reference or issue it came from was deleted.',
      inputSchema: {
        workspaceId,
        appId,
        includeArchived: z.boolean().optional().describe('Also list archived ones.'),
        withSteps: z.boolean().optional().describe('Include each one\'s preconditions and steps.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    args =>
      answer(
        api.get(`${appPath(args.workspaceId, args.appId)}/candidates`, {
          includeInactive: args.includeArchived ? 'true' : undefined,
        }),
        secrets,
        raw => {
          const { shown, notShown } = capped(list(raw), MAX_LISTED)
          return compact({
            proposedTests: shown.map(t => proposedTest(t, secrets, args.withSteps === true)),
            proposedTestsNotShown: notShown,
          })
        },
      ),
  )

  server.registerTool(
    'add_proposed_test',
    {
      title: 'Add a proposed test',
      description:
        'Adds a proposed test to an app by hand: a name, what it checks, and optionally its steps. It spends no AI ' +
        'credits. Set a priority afterwards with edit_proposed_test. A test with the same name as one the app already ' +
        'has is refused.',
      inputSchema: {
        workspaceId,
        appId,
        name: z.string().min(1).max(MAX_NAME).describe('A short name, such as "Reset a forgotten password".'),
        description: z.string().min(1).max(MAX_DESCRIPTION).describe('What the test checks, in a sentence or two.'),
        intent: intent.optional(),
        preconditions: z.array(z.string().min(1).max(MAX_DESCRIPTION)).max(20).optional().describe('What must be true before it starts.'),
        steps: steps.optional(),
        tags: tags.optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    args =>
      answer(
        api.post(
          `${appPath(args.workspaceId, args.appId)}/candidates`,
          compact({
            name: args.name,
            description: args.description,
            intent: args.intent,
            preconditions: args.preconditions,
            steps: toApiSteps(args.steps),
            tags: args.tags,
          }),
        ),
        secrets,
        raw => proposedTest(raw, secrets, true),
      ),
  )

  server.registerTool(
    'edit_proposed_test',
    {
      title: 'Edit a proposed test',
      description:
        'Changes a proposed test: any of its name, description, what it checks, preconditions, steps, tags and ' +
        'priority, or brings an archived one back. Fields left out stay as they are.',
      inputSchema: {
        workspaceId,
        appId,
        proposedTestId: z.string().min(1).describe('The proposed test id, from list_proposed_tests.'),
        name: z.string().min(1).max(MAX_NAME).optional(),
        description: z.string().min(1).max(MAX_DESCRIPTION).optional(),
        intent: intent.optional(),
        preconditions: z.array(z.string().min(1).max(MAX_DESCRIPTION)).max(20).optional(),
        steps: steps.optional(),
        tags: tags.optional(),
        priority: z.enum(['P0', 'P1', 'P2', 'P3']).nullable().optional().describe('P0 is most important. null clears it.'),
        restore: z.literal(true).optional().describe('Bring an archived proposed test back.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    args =>
      answer(
        api.patch(
          `${appPath(args.workspaceId, args.appId)}/candidates/${encodeURIComponent(args.proposedTestId)}`,
          compact({
            name: args.name,
            description: args.description,
            intent: args.intent,
            preconditions: args.preconditions,
            steps: toApiSteps(args.steps),
            tags: args.tags,
            priority: args.priority,
            active: args.restore,
          }),
        ),
        secrets,
        raw => proposedTest(raw, secrets, true),
      ),
  )

  server.registerTool(
    'propose_tests',
    {
      title: 'Propose tests again',
      description:
        "Has OttoTester read an app's references again and propose tests from them, for one reference or for all. It " +
        'returns at once and carries on in the background, and it spends AI credits. Before reading, it removes the ' +
        'proposed tests nobody edited or used that came from the named reference, or from every reference when none ' +
        'is named, so ask the person first. Edited ones, and ones tests were made from, stay. A reference of existing ' +
        'tests keeps its proposed tests: each one nobody edited is rewritten in place, even one a test was made from. ' +
        'Each test in it that OttoTester can read is read and paid for again, so read one again only when the person ' +
        'asks or its read failed. Leaving out referenceId reads those again too.',
      inputSchema: {
        workspaceId,
        appId,
        referenceId: z.string().min(1).optional().describe('Only this reference, from list_references. Leave out for all of them.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    args => {
      const base = appPath(args.workspaceId, args.appId)
      const path = args.referenceId
        ? `${base}/reference-docs/${encodeURIComponent(args.referenceId)}/re-propose`
        : `${base}/candidates/re-propose-all`
      return answer(api.post(path, {}), secrets, raw =>
        compact({ started: true, note: cleanOptional(obj(raw).message, secrets) }),
      )
    },
  )
}
