/**
 * Prompt-parity guard for the shared Playwright code rules.
 *
 * **This test is the point of the slice.** The defect it exists to
 * prevent is not a bug in one prompt — it is the two prompts drifting.
 * The generator and the healer both write Playwright code into the same
 * spec files, and for a long time each carried its own hand-copied
 * subset of the rules: the invalid-matcher list had 5 entries in one and
 * 3 in the other, and the "never freeze an observed option label" rule
 * existed only in the generator. A heal then froze
 * `'Automatic staging Organization for UEI AUTOHQDCCHBY'` into a test.
 *
 * So these assertions are deliberately structural rather than textual.
 * They do NOT restate the rules — a test that repeated the rule text
 * would pass just as happily against two hand-copied bodies, which is
 * exactly the failure mode. Instead they resolve the expected text
 * THROUGH the shared module, so the only way to satisfy them is to
 * actually compose the one chunk:
 *
 *  1. Both composed system prompts contain the shared chunk's body.
 *  2. Each contains it EXACTLY ONCE — a "does it appear?" check would
 *     pass while double composition silently doubled the token bill and
 *     the model's exposure to the same text.
 *  3. Both draw it from the same registered prompt name, so an operator
 *     editing that one row changes both agents.
 *  4. The composition order is contractual: runtime-managed body first,
 *     then the shared rules, then any agent-specific addendum — so a
 *     later edit cannot interleave them and leave "which instruction
 *     wins" to reading order.
 *  5. The healer's heal-specific addendum follows the shared block (it
 *     qualifies the rule, so it must be read after it).
 *
 * Mongo is mocked at the module boundary exactly as the sibling
 * `*SystemPromptRuntime` tests do, so nothing published exists and both
 * builders serve their registered code defaults — which is also the
 * cold-start path a real deployment hits before `seedDefaults` runs.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const state = vi.hoisted(() => ({
  prompts: new Map<string, Record<string, unknown>>(),
  versions: new Map<string, Record<string, unknown>>(),
  promptByName: new Map<string, string>(),
}))

vi.mock('mongoose', async () => {
  const actual = await vi.importActual<typeof import('mongoose')>('mongoose')
  return {
    ...actual,
    default: { ...actual.default, connection: { readyState: 1 } },
    connection: { readyState: 1 },
  }
})

vi.mock('@server/db/models/Prompt.js', () => ({
  Prompt: {
    findOne: (q: Record<string, unknown>) => ({
      lean: async () => {
        if (typeof q.name === 'string') {
          const id = state.promptByName.get(q.name)
          return id ? state.prompts.get(id) ?? null : null
        }
        return null
      },
    }),
  },
  PROMPT_TYPES: [
    'planner', 'generator', 'healer', 'analyzer', 'auditor', 'scanner', 'proposer', 'shared',
  ] as const,
}))

vi.mock('@server/db/models/PromptVersion.js', () => ({
  PromptVersion: {
    findById: (id: string) => ({ lean: async () => state.versions.get(id) ?? null }),
  },
}))

const { buildGeneratorSystemPrompt } = await import('@server/application/agents/prompts/generator.js')
const { buildHealerSystemPrompt } = await import('@server/application/agents/prompts/healer.js')
const { buildPlaywrightCodeRulesBlock, PLAYWRIGHT_CODE_RULES_PROMPT, RESULT_ROW_CHECK } =
  await import('@server/application/agents/prompts/playwrightCodeRules.js')
const { bustAllCache } = await import('@server/domain/prompts/promptRepository.js')
const { PLAYWRIGHT_CODE_RULES_KEYS: KEYS, sharedRule } = await import('@server/application/agents/prompts/sharedRuleKeys.js')

/** Assert a text holds a shared rule, by its key phrases from
 * `sharedRuleKeys.ts`, where the agent instructions checker reads them. */
function expectRule(text: string, name: string): void {
  for (const phrase of sharedRule(KEYS, name).keyPhrases) expect(text, `${name}: ${phrase}`).toContain(phrase)
}

/** Count non-overlapping occurrences of `needle` in `haystack`. */
function occurrences(haystack: string, needle: string): number {
  if (!needle) throw new Error('empty needle')
  let count = 0
  let from = 0
  for (;;) {
    const at = haystack.indexOf(needle, from)
    if (at === -1) return count
    count++
    from = at + needle.length
  }
}

function seed(name: string, body: string): void {
  const versionId = `${name}-v1`
  const promptId = `${name}-prompt`
  state.versions.set(versionId, { _id: versionId, body, version: 1, promptId })
  state.prompts.set(promptId, { _id: promptId, name, activeVersionId: versionId, nextVersion: 2 })
  state.promptByName.set(name, promptId)
}

beforeEach(() => {
  state.prompts.clear()
  state.versions.clear()
  state.promptByName.clear()
  bustAllCache()
})

describe('shared Playwright code rules — prompt parity', () => {
  it('composes the shared chunk into BOTH the generator and the healer, exactly once each', async () => {
    const { block } = await buildPlaywrightCodeRulesBlock()
    const rules = block.trim()
    expect(rules.length).toBeGreaterThan(0)

    const generator = await buildGeneratorSystemPrompt(undefined, 'Chromium')
    const healer = await buildHealerSystemPrompt()

    // Present in both — the parity contract. A rule added to one prompt
    // by hand rather than to the shared chunk fails here.
    expect(occurrences(generator.body, rules)).toBe(1)
    expect(occurrences(healer.body, rules)).toBe(1)
  })

  it('teaches one check for a result row, in both places it shows one, and never a row of the table', async () => {
    const { block } = await buildPlaywrightCodeRulesBlock()
    expect(occurrences(block, RESULT_ROW_CHECK)).toBe(2)
    expect(block).not.toMatch(/(?:'row'\)|\btr'\))\.first\(\)\)\.toBeVisible/)
  })

  it('reports the shared chunk as an additional source on both, so a trace records which rules ran', async () => {
    const generator = await buildGeneratorSystemPrompt(undefined, 'Chromium')
    const healer = await buildHealerSystemPrompt()

    for (const composed of [generator, healer]) {
      const names = (composed.additionalSources ?? []).map(s => s.name)
      expect(names).toContain(PLAYWRIGHT_CODE_RULES_PROMPT)
    }
  })

  it('serves BOTH agents the operator-edited chunk — one edit changes two agents', async () => {
    // The operator story that justified making this a managed prompt
    // rather than a code constant: editing the one row in the admin UI
    // must reach both agents with no code change.
    seed(PLAYWRIGHT_CODE_RULES_PROMPT, 'OPERATOR-EDITED CODE RULES')

    const generator = await buildGeneratorSystemPrompt(undefined, 'Chromium')
    const healer = await buildHealerSystemPrompt()

    expect(occurrences(generator.body, 'OPERATOR-EDITED CODE RULES')).toBe(1)
    expect(occurrences(healer.body, 'OPERATOR-EDITED CODE RULES')).toBe(1)
  })

  it('places the shared rules AFTER the runtime-managed body in both (contractual order)', async () => {
    seed('generator.system', 'GENERATOR BODY SENTINEL')
    seed('healer.system', 'HEALER BODY SENTINEL')
    seed(PLAYWRIGHT_CODE_RULES_PROMPT, 'SHARED RULES SENTINEL')

    const generator = await buildGeneratorSystemPrompt(undefined, 'Chromium')
    const healer = await buildHealerSystemPrompt()

    expect(generator.body.indexOf('SHARED RULES SENTINEL'))
      .toBeGreaterThan(generator.body.indexOf('GENERATOR BODY SENTINEL'))
    expect(healer.body.indexOf('SHARED RULES SENTINEL'))
      .toBeGreaterThan(healer.body.indexOf('HEALER BODY SENTINEL'))
  })

  it("places the healer's heal-specific addendum AFTER the shared block it qualifies", async () => {
    seed(PLAYWRIGHT_CODE_RULES_PROMPT, 'SHARED RULES SENTINEL')
    const healer = await buildHealerSystemPrompt()

    // The addendum's own heading — it extends the shared rule, so it has
    // to be read after it, not before.
    const addendumAt = healer.body.indexOf('## Applying these rules when you are FIXING a test')
    expect(addendumAt).toBeGreaterThan(-1)
    expect(addendumAt).toBeGreaterThan(healer.body.indexOf('SHARED RULES SENTINEL'))
  })

  it('states both heal-specific obligations — the two ways a heal can break the rule', async () => {
    const healer = await buildHealerSystemPrompt()
    // Obligation 1: don't regress an existing data read into a literal.
    expect(healer.body).toMatch(/Never rewrite an existing .*data\.<key>.* into a literal/)
    // Obligation 2: don't introduce a new environment-specific literal.
    // This is the one the observed defect actually violated.
    expect(healer.body).toMatch(/Never introduce a NEW environment-specific literal/)
  })

  // ── the migrated rules, and the boundary they must respect ──

  it('carries every rule migrated in slice 2, so neither agent keeps a private copy', async () => {
    const { block } = await buildPlaywrightCodeRulesBlock()
    // Each migrated section, by its key phrases. Not a restatement of the
    // rules — just proof the section made the move.
    for (const name of [
      'Matchers that are not real',                               // incl. the entry the healer LACKED
      'No accessibility snapshot assertions',                     // brittle-snapshot rule
      'Options in a closed dropdown',                             // <option> in a collapsed <select>
      'Test Fixtures',
      'Only use selectors you can derive from the page snapshot', // Selectors
      'Stateful comparisons and locator discipline',
      'Zero-size dialog wrapper',                                 // promoted FROM the healer
    ]) expectRule(block, name)
  })

  it('tells both agents to check a sort with expectSorted, and every check to say what it saw', async () => {
    const generator = await buildGeneratorSystemPrompt(undefined, 'Chromium')
    const healer = await buildHealerSystemPrompt()
    for (const body of [generator.body, healer.body]) {
      // The old example sorted the cells as text, wrong for dates and amounts.
      expect(body).not.toContain('[...rows].sort()')
      expect(body.match(/\*\*Check a sort with `expectSorted`/g)).toHaveLength(1)
      expect(body).toMatch(/await expectSorted\(page\.getByRole\('row'\)\.locator\('td:nth-child\(3\)'\), \{ by: 'date', direction: 'descending' \}\)/)
      expectRule(body, 'Check a sort with expectSorted')
      expectRule(body, 'Every check you build yourself says what it saw')
    }
  })

  it('tells both agents to check a downloaded zip or PDF with the helpers, never a library of their own', async () => {
    const generator = await buildGeneratorSystemPrompt(undefined, 'Chromium')
    const healer = await buildHealerSystemPrompt()
    for (const body of [generator.body, healer.body]) {
      expect(body.match(/To check what a downloaded zip or PDF holds/g)).toHaveLength(1)
      expect(body).toMatch(/await readZip\(download\)/)
      expect(body).toMatch(/readPdfText\(files\['application\.pdf'\], 'application\.pdf'\)/)
      expectRule(body, 'Checking a downloaded zip or PDF')
      expect(body).not.toMatch(/jszip|pdf-lib|adm-zip|pdf-parse/i)
    }
  })

  it('tells both agents to read an email with waitForEmail, at an address from Test Data', async () => {
    const generator = await buildGeneratorSystemPrompt(undefined, 'Chromium')
    const healer = await buildHealerSystemPrompt()
    for (const body of [generator.body, healer.body]) {
      expect(body.match(/To read an email the app sends, use `waitForEmail`/g)).toHaveLength(1)
      expect(body).toMatch(/await waitForEmail\(\{ to: data\.email, subject: 'Reset your password' \}\)/)
      expectRule(body, 'Reading an email the app sends')
      expect(body).toMatch(/at most 300000/)
    }
  })

  it("tells both agents a saved test opens the app's pages with appUrl, never a bare path", async () => {
    const generator = await buildGeneratorSystemPrompt(undefined, 'Chromium')
    const healer = await buildHealerSystemPrompt()
    for (const body of [generator.body, healer.body]) {
      expect(body.match(/A saved test opens pages of the app with `appUrl`/g)).toHaveLength(1)
      expectRule(body, 'Opening pages of the app')
      expect(body).toMatch(/await page\.goto\(appUrl\('\/employees\/new'\)\)/)
      // On an address that is one page, `/` is that page and a page beside
      // it is not under it, so it keeps its full address.
      expect(body).toMatch(/When the address is a single page, .*`appUrl\('\/'\)` opens that page, and a page beside it, .* keeps its full address\./)
      // Page-run code can't reach the import, so the address is passed in.
      expect(body).toMatch(/page\.evaluate\(\(url\) => fetch\(url\)\.then\(r => r\.status\), appUrl\('\/api\/status'\)\)/)
    }
  })

  it('gives both agents the rules the other used to be missing', async () => {
    const generator = await buildGeneratorSystemPrompt(undefined, 'Chromium')
    const healer = await buildHealerSystemPrompt()
    // The healer had no entry for this matcher before these rules moved
    // into the shared block.
    expectRule(healer.body, 'Matchers that are not real')
    // The generator had only a one-line version of the dialog rule; the
    // healer's richer one won and now reaches the generator too.
    expectRule(generator.body, 'Zero-size dialog wrapper')
  })

  // ── assert what the next step needs, not your own input ──

  it('carries the assert-the-next-precondition rule and drops the echo-back example', async () => {
    // The defect this replaces: asserting `toHaveValue` on the field the
    // step just filled restates the input, so it passes even when the app
    // never noticed the entry. The test then fails several steps later,
    // pointing at a line that is not the bug.
    const { block } = await buildPlaywrightCodeRulesBlock()
    expect(block).toContain(sharedRule(KEYS, 'Assert what the next step needs').name)
    expectRule(block, 'Assert what the next step needs')
    expect(block).not.toMatch(/toHaveValue\('Smith'\)/)
  })

  it('points the generator at the shared rule instead of carrying a second copy', async () => {
    const generator = await buildGeneratorSystemPrompt(undefined, 'Chromium')
    const healer = await buildHealerSystemPrompt()
    // Both agents write spec code, so both need the rule.
    expect(generator.body).toMatch(/Assert what the next step needs/)
    expect(healer.body).toMatch(/Assert what the next step needs/)
    // The generator's per-step section refers to it; the line it replaced
    // told the model to assert `toHaveValue('X')` straight after a fill.
    expect(generator.body).toMatch(/see "Assert what the next step needs" in the shared/)
    expect(generator.body).not.toMatch(/after filling a textbox, assert/)
  })

  it('keeps MCP-only concepts OUT of the shared chunk (ownership boundary)', async () => {
    // The healer has no browser and no MCP catalog. Anything keyed to those
    // tools is generator-only; putting it here would bill the healer on every
    // call for text it cannot act on. This guard encodes that boundary so a
    // later migration cannot quietly cross it.
    const { block } = await buildPlaywrightCodeRulesBlock()
    expect(block).not.toMatch(/browser_snapshot/)
    expect(block).not.toMatch(/browser_evaluate/)
    expect(block).not.toMatch(/browser_click/)
    // Added after this guard failed to catch a real crossing: a change
    // once put "call browser_generate_locator" into the shared block,
    // instructing the healer to use a tool it does not have. The list was
    // the defense and the tool simply was not on it.
    expect(block).not.toMatch(/browser_generate_locator/)
  })

  it("keeps the healer's classification vocabulary OUT of the shared chunk", async () => {
    // Categories (a)-(g) and `done(fixed: false)` are the healer's decision
    // procedure. The generator has no such categories, so this text would be
    // meaningless — and actively confusing — in a chunk it also reads.
    const { block } = await buildPlaywrightCodeRulesBlock()
    expect(block).not.toMatch(/category \([a-g]\)/)
    expect(block).not.toMatch(/fixed:\s*false/)
  })

  it('carries the locator-vocabulary rule, and covers all three tag-name syntaxes', async () => {
    // The rule existed only in the generator's prompt and covered only
    // bare-word CSS. The generator then erred in XPath — the syntax the
    // rule omitted — and the healer, which never had the rule, erred in
    // the bare-word form the rule did cover. One rule, one prompt, one
    // syntax; each agent failed in the gap beside it.
    const { block } = await buildPlaywrightCodeRulesBlock()
    expect(block).toMatch(/accessibility tree, not HTML/i)
    // All three shapes that take a TAG name must be named as wrong.
    expect(block).toContain("page.locator('definition')")
    expect(block).toContain("page.locator('dt + definition')")
    expect(block).toContain("xpath=following-sibling::definition[1]")
    // And the correct forms.
    expect(block).toContain("page.getByRole('definition')")
    expect(block).toContain("xpath=following-sibling::dd[1]")
  })

  it('teaches role-vs-tag by example without becoming a lookup table', async () => {
    // The deterministic transform owns the authoritative role/tag lists;
    // a prompt cannot be unit-tested against the ARIA spec, so it must
    // not pretend to be a second mapping table that can drift from the
    // first. Examples yes, enumeration no.
    const { block } = await buildPlaywrightCodeRulesBlock()
    expect(block).toMatch(/NOT a lookup table/i)
    // Names that are BOTH a role and a tag are called out, because that
    // is what makes the trap intermittent rather than obvious.
    expect(block).toMatch(/BOTH a role and a tag/i)
    // Examples run TAG -> ROLE, never the reverse. Role -> tag is not a
    // function: any element can carry an explicit role=, and several tags
    // produce the same role. Teaching it as a mapping would hand the agent
    // the lookup it is being told not to perform.
    expect(block).toMatch(/A role does not map back to one tag/i)
    expect(block).not.toMatch(/\`definition\` is/i)
  })

  it('points the GENERATOR at browser_generate_locator, and never the healer', async () => {
    // The generator reached for XPath because the role API has no sibling
    // step, and it had a tool that would have produced a correct locator
    // which no prompt mentioned. That guidance belongs to the agent that
    // holds the tool: the healer's only tools are edit_test_file,
    // update_plan and done, so the same sentence in the shared block would
    // tell it to call something it cannot call.
    const [gen, heal] = await Promise.all([
      buildGeneratorSystemPrompt(undefined, 'Chromium'),
      buildHealerSystemPrompt(),
    ])
    expect(gen.body).toContain('browser_generate_locator')
    expect(heal.body).not.toContain('browser_generate_locator')
  })

  it('never offers [role="X"] as a substitute for getByRole (implicit roles)', async () => {
    // The trap inside the fix: [role="definition"] is a CSS ATTRIBUTE
    // selector. A plain <dd> carries that role implicitly with no role
    // attribute in the markup, so the selector matches nothing — the same
    // zero-match failure this rule exists to prevent, by another route.
    const { block } = await buildPlaywrightCodeRulesBlock()
    expect(block).toMatch(/BAD\s+page\.locator\('\[role="definition"\]'\)/)
    expect(block).not.toMatch(/GOOD\s+page\.locator\('\[role=/)
    expect(block).toMatch(/resolves implicit and explicit roles/i)
  })

  it('holds exactly one copy of the locator-vocabulary rule across both agents', async () => {
    // The generator used to carry its own inline version. Two copies is
    // how the rule drifted in the first place: one got extended to cover
    // XPath and the other did not.
    const [gen, heal] = await Promise.all([
      buildGeneratorSystemPrompt(undefined, 'Chromium'),
      buildHealerSystemPrompt(),
    ])
    for (const [name, body] of [['generator', gen.body], ['healer', heal.body]] as const) {
      const copies = (body.match(/accessibility tree, not HTML/gi) ?? []).length
      expect(copies, `${name} must carry the rule exactly once`).toBe(1)
    }
    // And the generator's old private wording is gone entirely.
    expect(gen.body).not.toMatch(/is a CSS tag selector, not a role lookup/i)
  })

  it('never describes an accessibility tree as the DOM, in either agent', async () => {
    // The healer prompt called the error-context snapshot "your DOM
    // source". That is the instruction that invited a role name into a
    // DOM selector, so the phrasing is guarded, not just the rule.
    const [gen, heal] = await Promise.all([
      buildGeneratorSystemPrompt(undefined, 'Chromium'),
      buildHealerSystemPrompt(),
    ])
    for (const [name, body] of [['generator', gen.body], ['healer', heal.body]] as const) {
      expect(body, `${name} must not call the accessibility tree the DOM`).not.toMatch(/DOM source/i)
    }
  })

  it('leaves the generator-only guidance where it belongs', async () => {
    const generator = await buildGeneratorSystemPrompt(undefined, 'Chromium')
    // Still present for the generator, from the browser tools block...
    expect(generator.body).toMatch(/browser_evaluate/)                 // reading an id
    expect(generator.body).toMatch(/What each tool's reply shows/)      // MCP refs
    // ...and absent for the healer, which cannot act on either.
    const healer = await buildHealerSystemPrompt()
    expect(healer.body).not.toMatch(/What each tool's reply shows|browser_evaluate/)
  })

  it('keeps the invariant-literal escape hatch, with its justification comment required', async () => {
    const { block } = await buildPlaywrightCodeRulesBlock()
    // The rule stays honest — a literal IS sometimes right — but an
    // unexplained one is the defect, not an exercised exception.
    expect(block).toMatch(/ONLY time a hardcoded literal is correct/)
    expect(block).toMatch(/comment/)
  })
})

/**
 * Textual on purpose, against this file's own rule.
 *
 * The assertions above are structural because their job is PARITY, and
 * restating rule text would pass just as happily against two hand-copied
 * bodies. These have a different job: one specific sentence shipped a
 * defect, and the guard has to name it.
 *
 * What shipped: the selectors ladder said "when the snapshot shows
 * `textbox` … prefer `getByRole('textbox', { name: '...' })`". The
 * condition was real but sat in the preceding clause, and an agent
 * reading a preference ladder lifts the literal. It then wrote
 * `getByRole('textbox', …)` against a field the page exposes as
 * `searchbox`, matched zero elements, and waited out the timeout — while
 * `getByLabel` on the same element worked.
 */
describe('the selectors ladder derives the role rather than naming one', () => {
  it('no longer recommends a textbox literal', async () => {
    const { block } = await buildPlaywrightCodeRulesBlock()
    expect(block).not.toContain("getByRole('textbox', { name: '...' })")
    expect(block).not.toContain("page.getByRole('form').getByRole('textbox')")
  })

  it('names the roles a text field actually carries', async () => {
    const { block } = await buildPlaywrightCodeRulesBlock()
    expect(block).toContain('searchbox')
    expect(block).toContain('combobox')
    // And says what guessing costs, so the rule reads as a consequence
    // rather than a style preference.
    expect(block).toMatch(/matches ZERO elements/)
  })

  it('leaves the typeahead example alone, where the field really is a textbox', async () => {
    // The rejected alternative was a blanket replace of
    // `getByRole('textbox')`. It is correct whenever the element is one,
    // and this example is the proof — a sweep would have broken it.
    const { block } = await buildPlaywrightCodeRulesBlock()
    expect(block).toContain("getByRole('textbox', { name: 'Type for hints...' })")
  })
})
