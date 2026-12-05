/**
 * What the agents' browser tools actually do, as facts each checked on the
 * real tool.
 *
 * The planner and the generator drive the browser through
 * `playwright run-test-mcp-server`, and their prompts tell them how its
 * tools behave. A prompt line once said a click's reply already shows the
 * page; it doesn't, and for months nothing could notice. So each thing we
 * say about a browser tool is written here once as a fact, with the value
 * a test on the real tool must find, and the phrases that would contradict
 * it. The agent instructions checker fails when a prompt, a tool
 * description or a hint holds one of those phrases, and the fact's own
 * test fails when a Playwright upgrade makes the fact untrue.
 *
 * One module, in `prompts/`, because a later slice writes these facts
 * into a shared block the planner and generator both read, and the prompt
 * and the tests must read them from the same place. Nothing else in
 * `prompts/` or `infrastructure/playwright/` holds facts about how the
 * tools behave.
 */

export interface BrowserToolFact<T> {
  /** What is true, in a sentence a prompt could say. */
  statement: string
  /** What the test on the real tool must find. */
  value: T
  /** Phrases that, found in a prompt, tool description or hint, say the
   * opposite. Matched case-blind. */
  contradictedBy: readonly string[]
  /** Which replies it is about: the browser tool's own (`raw`), the reply
   * our client gives the agent with `INLINE_ACTION_SNAPSHOTS_ENABLED` on
   * (`inlined`), or either (`both`). The checker holds the prompt built
   * with the setting off to the `raw` and `both` facts, and the prompt
   * built with it on to the `inlined` and `both` facts. */
  replies: 'raw' | 'inlined' | 'both'
}

/** Every browser tool the planner or the generator is given, each called on
 * a small page to check the reply facts below. A test fails when either
 * agent's allowlist gains a browser tool missing here, so the facts always
 * speak for every tool an agent can call. */
export const CHECKED_REPLY_TOOLS = [
  'browser_snapshot',
  'browser_navigate',
  'browser_navigate_back',
  'browser_click',
  'browser_drag',
  'browser_hover',
  'browser_select_option',
  'browser_wait_for',
  'browser_file_upload',
  'browser_handle_dialog',
  'browser_type',
  'browser_press_key',
  'browser_fill_form',
  'browser_evaluate',
  'browser_run_code_unsafe',
  'browser_generate_locator',
  'browser_verify_element_visible',
  'browser_verify_value',
  'browser_console_messages',
  'browser_network_requests',
  'browser_close',
] as const

export type CheckedReplyTool = typeof CHECKED_REPLY_TOOLS[number]

/** Calls whose reply differs from the same tool's plain call: pressing
 * Enter, and typing that submits or types one key at a time, also link a
 * snapshot file. Checked as cases of their own. */
export const REPLY_VARIANTS = [
  'browser_press_key with Enter',
  'browser_type with submit',
  'browser_type with slowly',
] as const

export type CheckedReplyCase = CheckedReplyTool | typeof REPLY_VARIANTS[number]

/** Every case the reply facts are checked on, `browser_close` last. */
export const CHECKED_REPLY_CASES: readonly CheckedReplyCase[] = [
  ...CHECKED_REPLY_TOOLS.filter(t => t !== 'browser_close'),
  ...REPLY_VARIANTS,
  'browser_close',
]

export const BROWSER_TOOL_FACTS = {
  refsInReply: {
    statement: 'Only `browser_snapshot` returns the page\'s elements and their refs in its reply.',
    value: ['browser_snapshot'] as readonly CheckedReplyCase[],
    contradictedBy: ['use the refs from its response', 'the response includes the new refs'],
    replies: 'raw',
  } satisfies BrowserToolFact<readonly CheckedReplyCase[]>,

  actionLinksSnapshotFile: {
    statement: 'Navigating, going back, clicking, dragging, hovering, picking an option, waiting, uploading a file, pressing Enter, and typing with `submit` or `slowly` reply with a link to a snapshot file instead of the page, and the agent cannot open that file. The other browser calls, plain typing, other keys and filling a form among them, link none.',
    value: [
      'browser_navigate', 'browser_navigate_back', 'browser_click', 'browser_drag', 'browser_hover', 'browser_select_option',
      'browser_wait_for', 'browser_file_upload', 'browser_press_key with Enter', 'browser_type with submit', 'browser_type with slowly',
    ] as readonly CheckedReplyCase[],
    contradictedBy: ['already shows the resulting page state', 'shows you the page in its reply'],
    replies: 'raw',
  } satisfies BrowserToolFact<readonly CheckedReplyCase[]>,

  inlinedActionShowsPage: {
    statement: 'With action snapshots put inline, every call that would link a snapshot file instead carries the page\'s snapshot, elements and refs, under `### Snapshot`, and links no file.',
    value: [
      'browser_navigate', 'browser_navigate_back', 'browser_click', 'browser_drag', 'browser_hover', 'browser_select_option',
      'browser_wait_for', 'browser_file_upload', 'browser_press_key with Enter', 'browser_type with submit', 'browser_type with slowly',
      'browser_snapshot',
    ] as readonly CheckedReplyCase[],
    contradictedBy: ["No action's reply carries the page's element tree"],
    replies: 'inlined',
  } satisfies BrowserToolFact<readonly CheckedReplyCase[]>,

  targetTakesSelector: {
    statement: 'A tool\'s `target` can be a selector, such as `#save`, as well as a ref from a snapshot.',
    value: true,
    contradictedBy: ['tools only accept refs'],
    replies: 'both',
  } satisfies BrowserToolFact<boolean>,

  snapshotTakesRegion: {
    statement: '`browser_snapshot` takes a `target`, and then shows only that part of the page.',
    value: true,
    contradictedBy: ['always captures the whole page', 'cannot snapshot part of the page'],
    replies: 'both',
  } satisfies BrowserToolFact<boolean>,

  snapshotShowsNoIds: {
    statement: 'A page snapshot shows no `id` attributes: it lists each element\'s role, name and ref.',
    value: true,
    contradictedBy: ['the page snapshot shows an element with an `id`', 'the snapshot shows its id'],
    replies: 'both',
  } satisfies BrowserToolFact<boolean>,

  runCodeTakesPageFunction: {
    statement: '`browser_run_code_unsafe` takes `code` as a function of the page, `async (page) => { ... }`, and returns what it returns.',
    value: 'async (page) => { return await page.title() }',
    contradictedBy: ['executes expressions only', 'wrap in IIFE', 'top-level await not supported'],
    replies: 'both',
  } satisfies BrowserToolFact<string>,
} as const

export type BrowserToolFactId = keyof typeof BROWSER_TOOL_FACTS

/** The facts a text is held to, for the setting it was built with:
 * `inlined` for the generator prompt built with action snapshots inline,
 * `raw` for everything else. */
export function factsFor(replies: 'raw' | 'inlined'): Record<string, { contradictedBy: readonly string[] }> {
  return Object.fromEntries(Object.entries(BROWSER_TOOL_FACTS).filter(([, f]) => f.replies === replies || f.replies === 'both'))
}
