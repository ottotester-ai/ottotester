/**
 * `shared.browserTools`: how the planner and the generator use the browser
 * tools, written once for both.
 *
 * Both agents drive the same browser. The generator's own text carried
 * the detailed rules (what a reply shows, when to take a snapshot, refs
 * against selectors), and the planner had a shorter copy of its own with
 * a different locator order. So the order the planner recorded was not
 * the order the generator was told to prefer, and the generator used the
 * planner's first locator anyway. This block holds the rules both agents
 * need, so they read the same words.
 *
 * A block of its own, not part of `shared.playwrightCodeRules`: the healer
 * includes the code rules and has no browser, so browser tools must not
 * appear there. `shared.browserObservability` says what a test can check,
 * not how to use the tools. Rules about tools only the generator has
 * (`browser_fill_form`, `browser_generate_locator`) stay in its own text.
 *
 * Every line that states how a tool behaves is rendered from
 * `BROWSER_TOOL_FACTS`, where a test on the real tool checks it, or, for
 * our fill tools, from their own schemas, and filled into the block
 * through a token. `browserToolFactLines` lists
 * those lines, and a test fails when the built block lacks one, so an
 * edit that rewords one by hand is caught. What a reply shows depends on
 * `INLINE_ACTION_SNAPSHOTS_ENABLED`, so the block is built for one value
 * of it (`toolReplyTokens`).
 */
import { getActive, registerPromptDefault } from '@server/domain/prompts/promptRepository.js'
import { OBSERVED_LOCATOR_KINDS } from '@server/db/models/mcpStep.js'
import { BROWSER_TOOL_FACTS } from './browserToolFacts.js'
import { GENERATED_ID_EXCEPTION } from './playwrightCodeRules.js'
import { getFillFromTestDataTool } from '../../mcp/tools/fillFromTestData.js'
import { getFillLoginStepTool } from '../../mcp/tools/fillLoginStep.js'
import { APP_UNAVAILABLE_RULE } from '../../mcp/tools/reportAppUnavailable.js'
import { interpolate, type PromptSource } from './promptComposer.js'

/** Registered name of the block. */
export const BROWSER_TOOLS_PROMPT = 'shared.browserTools'

/** A call as the facts name it, in prompt words: "`browser_type` with
 * `submit`", "`browser_press_key` with Enter". */
function callWords(call: string): string {
  const [tool, , variant] = call.split(' ')
  if (!variant) return `\`${tool}\``
  return `\`${tool}\` with ${variant === 'Enter' ? 'Enter' : `\`${variant}\``}`
}

function listWords(items: readonly string[]): string {
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')}, and ${items.at(-1)}`
}

/** The reply group of calls that link a snapshot file, from the fact. */
const LINKED_GROUP = `- **A link to a snapshot file you cannot open, with the page address and title:** ${listWords(BROWSER_TOOL_FACTS.actionLinksSnapshotFile.value.map(callWords))}. The link is not the page: to see the page, call \`browser_snapshot\`.`

/** The reply group of calls that carry the page inline, from the fact. */
const INLINE_GROUP = `- **The page's snapshot, with the page address and title:** ${listWords(BROWSER_TOOL_FACTS.inlinedActionShowsPage.value.filter(c => c !== 'browser_snapshot').map(callWords))}.`

/** A tool's fields that take a locator, read from its own schema: the ones
 * whose description says they hold a locator. So the block names the
 * fields each fill tool really has, and a renamed or removed field
 * changes the sentence instead of leaving it wrong. */
export function locatorFieldsOf(tool: { function: { name: string; parameters: { properties: Record<string, { description?: string }> } } }): { tool: string; fields: string[] } {
  const fields = Object.entries(tool.function.parameters.properties)
    .filter(([, p]) => /\blocators?\b/i.test(p.description ?? ''))
    .map(([name]) => name)
  return { tool: tool.function.name, fields }
}

/** Which of our tools take a locator string, and in which fields. */
export const FILL_TOOL_LOCATOR_FIELDS = [getFillLoginStepTool(), getFillFromTestDataTool()].map(locatorFieldsOf)

/** The sentence on the fill tools' locator fields, from their schemas.
 * Not a fact checked on the browser: the handlers don't refuse a ref, it
 * just matches nothing, so there is no behavior to pin. */
const FILL_TOOLS_TAKE_LOCATORS = `${listWords(FILL_TOOL_LOCATOR_FIELDS.map(t => `\`${t.tool}\``))} take Playwright locator strings: ${listWords(FILL_TOOL_LOCATOR_FIELDS.map(t => `\`${t.tool}\` in ${listWords(t.fields.map(f => `\`${f}\``))}`))}. A ref such as \`e12\` matches nothing there.`

const FILL_TOOLS_REPORT = "- **What the fill tools report:** `fill_login_step` says whether the sign-in step worked and gives the page address and title, and when it can't find a field, the inputs and buttons it saw. `fill_from_test_data` says which column it filled."

const REF_NOT_FOUND = 'If you get "Ref not found", the page has changed: take a new snapshot and find the element there, instead of retrying the same ref.'

const NOT_NEEDED = "A snapshot you don't need costs a step, and room you need for later work."

/**
 * What a browser tool's reply shows, and when to take a snapshot, for one
 * value of `INLINE_ACTION_SNAPSHOTS_ENABLED`: with it off, an action's
 * reply only links its snapshot and the agent must call
 * `browser_snapshot`; with it on, our client puts that snapshot in the
 * reply, and it counts as having seen the page. One function, so the two
 * rules always describe the same version.
 */
export function toolReplyTokens(inlineActionSnapshots: boolean): { toolReplyRule: string; snapshotRule: string } {
  return inlineActionSnapshots
    ? {
        toolReplyRule: `**An action that changes the page shows you the page in its reply.** Its reply has a \`### Snapshot\` section, the same one \`browser_snapshot\` gives, with the page's elements and refs. Refs look like \`e12\`, \`e45\`. What each reply carries:
${INLINE_GROUP}
- **The page address and title, only when they change:** every other browser tool, plain \`browser_type\` and other keys among them. After one of these, call \`browser_snapshot\` when you need the page.
${FILL_TOOLS_REPORT}

So after an action whose reply carries a snapshot, use refs from that snapshot: it counts as having seen the page. After one whose reply has none, call \`browser_snapshot\` before you use a ref. Use refs only from the newest snapshot you have. ${REF_NOT_FOUND}

**Example after page change**:
\`\`\`
1. browser_click({ target: 'e45', element: 'Save button', intent: 'Save the form' })      // the reply shows the new page
2. browser_click({ target: 'e23', element: 'Close button', intent: 'Close the notice' })  // a ref from that reply's snapshot
3. browser_type({ target: 'e31', element: 'Name', text: 'Casey', intent: 'Type the name' }) // no snapshot in this reply
4. browser_snapshot({})                                                                   // see the page again
5. browser_click({ target: '#save', element: 'Save button', intent: 'Save again' })       // a selector that matches one element
\`\`\``,
        snapshotRule: `When an action's reply has a \`### Snapshot\` section, you have seen the page: use the refs in it. Call \`browser_snapshot\` only when you need the page and the last reply has no snapshot. ${NOT_NEEDED}`,
      }
    : {
        toolReplyRule: `**No action's reply carries the page's element tree or its refs. \`browser_snapshot\` is the only way to get them.** Refs look like \`e12\`, \`e45\`. What each reply does carry:
${LINKED_GROUP}
- **The page address and title, only when they change:** every other browser tool, plain \`browser_type\` and other keys among them.
${FILL_TOOLS_REPORT}

So after any action that changes the page (a click, a navigation, a submit), call \`browser_snapshot\` before you use a ref, and use refs only from your newest snapshot. ${REF_NOT_FOUND}

**Example after page change**:
\`\`\`
1. browser_click({ target: 'e45', element: 'Save button', intent: 'Save the form' })     // the page changes
2. browser_snapshot({})                                                                  // fresh refs
3. browser_click({ target: 'e23', element: 'Close button', intent: 'Close the notice' }) // a ref from the new snapshot
4. browser_click({ target: '#save', element: 'Save button', intent: 'Save again' })      // a selector that matches one element
\`\`\``,
        snapshotRule: `No tool but \`browser_snapshot\` shows you the page's elements. Take one when you need the page, and only then: when nothing on the page has changed since your last snapshot, use the refs you have instead of taking another. ${NOT_NEEDED}`,
      }
}

/** The locator kinds in the order the agents prefer them, as the block
 * says it. From `OBSERVED_LOCATOR_KINDS`, so the order the planner
 * records in and the order the generator is told are one list. */
const LOCATOR_ORDER = OBSERVED_LOCATOR_KINDS.map(k => `\`${k}\``).join(', then ')

/** Tokens that hold no setting: each a fact's statement, the locator
 * order, or the code rules' phrase for which ids not to use.
 *
 * The phrase, not the code rules' whole `GENERATED_ID_RULE`: the generator
 * includes both blocks and would read that sentence twice. The planner,
 * which doesn't include the code rules, gets the exception from the same
 * constant. */
const FIXED_TOKENS = {
  regionSnapshotFact: BROWSER_TOOL_FACTS.snapshotTakesRegion.statement,
  targetFact: BROWSER_TOOL_FACTS.targetTakesSelector.statement,
  noIdsFact: BROWSER_TOOL_FACTS.snapshotShowsNoIds.statement,
  locatorOrder: LOCATOR_ORDER,
  generatedIdException: GENERATED_ID_EXCEPTION,
  fillToolsTakeLocators: FILL_TOOLS_TAKE_LOCATORS,
  // The stop rule, from the one sentence the tool's description uses.
  appUnavailableRule: APP_UNAVAILABLE_RULE,
}

/**
 * The lines in the built block that state how a tool behaves, each
 * rendered from `BROWSER_TOOL_FACTS`, or for our fill tools, from their
 * own schemas. The checker looks for each one in
 * the built block, so a line that is deleted or reworded in the block's
 * text fails it. Not the rest of the block: it is advice, not a fact a
 * test on the real tool can check.
 */
export function browserToolFactLines(inlineActionSnapshots: boolean): string[] {
  return [
    inlineActionSnapshots ? INLINE_GROUP : LINKED_GROUP,
    FIXED_TOKENS.regionSnapshotFact,
    FIXED_TOKENS.targetFact,
    FIXED_TOKENS.noIdsFact,
    FIXED_TOKENS.fillToolsTakeLocators,
  ]
}

const DEFAULT_BROWSER_TOOLS = `## Using the browser tools

How to see the page and act on it. These rules hold for every browser tool you have.

### What each tool's reply shows

{{toolReplyRule}}

### When to take a snapshot

{{snapshotRule}}

### Seeing part of the page

{{regionSnapshotFact}} On a long page, when you need only one part of it, such as a form or a results table, pass that part's ref or selector as \`target\`. A smaller snapshot is quicker to read and leaves more room for the rest of your work.

### Refs and selectors

{{targetFact}} Use the ref when the snapshot shows the element: it is exactly what you saw. Use a selector when you already know one that matches only that element, so you don't need a new snapshot to act. Every action also takes an \`intent\`, a few words saying what the call is for.

{{fillToolsTakeLocators}}

### Locator order

Prefer locators in this order, named by the \`kind\` the planner records: {{locatorOrder}}. Use the first kind that matches only the element you mean. One exception: an element's id wins over all of them, {{generatedIdException}}.

### Reading an element's id

{{noIdsFact}} So a snapshot never tells you an id. When no role, label, text or test id locator matches only the element you mean, you may read its id with one \`browser_evaluate\` call on that element:
\`\`\`
browser_evaluate({ function: '(element) => element.id', element: 'Account number', target: 'e52', intent: 'Read its id' })
\`\`\`
Read each element's id at most once, and only for an element you will use.

### When the page isn't the app

{{appUnavailableRule}}`

registerPromptDefault(
  BROWSER_TOOLS_PROMPT,
  'shared',
  DEFAULT_BROWSER_TOOLS,
  {
    description:
      "How the planner and the generator see the page and act on it with the browser tools: what each reply shows, when to take a snapshot, refs against selectors, the locator order, reading an id, and stopping when the page isn't the app. Included by both. {{toolReplyRule}} and {{snapshotRule}} follow whether an action's reply carries the page's snapshot (INLINE_ACTION_SNAPSHOTS_ENABLED). The other tokens hold checked facts about the tools, the locator order, and the stop rule its tool also states; keep them, so they stay right.",
  },
)

/** The block ready to compose, and the version it came from. Mirrors
 * `BrowserObservabilityBlock`. */
export interface BrowserToolsBlock {
  block: string
  source: PromptSource
}

/** Fetch the block and fill its tokens for one value of the setting.
 * Callers append `block` after their own body and pass `source` to
 * `composedFrom`. */
export async function buildBrowserToolsBlock(inlineActionSnapshots: boolean): Promise<BrowserToolsBlock> {
  const active = await getActive(BROWSER_TOOLS_PROMPT)
  return {
    block: '\n\n' + interpolate(active.body, { ...toolReplyTokens(inlineActionSnapshots), ...FIXED_TOKENS }),
    source: { name: active.name, version: active.version, versionId: active.versionId },
  }
}

/**
 * What a generator text edited before this block existed gets for the
 * three tokens it may still hold. Each points here instead, so the copy
 * still builds (an unknown token stops a build) and says nothing that
 * could disagree with this block. Here, beside the headings they name,
 * so renaming a heading is one edit.
 */
export const OLD_GENERATOR_TOKEN_POINTERS = {
  snapshotRule: '- **Snapshots:** see "When to take a snapshot" in "Using the browser tools" below.',
  assertAfterActionRule: `must perform that action and see the resulting page, as "What each tool's reply shows" in
  "Using the browser tools" below says, before writing the assertion.`,
  toolReplyRule: `See "What each tool's reply shows" and "Refs and selectors" in "Using the browser tools" below.`,
}
