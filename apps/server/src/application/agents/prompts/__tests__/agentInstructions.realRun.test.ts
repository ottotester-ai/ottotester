/**
 * The agent instructions checker, against the real browser server.
 *
 * What the planner, generator and healer are told about the browser tools
 * is checked against `playwright run-test-mcp-server` itself, started as
 * the planner starts it (`agentBrowserHarness.ts`):
 *
 *  - Every tool name in the built prompts, our tool descriptions and the
 *    hints is on the server's tool list.
 *  - Every example call written as `name({ ... })` matches the schema the
 *    agent is shown (`getSdkToolSchemas()`), required fields included.
 *  - Each browser fact (`browserToolFacts.ts`) holds on the real tool, on a
 *    small local page, and no text says the opposite of one.
 *
 * Today's known false lines are listed one per line in `KNOWN_EXCEPTIONS`.
 * Anything else fails, and so does a listed line that is gone, so fixing
 * the text means removing its exception. The facts and browser startup
 * have no exceptions.
 *
 * Listing the tools needs no browser, so those checks always run. The facts
 * open a page: CI installs Chromium, and locally they are skipped only
 * when it isn't installed.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { PlaywrightMcpClient } from '@server/infrastructure/playwright/mcpClient.js'
import { chromiumHere, openAgentBrowser, removeRunFolders, servePage } from '@server/infrastructure/playwright/__tests__/agentBrowserHarness.js'
import { BROWSER_TOOL_FACTS, CHECKED_REPLY_CASES, factsFor, type BrowserToolFactId, type CheckedReplyCase } from '../browserToolFacts.js'
import { PLAYWRIGHT_CODE_RULES_KEYS, SHARED_BLOCK_KEYS } from '../sharedRuleKeys.js'
import {
  builtPrompts, callsOffSchema, checkedTexts, contradictedFacts, copiedSharedRules, hintTexts, inlinedPromptTexts,
  schemasOf, toolDescriptions, unexplained, unknownToolNames, type CheckedText, type ToolSchema,
} from './_agentTexts.js'

afterAll(() => removeRunFolders())

const prompts = await builtPrompts()
const texts = checkedTexts(prompts, await toolDescriptions(), hintTexts())
// The planner's and the generator's prompts as they are with action
// snapshots inline. Held to the facts about our client's inlined replies;
// everything else to the raw tool's.
const inlinedTexts = await inlinedPromptTexts()
const inlined = inlinedTexts.find(t => t.source.startsWith('generator'))!

let serverTools: ReadonlySet<string> = new Set()
let schemas: ReadonlyMap<string, ToolSchema> = new Map()

describe('the agent instructions and the browser server\'s tools', () => {
  beforeAll(async () => {
    const { client } = await openAgentBrowser('agent-instructions-tools')
    try {
      const sdkTools = client.getSdkToolSchemas()
      serverTools = new Set(sdkTools.map(t => ('function' in t ? t.function.name : '')))
      schemas = schemasOf(sdkTools)
    } finally {
      await client.close()
    }
  }, 120_000)

  it('reads a real tool list', () => {
    expect(serverTools.has('browser_snapshot')).toBe(true)
    expect(serverTools.has('planner_setup_page')).toBe(true)
  })

  it('finds every tool name among the server\'s tools, with the setting off and on', () => {
    expect(unexplained('tool name', unknownToolNames([...texts, ...inlinedTexts], serverTools))).toEqual({ unexpected: [], gone: [] })
  })

  it('finds every example call matching the schema the agent is shown, with the setting off and on', () => {
    expect(unexplained('example call', callsOffSchema([...texts, ...inlinedTexts], schemas))).toEqual({ unexpected: [], gone: [] })
  })

  it('finds no text saying the opposite of a browser fact, each held to the facts for its setting', () => {
    const found = [...contradictedFacts(texts, factsFor('raw')), ...contradictedFacts(inlinedTexts, factsFor('inlined'))]
    expect(unexplained('contradicts a fact', found)).toEqual({ unexpected: [], gone: [] })
  })

  it("fails when either branch carries the other branch's reply rule", () => {
    const off = texts.find(t => t.source === 'generator prompt')!
    const onRule = BROWSER_TOOL_FACTS.actionLinksSnapshotFile.contradictedBy[1]
    const offRule = BROWSER_TOOL_FACTS.inlinedActionShowsPage.contradictedBy[0]
    // The real rules of each branch hold those phrases, so the checker is
    // reading the right text.
    expect(inlined.text.toLowerCase()).toContain(onRule.toLowerCase())
    expect(off.text.toLowerCase()).toContain(offRule.toLowerCase())
    expect(contradictedFacts([{ ...off, text: `${off.text}\n${onRule}` }], factsFor('raw')).map(f => f.phrase)).toContain(onRule)
    expect(contradictedFacts([{ ...inlined, text: `${inlined.text}\n${offRule}` }], factsFor('inlined')).map(f => f.phrase)).toContain(offRule)
  })

  // A new wrong line fails while the known exceptions are still there.
  it('fails on a new unknown tool, a new false claim and a new copied rule while the known exceptions remain', () => {
    const planner = prompts.find(p => p.agent === 'planner')!
    const generator = prompts.find(p => p.agent === 'generator')!
    const falseClaim = BROWSER_TOOL_FACTS.targetTakesSelector.contradictedBy[0]
    const copied = PLAYWRIGHT_CODE_RULES_KEYS.rules[1].keyPhrases[0]
    const added: CheckedText[] = [
      ...texts.filter(t => t.source !== 'planner prompt'),
      { source: 'planner prompt', text: `${planner.body}\nCall browser_teleport({ intent: 'x' }) first. Remember: ${falseClaim}.` },
    ]
    const withCopy = [{ ...generator, ownText: `${generator.ownText}\n${copied}` }]

    expect(unexplained('tool name', unknownToolNames(added, serverTools)).unexpected).toEqual([
      'tool name | planner prompt | browser_teleport (the browser server has no tool by this name)',
    ])
    expect(unexplained('contradicts a fact', contradictedFacts(added, factsFor('raw'))).unexpected).toEqual([
      `contradicts a fact | planner prompt | ${falseClaim} (says the opposite of the fact targetTakesSelector)`,
    ])
    expect(unexplained('copied shared rule', copiedSharedRules(withCopy, SHARED_BLOCK_KEYS)).unexpected).toHaveLength(1)
    // The known exceptions are all still found, so none reads as gone.
    expect(unexplained('tool name', unknownToolNames(added, serverTools)).gone).toEqual([])
  })
})

// ── The browser facts, on the real tool ───────────────────────────────

const PAGE = '<title>Probe page</title><main><h1>Hello</h1><div id="box"><button id="go">Go</button></div>' +
  '<label>Name <input id="name" value="Casey"></label><select id="pick"><option>a</option><option>b</option></select>' +
  '<div id="from" draggable="true">From</div><div id="to">To</div>' +
  '<button id="alert" onclick="alert(1)">Alert</button><input type="file" id="file"></main>'

/** How each checked tool is called on the page, and any step it needs
 * first: a dialog to answer, a file chooser to fill, a page to go back
 * from. Called in `CHECKED_REPLY_CASES` order, so `browser_close` is last. */
const REPLY_CALLS: Record<CheckedReplyCase, { before?: Array<[string, Record<string, unknown>]>; args: Record<string, unknown> }> = {
  browser_snapshot: { args: {} },
  browser_navigate: { args: { url: '<page>', intent: 'Open the page' } },
  browser_navigate_back: {
    before: [['browser_navigate', { url: '<page>two', intent: 'Open a second page' }]],
    args: { intent: 'Go back' },
  },
  browser_click: { args: { element: 'Go', target: '#go', intent: 'Press Go' } },
  browser_drag: { args: { startElement: 'From', startTarget: '#from', endElement: 'To', endTarget: '#to', intent: 'Drag From onto To' } },
  browser_hover: { args: { element: 'Go', target: '#go', intent: 'Point at Go' } },
  browser_select_option: { args: { element: 'Pick', target: '#pick', values: ['b'], intent: 'Pick b' } },
  browser_wait_for: { args: { text: 'Hello', intent: 'Wait for the heading' } },
  browser_file_upload: {
    before: [['browser_click', { element: 'File', target: '#file', intent: 'Open the file chooser' }]],
    args: { paths: ['<file>'], intent: 'Upload a file' },
  },
  browser_handle_dialog: {
    before: [['browser_click', { element: 'Alert', target: '#alert', intent: 'Open the alert' }]],
    args: { accept: true, intent: 'Close the alert' },
  },
  browser_type: { args: { element: 'Name', target: '#name', text: 'Casey', intent: 'Type a name' } },
  browser_press_key: { args: { key: 'Tab', intent: 'Move on' } },
  browser_fill_form: { args: { fields: [{ name: 'Name', type: 'textbox', target: '#name', value: 'Casey' }], intent: 'Fill the name' } },
  browser_evaluate: { args: { function: '() => document.title', intent: 'Read the title' } },
  browser_run_code_unsafe: { args: { code: 'async (page) => page.title()', intent: 'Read the title' } },
  browser_generate_locator: { args: { element: 'Go', target: '#go', intent: 'Name Go' } },
  browser_verify_element_visible: { args: { role: 'button', accessibleName: 'Go', intent: 'Check Go shows' } },
  browser_verify_value: { args: { type: 'textbox', element: 'Name', target: '#name', value: 'Casey', intent: 'Check the name' } },
  browser_console_messages: { args: { intent: 'Read the console' } },
  browser_network_requests: { args: { intent: 'Read the requests' } },
  'browser_press_key with Enter': { args: { key: 'Enter', intent: 'Submit with Enter' } },
  'browser_type with submit': { args: { element: 'Name', target: '#name', text: 'Casey', submit: true, intent: 'Type and submit' } },
  'browser_type with slowly': { args: { element: 'Name', target: '#name', text: 'Casey', slowly: true, intent: 'Type one key at a time' } },
  browser_close: { args: { intent: 'Close the page' } },
}

// Refs read `e12`, or `f3e12` on a later frame of the page.
const holdsRefs = (reply: string) => /\[ref=\w+\]/.test(reply)
const linksSnapshot = (reply: string) => /\]\([^)]*\.yml\)/.test(reply)
const failed = (reply: string) => reply.includes('### Error')

let browser: PlaywrightMcpClient | undefined
let page: Awaited<ReturnType<typeof servePage>> | undefined
const replies = new Map<CheckedReplyCase, string>()
/** The same calls' replies from a client that puts action snapshots inline. */
const inlinedReplies = new Map<CheckedReplyCase, string>()
/** A reply that shows the page itself: a `### Snapshot` section with refs. */
const showsPage = (reply: string) => /### Snapshot\n```yaml\n[\s\S]*\[ref=\w+\]/.test(reply)

/** Each fact's test: what the real tool shows against the fact's value,
 * as a mismatch to report, or null when they agree. Given the value, so
 * a flipped value can be shown to fail. */
const VERIFY: { [K in BrowserToolFactId]: (value: typeof BROWSER_TOOL_FACTS[K]['value']) => Promise<string | null> } = {
  refsInReply: async (value) => {
    const wrong = CHECKED_REPLY_CASES.filter(t => holdsRefs(replies.get(t)!) !== value.includes(t))
    return wrong.length ? `refs in the reply differ for ${wrong.join(', ')}` : null
  },
  actionLinksSnapshotFile: async (value) => {
    const wrong = CHECKED_REPLY_CASES.filter(t => linksSnapshot(replies.get(t)!) !== value.includes(t))
    return wrong.length ? `a linked snapshot file differs for ${wrong.join(', ')}` : null
  },
  targetTakesSelector: async (value) => {
    const reply = (await browser!.callTool('browser_click', { element: 'Go', target: '#go', intent: 'Press Go by its selector' })).content
    return !failed(reply) === value ? null : `clicking by selector ${failed(reply) ? 'failed' : 'worked'}: ${reply.slice(0, 200)}`
  },
  snapshotTakesRegion: async (value) => {
    const reply = (await browser!.callTool('browser_snapshot', { target: '#box' })).content
    const region = reply.includes('button "Go"') && !reply.includes('heading "Hello"')
    return region === value ? null : `a snapshot of #box ${region ? 'showed' : 'did not show'} only that part: ${reply.slice(0, 200)}`
  },
  snapshotShowsNoIds: async (value) => {
    // `box` and `pick` are ids on the probe page and nowhere in its text.
    const reply = (await browser!.callTool('browser_snapshot', {})).content
    const showsIds = /\b(?:box|pick)\b/.test(reply)
    return !showsIds === value ? null : `the snapshot ${showsIds ? 'showed' : 'did not show'} the page's ids: ${reply.slice(0, 200)}`
  },
  inlinedActionShowsPage: async (value) => {
    const wrong = CHECKED_REPLY_CASES.filter(t => (showsPage(inlinedReplies.get(t)!) && !linksSnapshot(inlinedReplies.get(t)!)) !== value.includes(t))
    return wrong.length ? `an inlined page differs for ${wrong.join(', ')}` : null
  },
  runCodeTakesPageFunction: async (value) => {
    const reply = (await browser!.callTool('browser_run_code_unsafe', { code: value, intent: 'Read the title' })).content
    return !failed(reply) && reply.includes('"Probe page"') ? null : `the code did not run as a page function: ${reply.slice(0, 200)}`
  },
}

/** A fact's value made false, for showing its test fails. */
function flipped<K extends BrowserToolFactId>(id: K): typeof BROWSER_TOOL_FACTS[K]['value'] {
  const value = BROWSER_TOOL_FACTS[id].value as unknown
  if (Array.isArray(value)) return CHECKED_REPLY_CASES.filter(t => !value.includes(t)) as never
  if (typeof value === 'boolean') return !value as never
  return '(async () => document.title)()' as never
}

const FACT_IDS = Object.keys(BROWSER_TOOL_FACTS) as BrowserToolFactId[]

describe.skipIf(!chromiumHere)('the browser facts, on the real tool', () => {
  beforeAll(async () => {
    page = await servePage((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' })
      res.end(req.url === '/two' ? '<title>Second page</title><p>Second</p>' : PAGE)
    })
    // Every checked call, once on the raw tool's replies and once with our
    // client putting action snapshots inline.
    for (const [into, inline] of [[replies, false], [inlinedReplies, true]] as const) {
      const opened = await openAgentBrowser('agent-instructions-facts', { page: true, client: { inlineActionSnapshots: inline } })
      const upload = path.join(opened.dir, 'upload.txt')
      fs.writeFileSync(upload, 'a file to upload')
      const filled = (args: Record<string, unknown>) =>
        JSON.parse(JSON.stringify(args).replaceAll('<page>', page!.url).replaceAll('<file>', upload)) as Record<string, unknown>
      await opened.client.callTool('browser_navigate', filled(REPLY_CALLS.browser_navigate.args))
      for (const tool of CHECKED_REPLY_CASES) {
        const { before = [], args } = REPLY_CALLS[tool]
        for (const [name, prep] of before) await opened.client.callTool(name, filled(prep))
        // A variant is its tool, called with the args that make it differ.
        const reply = (await opened.client.callTool(tool.split(' ')[0], filled(args))).content
        expect(failed(reply), `${tool}: ${reply.slice(0, 200)}`).toBe(false)
        into.set(tool, reply)
      }
      if (inline) {
        await opened.client.close()
      } else {
        // `browser_close` was last; open the page again for the facts below.
        browser = opened.client
        await browser.callTool('browser_navigate', filled(REPLY_CALLS.browser_navigate.args))
      }
    }
  }, 240_000)

  afterAll(async () => {
    await browser?.close()
    await page?.close()
  })

  it.each(FACT_IDS)('%s holds on the real tool', async (id) => {
    expect(await VERIFY[id](BROWSER_TOOL_FACTS[id].value as never)).toBeNull()
  }, 60_000)

  it.each(FACT_IDS)('%s fails its test when its value is made false', async (id) => {
    expect(await VERIFY[id](flipped(id) as never)).not.toBeNull()
  }, 60_000)
})
