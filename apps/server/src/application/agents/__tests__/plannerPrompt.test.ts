/**
 * Guards the planner prompt's load-bearing content.
 *
 * Previous version asserted on named rubric dimensions (Reachability,
 * Materiality, Cost-aware, etc.) and section headers (Per-test
 * dimensions, Suite-level dimensions, Hard rules). Those structural
 * names disappeared in a wholesale simplification — the
 * 250-line rubric was producing the resilience-bias / paraphrased-
 * duplicate behavior. New guards lock down the *content* that survived
 * the trim, not the structure.
 */
import { describe, it, expect, beforeAll } from 'vitest'
import { KEPT_CHECKS_RULE } from '@server/application/scriptProcessing/index.js'
import { buildPlannerSystemPrompt, buildPlannerUserPrompt, renderInputVariations } from '@server/application/agents/prompts/planner.js'

describe('planner system prompt — load-bearing content', () => {
  // `buildPlannerSystemPrompt` is async (body fetched
  // from promptRepo). The registered code-bundled fallback is used
  // here because no Mongo is in scope for the test — the fallback
  // body equals the old inline literal, so every assertion
  // below keeps verifying the same content.
  let prompt = ''
  beforeAll(async () => {
    prompt = (await buildPlannerSystemPrompt(undefined, 'Chromium')).body
  })

  it('warns about hallucinated UI as the #1 failure cause', () => {
    expect(prompt).toMatch(/Every UI element you reference[\s\S]{0,80}seen in a snapshot/i)
    expect(prompt).toMatch(/hallucinated UI is the #1 cause of test failures/i)
  })

  it('declares the in-shape rule: plan what the user asked for, no reshaping', () => {
    // The category-based filter was retired. The in-shape
    // rule now anchors on the user's Agent Prompt — plan what was
    // asked for, don't reach for risk axes outside that scope.
    expect(prompt).toMatch(/Plan the tests the user actually asked for/i)
    expect(prompt).toMatch(/Agent Prompt/)
    expect(prompt).toMatch(/don't reach for risk axes outside that scope/i)
    // The retired category language must NOT appear — guards against a
    // future revert that brings back the boolean-filter coupling.
    expect(prompt).not.toMatch(/requested category/i)
    expect(prompt).not.toMatch(/performance.*shaped/)
  })

  it('reframes the materiality bar as user-noticeable regression', () => {
    // The old "what defect would it catch" forcing function (and the
    // (Catches: ...) example pattern that taught laundry-list outputs)
    // are replaced with a single user-anchored question.
    expect(prompt).toMatch(/would a real user notice if this regressed/i)
    // The "(Catches: ...)" example shape that compounded the bias is gone.
    expect(prompt).not.toMatch(/\(Catches: regression where/)
  })

  it('declares maxTestCases as a ceiling, not a target', () => {
    expect(prompt).toMatch(/maxTestCases.* is a ceiling, not a target/i)
    expect(prompt).toMatch(/Returning .*2 strong tests when 5 were requested.*right/i)
    expect(prompt).toMatch(/paraphrased duplicates of the same flow/i)
    expect(prompt).toMatch(/Padded plans cost more downstream/i)
  })

  it('keeps the strong-expect shapes for sort, search, filter, pagination', () => {
    // These four ✓ examples are concrete, load-bearing patterns the
    // generator needs the planner to emit. Cutting them would silently
    // weaken plan quality.
    expect(prompt).toMatch(/Sort: ✓/)
    expect(prompt).toMatch(/Search: ✓/)
    expect(prompt).toMatch(/Filter: ✓/)
    expect(prompt).toMatch(/Pagination: ✓/)
    // The underlying principle survives the trim too.
    expect(prompt).toMatch(/the expect must fail if the feature is broken/i)
  })

  it('prefers post-state observables for state-changing actions, with conditional baselines', () => {
    expect(prompt).toMatch(/state-changing actions/i)
    expect(prompt).toMatch(/post-state observable that's only true if the action worked/i)
    expect(prompt).toMatch(/baseline only when the post-state alone can't disambiguate/i)
    expect(prompt).toMatch(/Submit \/ create \/ delete: ✓/)
  })

  it('says a check counts when it tells success from failure, without banning headings or lists', () => {
    expect(prompt).toContain('A check counts when it tells success from failure.')
    expect(prompt).toMatch(/"The page is visible" passes on any page that loads/)
    expect(prompt).toContain('a results list that was already showing before the search proves nothing')
    expect(prompt).toContain('A heading, a row or a message that appears only after the action can be a good check.')
  })

  it('declares the tag-only-what-is-exercised rule', () => {
    expect(prompt).toMatch(/A read-only flow is NOT `crud`/)
    expect(prompt).toMatch(/Tag spam is grounds for rejection/i)
  })

  it('declares the auth-via-fixtures contract', () => {
    // Login is a fixture test; regular authenticated tests set `role` and
    // start from the authenticated state, never walk through login UI.
    expect(prompt).toMatch(/Login is a fixture test \(`type: "fixture"`\)/)
    expect(prompt).toMatch(/Regular tests set `role` and start from the authenticated state/)
    // Role matching folds case + surrounding whitespace, so the
    // prompt no longer relies on the model reproducing the EXACT spelling.
    expect(prompt).toMatch(/use the label from the .*Credentials.* manifest/i)
    expect(prompt).toMatch(/Matching ignores capitalization and surrounding spaces/i)
  })

  it('keeps the runtime constraints (no networkidle, no browser-restricted APIs)', () => {
    expect(prompt).toMatch(/networkidle/)
    expect(prompt).toMatch(/clipboard/)
    expect(prompt).toMatch(/native dialogs/)
  })

  it('grants user-supplied aiInstructions override authority', () => {
    expect(prompt).toMatch(/aiInstructions[\s\S]{0,80}override anything else/i)
  })

  it('keeps the output JSON shape with the suite/test/role/type fields', () => {
    expect(prompt).toMatch(/"overview":/)
    expect(prompt).toMatch(/"suites":/)
    expect(prompt).toMatch(/"type": "fixture"/)
    expect(prompt).toMatch(/"role": "admin"/)
    expect(prompt).toMatch(/"steps":/)
  })

  it('teaches the intent classification and shows it in the example', () => {
    // Rule block listing the three intent values + their meanings.
    // Tightness on the value list matters because the `done` tool's schema
    // only accepts these exact strings; any deviation in the prompt could
    // lead to the LLM emitting a synonym ('positive', 'invalid',
    // 'validation', 'error-handling') the schema now rejects.
    expect(prompt).toMatch(/`happy-path`/)
    expect(prompt).toMatch(/`negative`/)
    expect(prompt).toMatch(/`edge-case`/)
    expect(prompt).not.toMatch(/`validation`/)
    expect(prompt).not.toMatch(/`error-handling`/)
    // The JSON example surfaces intent on at least one regular test so
    // the model has a concrete template to copy. The negative example
    // is included specifically so the model sees the contrast pattern
    // (happy-path test vs negative test on the same feature).
    expect(prompt).toMatch(/"intent": "happy-path"/)
    expect(prompt).toMatch(/"intent": "negative"/)
  })

  it('removed the dead rubric ceremony', () => {
    // 250-line rubric that produced laundry-list defect descriptions
    // and paraphrased-duplicate plans is gone. Guard against re-
    // introduction.
    expect(prompt).not.toMatch(/Per-test dimensions/)
    expect(prompt).not.toMatch(/Suite-level dimensions/)
    expect(prompt).not.toMatch(/Hard rules/)
    expect(prompt).not.toMatch(/Anti-patterns to avoid \(compact reference\)/)
    expect(prompt).not.toMatch(/Quality Standards/)
    expect(prompt).not.toMatch(/Exit policy/)
    // The dimension-name forcing functions specifically.
    expect(prompt).not.toMatch(/\*\*Materiality\*\*/)
    expect(prompt).not.toMatch(/\*\*Cost-aware\*\*/)
    expect(prompt).not.toMatch(/\*\*Non-redundancy\*\*/)
    // The opening expert-tester prose ("expert with extensive experience...")
    expect(prompt).not.toMatch(/expert web test planner with extensive experience/)
  })

  it('declares the one-identity-one-field rule across search/create/verify', () => {
    expect(prompt).toContain('One identity')
    // reused across the whole chain, incl. the conditional create
    expect(prompt).toMatch(/reuse its .*key.* for every step/i)
    expect(prompt).toMatch(/create is conditional/i)
    // names the anti-pattern (a second entry for the same identity)
    expect(prompt).toMatch(/createdRecordTitle/)
  })

  it('forbids self-consuming preconditions and keeps the empty-state carve-out', () => {
    expect(prompt).toContain('self-consuming precondition')
    // names the classic shape and the fix (post-state observable)
    expect(prompt).toMatch(/No records found.*then create/i)
    expect(prompt).toMatch(/post-state observable/i)
    // carve-out: not a blanket ban on asserting absence
    expect(prompt).toMatch(/not .never assert absence/i)
  })

  it('requires a check that fails under the fault the description names', () => {
    expect(prompt).toContain('Every test catches the fault its description names')
    expect(prompt).toMatch(/At least one of the test's checks must fail if that fault happens/)
    // faults that leave a normal page need a baseline from the same test
    expect(prompt).toMatch(/has no effect/)
    expect(prompt).toMatch(/need a baseline from the same test/)
    // the weak checks are named as never catching those faults
    expect(prompt).toMatch(/"at least one result"/)
    expect(prompt).toMatch(/shows your choice even when the app ignores it/)
    // inputs must let the fault and the correct behavior differ
    expect(prompt).toMatch(/Pick inputs where the fault and the correct behavior differ/)
    // "record" is the word the generator's capture-and-compare rule keys on
    expect(prompt).toMatch(/record the total number of results shown/)
    // the rule was found on one app; its examples must stay general
    expect(prompt).not.toMatch(/patent|USPTO|Boolean operator/i)
  })
})

describe('planner user prompt — Target line + existing-cases', () => {
  const userPrompt = buildPlannerUserPrompt({
    appName: 'TestApp',
    planPrerequisiteTests: true,
    baseUrl: 'https://example.com',
    projectName: 'Chromium',
    maxTestCases: 5,
    existingTestCaseNames: ['Search returns matching results for a keyword'],
  })

  it('Target line is concise — no rubric-rationale jargon', () => {
    // The Target line no longer references "the categories
    // above" — the category-filter input was removed; the Agent Prompt
    // is the sole steering channel.
    expect(userPrompt).toMatch(/up to 5 tests/)
    expect(userPrompt).toMatch(/Returning fewer is better than padding/)
    // The 5-sentence rubric-rationale Target line is gone.
    expect(userPrompt).not.toMatch(/articulated defect-catching rationale/)
    expect(userPrompt).not.toMatch(/system prompt's depth rule/)
    expect(userPrompt).not.toMatch(/per-category symmetry/)
  })

  it('uses imperative dedup framing on the existing cases section', () => {
    // An earlier rewrite reframed the section as soft "context" language
    // ("Coverage already in place...") which the planner read as
    // advisory and emitted duplicates anyway. The shredder's
    // upsertByName then silently merged those duplicates into the
    // existing cases, leaving the user with zero new scripts after a
    // delete-and-replan. Restore the imperative directive so dedup
    // happens at the planner stage, where intent is known, instead of
    // at write time, where it's silently lost.
    expect(userPrompt).toMatch(/EXISTING TEST CASES \(do NOT duplicate\)/)
    expect(userPrompt).toMatch(/Read this list before planning anything/i)
    expect(userPrompt).toMatch(/out of bounds/i)
    // The dedup directive no longer mentions enabled
    // categories — the steering signal is the Agent Prompt.
    expect(userPrompt).toMatch(/Focus on finding NEW scenarios.*not covered above/i)
    // The soft "Coverage already in place... (or zero) is right" framing
    // is gone — that wording was the regression.
    expect(userPrompt).not.toMatch(/Coverage already in place/)
    expect(userPrompt).not.toMatch(/returning fewer \(or zero\) tests is the right outcome/i)
  })

  it('still embeds maxTestCases', () => {
    expect(userPrompt).toContain('5')
  })

  it('still embeds existing test case names', () => {
    expect(userPrompt).toMatch(/Search returns matching results for a keyword/)
  })
})

describe('planner user prompt — applicationSummary dedup', () => {
  // Pre-fix, `applicationSummary` was rendered twice for the planner:
  // once in the system prompt via `renderApplicationContextBlock`, and
  // again in the user prompt under `## Application Context (from
  // variant scan)`. Same source data, two headings, ~256 chars of
  // wasted prompt budget per plan + UI confusion. The fix deleted the
  // user-prompt occurrence. Two layered guards:
  //
  //   1. **Type-level**: `@ts-expect-error` on a cast that supplies
  //      the removed `applicationSummary` field. If a future change
  //      re-adds the field to `PlannerPromptContext`, the directive
  //      fires an "unused @ts-expect-error" diagnostic and this
  //      test fails to COMPILE — the load-bearing guard.
  //   2. **Runtime**: even with the field actively supplied (via
  //      the cast), the rendered output must NOT contain the
  //      deleted banner. Belt + suspenders against a hypothetical
  //      change that re-adds both the field AND the render block.
  //
  // Copilot review caught that the prior shape only asserted
  // the runtime absence WITHOUT supplying the field — the test would
  // have passed even if the deleted user-prompt block were restored.
  it('does NOT render the "Application Context (from variant scan)" section even when applicationSummary is supplied', () => {
    const userPrompt = buildPlannerUserPrompt({
      appName: 'TestApp',
      planPrerequisiteTests: true,
      baseUrl: 'https://example.com',
      projectName: 'Chromium',
      maxTestCases: 5,
      // @ts-expect-error — applicationSummary was removed from
      // PlannerPromptContext. If this field is re-added to the
      // interface, the directive fires an "unused @ts-expect-error"
      // diagnostic and this test stops compiling — the type system is
      // the load-bearing guard.
      applicationSummary: 'A grants portal for state agencies. Operators submit awards and reviewers approve.',
    })
    // Runtime belt: even with the field actively supplied via the
    // cast, the deleted banner heading must NOT appear in the output.
    expect(userPrompt).not.toMatch(/Application Context \(from variant scan\)/)
    // And the supplied string itself must NOT bleed into the user
    // prompt anywhere — pre-fix it appeared verbatim under that
    // banner. If a future change rendered the field again under any
    // other heading, this assertion catches it.
    expect(userPrompt).not.toMatch(/A grants portal for state agencies/)
  })
})

// Regression coverage. The planner prompts used to hardcode
// `{ project: "Chromium" }` even when the run targeted Firefox or
// WebKit — Playwright would then fail at MCP setup with "Project
// Chromium not found." Both prompts now thread the project name
// through; lock that in.
describe('planner prompts — project name threading', () => {
  it('system prompt renders the supplied project name into planner_setup_page', async () => {
    expect((await buildPlannerSystemPrompt(undefined, 'Firefox')).body).toContain(
      'planner_setup_page({ project: "Firefox" })',
    )
    expect((await buildPlannerSystemPrompt(undefined, 'WebKit')).body).toContain(
      'planner_setup_page({ project: "WebKit" })',
    )
  })

  it('system prompt for Firefox does not mention Chromium in the setup-page line', async () => {
    const fx = (await buildPlannerSystemPrompt(undefined, 'Firefox')).body
    expect(fx).not.toMatch(/planner_setup_page\(\{ project: "Chromium" \}\)/)
  })

  it('user prompt renders the supplied project name into the closing setup-page instruction', () => {
    const baseCtx = {
      appName: 'TestApp',
      planPrerequisiteTests: true,
      baseUrl: 'https://example.com',
      maxTestCases: 1,
    }
    expect(buildPlannerUserPrompt({ ...baseCtx, projectName: 'Firefox' })).toContain(
      'planner_setup_page({ project: "Firefox" })',
    )
    expect(buildPlannerUserPrompt({ ...baseCtx, projectName: 'WebKit' })).toContain(
      'planner_setup_page({ project: "WebKit" })',
    )
  })
})

describe('planner user prompt — legacy raw reference-docs section (emergency-rollback path)', () => {
  // The `kind: 'legacy-raw'` augmentation variant preserves the
  // exact earlier rendering behavior — kicked in when the kill
  // switch (`PLANNER_RAG_AUGMENTATION_ENABLED=false` / AppSettings
  // override) is off. Pinning the unchanged output shape here so a
  // future refactor of the prompt builder can't quietly drop the
  // rollback path.
  const baseCtx = {
    appName: 'TestApp',
    planPrerequisiteTests: true,
    baseUrl: 'https://example.com',
    projectName: 'Chromium',
    maxTestCases: 5,
  }

  it('omits the section entirely when augmentation is undefined', () => {
    const out = buildPlannerUserPrompt(baseCtx)
    expect(out).not.toMatch(/## REFERENCE DOCUMENTS/)
  })

  it('omits the section when augmentation kind is none', () => {
    const out = buildPlannerUserPrompt({
      ...baseCtx,
      augmentation: { kind: 'none' },
    })
    expect(out).not.toMatch(/## REFERENCE DOCUMENTS/)
  })

  it('omits the section when legacy-raw with empty refs', () => {
    const out = buildPlannerUserPrompt({
      ...baseCtx,
      augmentation: { kind: 'legacy-raw', referenceDocs: [] },
    })
    expect(out).not.toMatch(/## REFERENCE DOCUMENTS/)
  })

  it('renders a single doc as its own `### filename` subsection', () => {
    const out = buildPlannerUserPrompt({
      ...baseCtx,
      augmentation: {
        kind: 'legacy-raw',
        referenceDocs: [{ filename: 'checkout-spec.md', text: '# Cart\n\nCheck out should work.' }],
      },
    })
    expect(out).toMatch(/## REFERENCE DOCUMENTS/)
    expect(out).toMatch(/### checkout-spec\.md/)
    expect(out).toMatch(/Check out should work\./)
  })

  it('renders multiple docs in alphabetical order by filename (deterministic)', () => {
    const out = buildPlannerUserPrompt({
      ...baseCtx,
      augmentation: {
        kind: 'legacy-raw',
        referenceDocs: [
          { filename: 'zeta-notes.md', text: 'Z content' },
          { filename: 'alpha-spec.md', text: 'A content' },
          { filename: 'middle.txt',    text: 'M content' },
        ],
      },
    })
    const alphaIdx = out.indexOf('### alpha-spec.md')
    const middleIdx = out.indexOf('### middle.txt')
    const zetaIdx = out.indexOf('### zeta-notes.md')
    expect(alphaIdx).toBeGreaterThan(0)
    expect(middleIdx).toBeGreaterThan(alphaIdx)
    expect(zetaIdx).toBeGreaterThan(middleIdx)
  })

  it('renders the section BEFORE `## APP-SPECIFIC INSTRUCTIONS` (between scanned context and the typed prompt)', () => {
    const out = buildPlannerUserPrompt({
      ...baseCtx,
      augmentation: {
        kind: 'legacy-raw',
        referenceDocs: [{ filename: 'spec.md', text: 'Reference content' }],
      },
      aiInstructions: 'Test the cart',
    })
    const refIdx = out.indexOf('## REFERENCE DOCUMENTS')
    const promptIdx = out.indexOf('## APP-SPECIFIC INSTRUCTIONS')
    expect(refIdx).toBeGreaterThan(0)
    expect(promptIdx).toBeGreaterThan(refIdx) // reference docs first, then typed prompt
  })

  it('frames the section as background context (not direct instructions)', () => {
    // Load-bearing: the planner must NOT treat reference docs as the
    // task itself. If a 500KB spec doc drowns out a 1-line typed
    // prompt by sheer volume, the planner needs explicit framing
    // that the typed prompt below is what to actually plan against.
    const out = buildPlannerUserPrompt({
      ...baseCtx,
      augmentation: {
        kind: 'legacy-raw',
        referenceDocs: [{ filename: 'spec.md', text: 'big reference' }],
      },
      aiInstructions: 'short prompt',
    })
    expect(out).toMatch(/do NOT treat them as the task itself/i)
    expect(out).toMatch(/APP-SPECIFIC INSTRUCTIONS below are what to actually plan against/i)
  })
})

describe('planner user prompt — RAG augmentation render', () => {
  // The `kind: 'rag'` augmentation variant — the default
  // pathway. Renders BACKGROUND CONTEXT (anchoring; per-doc summaries
  // always shown when present) and SUGGESTED TEST CANDIDATES
  // (retrieved + threshold-filtered scaffolds). Pinning render
  // structure here so prompt-format drift surfaces in CI rather
  // than mid-production planner regressions.
  const baseCtx = {
    appName: 'TestApp',
    planPrerequisiteTests: true,
    baseUrl: 'https://example.com',
    projectName: 'Chromium',
    maxTestCases: 5,
  }

  it('omits both sections when rag payload is fully empty', () => {
    const out = buildPlannerUserPrompt({
      ...baseCtx,
      augmentation: { kind: 'rag', suggestedCandidates: [], backgroundContexts: [] },
    })
    expect(out).not.toMatch(/## BACKGROUND CONTEXT/)
    expect(out).not.toMatch(/## SUGGESTED TEST CANDIDATES/)
  })

  it('renders only BACKGROUND CONTEXT when there are no candidates', () => {
    const out = buildPlannerUserPrompt({
      ...baseCtx,
      augmentation: {
        kind: 'rag',
        suggestedCandidates: [],
        backgroundContexts: [
          { filename: 'glossary.md', backgroundContext: 'MFA = multi-factor auth', truncated: false },
        ],
      },
    })
    expect(out).toMatch(/## BACKGROUND CONTEXT/)
    expect(out).not.toMatch(/## SUGGESTED TEST CANDIDATES/)
    expect(out).toMatch(/### glossary\.md/)
    expect(out).toMatch(/MFA = multi-factor auth/)
  })

  it('renders only SUGGESTED TEST CANDIDATES when there is no background', () => {
    const out = buildPlannerUserPrompt({
      ...baseCtx,
      augmentation: {
        kind: 'rag',
        suggestedCandidates: [
          {
            id: 'c1',
            name: 'User logs in with MFA',
            description: 'Verifies MFA prompt after correct password',
          },
        ],
        backgroundContexts: [],
      },
    })
    expect(out).not.toMatch(/## BACKGROUND CONTEXT/)
    expect(out).toMatch(/## SUGGESTED TEST CANDIDATES/)
    expect(out).toMatch(/### User logs in with MFA/)
    expect(out).toMatch(/Verifies MFA prompt after correct password/)
  })

  it('renders BACKGROUND CONTEXT BEFORE SUGGESTED TEST CANDIDATES (anchoring first, scaffolds second)', () => {
    const out = buildPlannerUserPrompt({
      ...baseCtx,
      augmentation: {
        kind: 'rag',
        suggestedCandidates: [
          { id: 'c1', name: 'Test A', description: 'desc A' },
        ],
        backgroundContexts: [
          { filename: 'g.md', backgroundContext: 'glossary', truncated: false },
        ],
      },
    })
    const bgIdx = out.indexOf('## BACKGROUND CONTEXT')
    const candIdx = out.indexOf('## SUGGESTED TEST CANDIDATES')
    expect(bgIdx).toBeGreaterThan(0)
    expect(candIdx).toBeGreaterThan(bgIdx)
  })

  it('renders both sections BEFORE `## APP-SPECIFIC INSTRUCTIONS`', () => {
    const out = buildPlannerUserPrompt({
      ...baseCtx,
      augmentation: {
        kind: 'rag',
        suggestedCandidates: [{ id: 'c1', name: 'Test A', description: 'desc A' }],
        backgroundContexts: [{ filename: 'g.md', backgroundContext: 'glossary', truncated: false }],
      },
      aiInstructions: 'Test the cart',
    })
    const bgIdx = out.indexOf('## BACKGROUND CONTEXT')
    const candIdx = out.indexOf('## SUGGESTED TEST CANDIDATES')
    const promptIdx = out.indexOf('## APP-SPECIFIC INSTRUCTIONS')
    expect(promptIdx).toBeGreaterThan(candIdx)
    expect(candIdx).toBeGreaterThan(bgIdx)
  })

  it('marks a truncated background block with "(truncated)" in the header', () => {
    const out = buildPlannerUserPrompt({
      ...baseCtx,
      augmentation: {
        kind: 'rag',
        suggestedCandidates: [],
        backgroundContexts: [
          { filename: 'big.md', backgroundContext: 'truncated content', truncated: true },
        ],
      },
    })
    expect(out).toMatch(/### big\.md \(truncated\)/)
  })

  it('renders multiple backgrounds in alphabetical order by filename (deterministic)', () => {
    const out = buildPlannerUserPrompt({
      ...baseCtx,
      augmentation: {
        kind: 'rag',
        suggestedCandidates: [],
        backgroundContexts: [
          { filename: 'zeta.md', backgroundContext: 'Z content', truncated: false },
          { filename: 'alpha.md', backgroundContext: 'A content', truncated: false },
        ],
      },
    })
    expect(out.indexOf('### alpha.md')).toBeLessThan(out.indexOf('### zeta.md'))
  })

  it('renders multiple candidates in alphabetical order by name (deterministic)', () => {
    const out = buildPlannerUserPrompt({
      ...baseCtx,
      augmentation: {
        kind: 'rag',
        suggestedCandidates: [
          { id: '1', name: 'Zebra test', description: 'd1' },
          { id: '2', name: 'Alpha test', description: 'd2' },
        ],
        backgroundContexts: [],
      },
    })
    expect(out.indexOf('### Alpha test')).toBeLessThan(out.indexOf('### Zebra test'))
  })

  it('renders candidate intent + tags inline when present', () => {
    const out = buildPlannerUserPrompt({
      ...baseCtx,
      augmentation: {
        kind: 'rag',
        suggestedCandidates: [{
          id: 'c1',
          name: 'Test A',
          description: 'd',
          intent: 'happy-path',
          tags: ['authentication', 'create'],
        }],
        backgroundContexts: [],
      },
    })
    expect(out).toMatch(/_intent:_ happy-path/)
    expect(out).toMatch(/_tags:_ authentication, create/)
  })

  it('renders candidate steps as numbered list with expects', () => {
    const out = buildPlannerUserPrompt({
      ...baseCtx,
      augmentation: {
        kind: 'rag',
        suggestedCandidates: [{
          id: 'c1',
          name: 'Test A',
          description: 'd',
          steps: [
            { perform: 'Click login', expect: [{ kind: 'freeform', description: 'Prompt appears' }] },
            { perform: 'Enter password', expect: [{ kind: 'freeform', description: 'Dashboard loads' }] },
          ],
        }],
        backgroundContexts: [],
      },
    })
    expect(out).toMatch(/1\. Click login/)
    expect(out).toMatch(/- expect: Prompt appears/)
    expect(out).toMatch(/2\. Enter password/)
    expect(out).toMatch(/- expect: Dashboard loads/)
  })

  it('frames candidates as scaffolds, not authoritative', () => {
    // Load-bearing: planner must understand candidates are
    // suggestions to draw from, NOT a quota to fill. The framing
    // text spells this out explicitly + reminds about EXISTING
    // TEST CASES dedup.
    const out = buildPlannerUserPrompt({
      ...baseCtx,
      augmentation: {
        kind: 'rag',
        suggestedCandidates: [{ id: 'c1', name: 'Test A', description: 'd' }],
        backgroundContexts: [],
      },
    })
    expect(out).toMatch(/SCAFFOLDS/)
    expect(out).toMatch(/dedupe against the EXISTING TEST CASES/i)
    expect(out).toMatch(/APP-SPECIFIC INSTRUCTIONS below as the authoritative intent/i)
  })
})

// The run-history detection layer surfaces healer-
// flagged consumed-precondition cases to the planner as explicit
// re-plan candidates. The prompt section must:
//   - Omit entirely when no cases are flagged (no false negative
//     payload bloat on the normal happy path)
//   - Include the section header + override directive when flagged
//   - Show only the first line of each diagnosis in the bullet
//     list (full diagnosis is operator-visible via the marker on
//     the TestCase row; the prompt only needs the headline)
//   - Carry the override-the-dedup-rule directive so the planner
//     knows this section trumps the "do NOT duplicate" rule above
describe('planner user prompt — consumed-precondition cases', () => {
  const baseCtx = {
    appName: 'TestApp',
    planPrerequisiteTests: true,
    baseUrl: 'https://example.com',
    projectName: 'Chromium',
    maxTestCases: 5,
  }

  it('omits the section when no consumed-precondition cases are flagged', () => {
    const out = buildPlannerUserPrompt(baseCtx)
    expect(out).not.toMatch(/PRIOR PRECONDITION-CONSUMED FAILURES/)
  })

  it('omits the section when consumedPreconditionCases is an empty array', () => {
    const out = buildPlannerUserPrompt({
      ...baseCtx,
      consumedPreconditionCases: [],
    })
    expect(out).not.toMatch(/PRIOR PRECONDITION-CONSUMED FAILURES/)
  })

  it('renders the section with the override directive when cases are flagged', () => {
    const out = buildPlannerUserPrompt({
      ...baseCtx,
      consumedPreconditionCases: [
        {
          name: 'Subscribe to newsletter',
          diagnosis: 'Healer classified this failure as a CONSUMED PRECONDITION — the spec is likely correct, but a prior run mutated state in a way that cannot be repeated.',
        },
      ],
    })
    expect(out).toMatch(/## PRIOR PRECONDITION-CONSUMED FAILURES \(re-plan these\)/)
    // Override directive — load-bearing: without it the planner
    // would treat the names as duplicates and skip them
    expect(out).toMatch(/OVERRIDE.*do NOT duplicate/i)
    // The test name + headline appears
    expect(out).toMatch(/Subscribe to newsletter/)
    // Remediation guidance — prerequisite test / re-emit
    expect(out).toMatch(/prerequisite test/i)
  })

  it('shows only the first diagnosis line in the bullet list (full diagnosis lives on the TestCase marker)', () => {
    const multiLineDiagnosis = [
      'Healer classified this failure as a CONSUMED PRECONDITION.',
      '',
      '  • Signal A: HTTP 409 Conflict',
      '  • Signal B: "already exists"',
      '',
      'Recommended: state fixture.',
    ].join('\n')
    const out = buildPlannerUserPrompt({
      ...baseCtx,
      consumedPreconditionCases: [
        { name: 'Subscribe to newsletter', diagnosis: multiLineDiagnosis },
      ],
    })
    // First line is in the bullet
    expect(out).toMatch(/Healer classified this failure as a CONSUMED PRECONDITION\./)
    // Trailing lines that should NOT be in the bullet (the headline
    // is the most useful tag; the operator can see the rest via
    // the TestCase marker if they want forensic detail).
    expect(out).not.toMatch(/Signal A: HTTP 409 Conflict/)
    expect(out).not.toMatch(/Signal B: "already exists"/)
  })

  it('renders flaggedAt timestamp when provided', () => {
    const out = buildPlannerUserPrompt({
      ...baseCtx,
      consumedPreconditionCases: [
        {
          name: 'Subscribe to newsletter',
          diagnosis: 'Consumed precondition',
          flaggedAt: '2026-05-26T01:23:45.000Z',
        },
      ],
    })
    expect(out).toMatch(/flagged 2026-05-26T01:23:45\.000Z/)
  })

  it('renders multiple cases in the bullet list', () => {
    const out = buildPlannerUserPrompt({
      ...baseCtx,
      consumedPreconditionCases: [
        { name: 'Subscribe to newsletter', diagnosis: 'd1' },
        { name: 'Create user account', diagnosis: 'd2' },
        { name: 'Redeem promo code', diagnosis: 'd3' },
      ],
    })
    expect(out).toMatch(/Subscribe to newsletter/)
    expect(out).toMatch(/Create user account/)
    expect(out).toMatch(/Redeem promo code/)
  })
})

describe('planner user prompt — SELECTED TESTS authoritative block', () => {
  // The pick-and-go bypass was retired: the operator's picked
  // candidates now SEED the planner as authoritative test intents it
  // plans and live-verifies, rendered as the `## SELECTED TESTS` block.
  // These tests pin that the block (a) only appears when picks are
  // present, (b) is framed as authoritative/non-optional with live-verify
  // instructions (distinct from the LOW-priority SUGGESTED TEST
  // CANDIDATES block), and (c) sits in the authoritative zone next to
  // APP-SPECIFIC INSTRUCTIONS.
  const baseCtx = {
    appName: 'TestApp',
    planPrerequisiteTests: true,
    baseUrl: 'https://example.com',
    projectName: 'Chromium',
    maxTestCases: 5,
  }

  it('omits the section entirely when there are no picks', () => {
    expect(buildPlannerUserPrompt(baseCtx)).not.toMatch(/## SELECTED TESTS/)
    expect(buildPlannerUserPrompt({ ...baseCtx, pickedCandidates: [] })).not.toMatch(/## SELECTED TESTS/)
  })

  it('renders a picked candidate as a `### name` subsection with its description, intent, and scaffold steps', () => {
    const out = buildPlannerUserPrompt({
      ...baseCtx,
      pickedCandidates: [
        {
          name: 'Search returns matching horses',
          description: 'Operator searches the catalog and sees results',
          intent: 'happy-path',
          steps: [
            { perform: 'Type "horse" in the search box', expect: [{ kind: 'freeform', description: 'Results list shows matching items' }] },
            { expect: [{ kind: 'freeform', description: 'No error banner appears' }] },
          ],
        },
      ],
    })
    expect(out).toMatch(/## SELECTED TESTS/)
    expect(out).toMatch(/### Search returns matching horses/)
    expect(out).toMatch(/Operator searches the catalog and sees results/)
    expect(out).toMatch(/_intent:_ happy-path/)
    expect(out).toMatch(/Type "horse" in the search box/)
    expect(out).toMatch(/Results list shows matching items/)
    // A step with no `perform` renders as a verify-only line.
    expect(out).toMatch(/\(verify only\)/)
    expect(out).toMatch(/No error banner appears/)
  })

  it('frames the block as AUTHORITATIVE (not suggestions) and demands live execution + data-field discovery', () => {
    // Load-bearing: the whole point of this block is that picks are NOT
    // copied verbatim — the planner must EXECUTE each step live, ground
    // selectors, and discover data fields. If this framing drifts back
    // to "suggestion" language the bypass-quality regression returns.
    const out = buildPlannerUserPrompt({
      ...baseCtx,
      pickedCandidates: [{ name: 'Some test', description: 'desc' }],
    })
    expect(out).toMatch(/CREATE EACH OF THESE/)
    expect(out).toMatch(/NOT suggestions/)
    expect(out).toMatch(/EXECUTE every step in the live browser/)
    expect(out).toMatch(/discover the data fields/i)
    expect(out).toMatch(/never a copy of the scaffold/i)
  })

  it('instructs the planner to KEEP the exact name (so the UUID-by-name link holds)', () => {
    // The pick→test link is by normalized name, so the link only holds
    // if the planner preserves the selected test's name. This instruction
    // is what makes that true; if it drifts, the per-candidate "tests
    // created" count silently breaks on any planner rename.
    const out = buildPlannerUserPrompt({
      ...baseCtx,
      pickedCandidates: [{ name: 'Some test', description: 'desc' }],
    })
    expect(out).toMatch(/KEEP THE EXACT NAME/)
    expect(out).toMatch(/do not reword or rename it/i)
    // It must still permit rewriting the STEPS (only the name is fixed).
    expect(out).toMatch(/rewrite the steps/i)
  })

  it('renders multiple picks in alphabetical order by name (deterministic)', () => {
    const out = buildPlannerUserPrompt({
      ...baseCtx,
      pickedCandidates: [
        { name: 'Zebra checkout', description: 'd1' },
        { name: 'Alpha login', description: 'd2' },
      ],
    })
    expect(out.indexOf('### Alpha login')).toBeLessThan(out.indexOf('### Zebra checkout'))
  })

  it('places SELECTED TESTS in the authoritative zone: after SUGGESTED TEST CANDIDATES, before APP-SPECIFIC INSTRUCTIONS', () => {
    // The contiguous authoritative zone is SELECTED TESTS →
    // APP-SPECIFIC INSTRUCTIONS; the low-priority RAG scaffolds sit
    // above it. This ordering is what tells the planner the picks
    // outrank the suggestions.
    const out = buildPlannerUserPrompt({
      ...baseCtx,
      augmentation: {
        kind: 'rag',
        suggestedCandidates: [{ id: 'c1', name: 'A suggestion', description: 'sugg' }],
        backgroundContexts: [],
      },
      pickedCandidates: [{ name: 'A pick', description: 'picked' }],
      aiInstructions: 'Test the cart',
    })
    const suggestedIdx = out.indexOf('## SUGGESTED TEST CANDIDATES')
    const selectedIdx = out.indexOf('## SELECTED TESTS')
    const appInstrIdx = out.indexOf('## APP-SPECIFIC INSTRUCTIONS')
    expect(suggestedIdx).toBeGreaterThan(0)
    expect(selectedIdx).toBeGreaterThan(suggestedIdx)
    expect(appInstrIdx).toBeGreaterThan(selectedIdx)
  })

  it("marks a pick made from a team's existing test, numbers its results, and adds the rule only then", () => {
    const ordinary = buildPlannerUserPrompt({ ...baseCtx, pickedCandidates: [{ name: 'Ordinary pick', description: 'a pick' }] })
    expect(ordinary).not.toContain('Made from the team')
    expect(ordinary).not.toContain(KEPT_CHECKS_RULE)

    const out = buildPlannerUserPrompt({
      ...baseCtx,
      pickedCandidates: [
        { name: 'Ordinary pick', description: 'a pick' },
        {
          name: 'Finds a stopword',
          madeFromTeamTest: { signsIn: false, preconditions: ['The documents are loaded'] },
          steps: [
            { perform: 'Search for "the"', expect: [{ kind: 'freeform', description: 'The results list shows 3 documents' }, { kind: 'freeform', description: 'Each one is marked' }] },
            { expect: [{ kind: 'freeform', description: 'The count says 3' }] },
          ],
        },
      ],
    })
    expect(out.split(KEPT_CHECKS_RULE)).toHaveLength(2)
    const migrated = out.slice(out.indexOf('### Finds a stopword'))
    expect(migrated.startsWith([
      '### Finds a stopword',
      '',
      "**Made from the team's own test.** Signed in: no.",
      '',
      '**Preconditions:**',
      '- The documents are loaded',
      '',
      '**Scaffold steps (verify each live):**',
      '1. Search for "the"',
      '   - result 1: The results list shows 3 documents',
      '   - result 2: Each one is marked',
      '2. (verify only)',
      '   - result 3: The count says 3',
    ].join('\n'))).toBe(true)
    const ordinarySection = out.slice(out.indexOf('### Ordinary pick'), out.indexOf('### Finds a stopword'))
    expect(ordinarySection).not.toContain('Made from the team')
  })

  it("gives a used-up test made from a team's own its saved steps, numbered, with the same rule", () => {
    const consumed = (madeFromTeamTest?: object) => buildPlannerUserPrompt({
      ...baseCtx,
      consumedPreconditionCases: [{ name: 'Adds a user', diagnosis: 'Already there', ...(madeFromTeamTest ? { madeFromTeamTest } : {}) }],
    } as never)
    expect(consumed()).not.toContain(KEPT_CHECKS_RULE)
    const out = consumed({
      signsIn: true,
      steps: [{ perform: 'Save the user', expect: [{ kind: 'visible', target: 'the user', value: true }, { kind: 'freeform', text: 'The toast says Saved' }] }],
    })
    expect(out.split(KEPT_CHECKS_RULE)).toHaveLength(2)
    expect(out).toContain([
      '### Adds a user',
      '',
      "**Made from the team's own test.** Signed in: yes.",
      '',
      '1. Save the user',
      '   - result 1: the user is visible',
      '   - result 2: The toast says Saved',
    ].join('\n'))
  })

  it("says nothing of signing in when the source doesn't", () => {
    const out = buildPlannerUserPrompt({ ...baseCtx, pickedCandidates: [{ name: 'Finds it', madeFromTeamTest: {}, steps: [] }] })
    expect(out).toContain("### Finds it\n\n**Made from the team's own test.**")
    expect(out.slice(out.indexOf('### Finds it'))).not.toContain('Signed in:')
  })

  it('renders BOTH picks and a free-text prompt when both are present (both, not either/or)', () => {
    const out = buildPlannerUserPrompt({
      ...baseCtx,
      pickedCandidates: [{ name: 'Picked flow', description: 'a pick' }],
      aiInstructions: 'Also test the password reset flow',
    })
    expect(out).toMatch(/## SELECTED TESTS/)
    expect(out).toMatch(/### Picked flow/)
    expect(out).toMatch(/## APP-SPECIFIC INSTRUCTIONS/)
    expect(out).toMatch(/Also test the password reset flow/)
  })
})

describe('planner user prompt — Add input variations', () => {
  const baseCtx = {
    appName: 'TestApp',
    planPrerequisiteTests: true,
    baseUrl: 'https://example.com',
    projectName: 'Chromium',
    maxTestCases: 5,
  }

  it('renderInputVariations returns empty when the toggle is off', () => {
    expect(renderInputVariations(false, 6)).toBe('')
    expect(renderInputVariations(undefined, 6)).toBe('')
  })

  it('renderInputVariations renders the section and interpolates the resolved cap', () => {
    const out = renderInputVariations(true, 4)
    expect(out).toMatch(/## Add input variations/)
    expect(out).toMatch(/At most 4 classes per field/)
    // fully specifies the shape so it is self-contained
    expect(out).toMatch(/"origin": "dom-constraint"/)
  })

  it('is omitted from the user prompt unless deriveInputClasses is set', () => {
    expect(buildPlannerUserPrompt(baseCtx)).not.toMatch(/## Add input variations/)
    expect(
      buildPlannerUserPrompt({ ...baseCtx, deriveInputClasses: true, maxInputClasses: 6 }),
    ).toMatch(/## Add input variations/)
  })

  it('places the section BEFORE the operator APP-SPECIFIC INSTRUCTIONS so the operator has the last word', () => {
    const out = buildPlannerUserPrompt({
      ...baseCtx,
      deriveInputClasses: true,
      maxInputClasses: 6,
      aiInstructions: 'Focus on the checkout flow.',
    })
    expect(out).toMatch(/## Add input variations/)
    expect(out).toMatch(/## APP-SPECIFIC INSTRUCTIONS/)
    expect(out.indexOf('## Add input variations')).toBeLessThan(out.indexOf('## APP-SPECIFIC INSTRUCTIONS'))
  })
})

describe('planner user prompt — saved prerequisite tests (ADR 0041)', () => {
  const baseCtx = { appName: 'TestApp', planPrerequisiteTests: true, baseUrl: 'https://example.com', projectName: 'Chromium', maxTestCases: 5 }

  it('lists each saved label with its test and what it requires', () => {
    const out = buildPlannerUserPrompt({
      ...baseCtx,
      providers: [
        { stateId: 'employee:exists', name: 'Create an employee', requires: [] },
        { stateId: 'employee:active', name: 'Make the employee active', requires: ['employee:exists'] },
      ],
    })
    expect(out).toContain('## Existing Prerequisite Tests')
    expect(out).toContain('- Provides `employee:exists` · "Create an employee"\n')
    expect(out).toContain('- Provides `employee:active` · "Make the employee active" · requires `employee:exists`')
  })

  it('says prerequisite tests do not count toward the number of tests asked for', () => {
    expect(buildPlannerUserPrompt({ ...baseCtx })).toContain("Prerequisite tests (tests with a `stateId` that other tests require) don't count toward this number")
  })

    it('leaves the section out when nothing is saved', () => {
    expect(buildPlannerUserPrompt({ ...baseCtx })).not.toContain('## Existing Prerequisite Tests')
  })
})

describe('planner user prompt — the scan sign-in answer', () => {
  const ctx = {
    appName: 'TestApp',
    planPrerequisiteTests: true,
    baseUrl: 'https://example.com',
    maxTestCases: 1,
    projectName: 'Chromium',
  }

  it('says the app requires login, with the fields, when the scan saw a form', () => {
    const prompt = buildPlannerUserPrompt({ ...ctx, authRequired: true, authFields: ['username', 'password'] })
    expect(prompt).toContain('## Authentication')
    expect(prompt).toContain('This app requires login. A login form with fields [username, password]')
  })

  it("warns to expect a login when the scan couldn't tell", () => {
    const prompt = buildPlannerUserPrompt({ ...ctx, authRequired: null })
    expect(prompt).toContain('## Authentication')
    expect(prompt).toContain("The scan couldn't tell whether this app needs a login, because the page it downloaded may be incomplete.")
    expect(prompt).not.toContain('This app requires login.')
  })

  it('has no Authentication section when the scan saw no sign-in, or never ran', () => {
    expect(buildPlannerUserPrompt({ ...ctx, authRequired: false })).not.toContain('## Authentication')
    expect(buildPlannerUserPrompt({ ...ctx })).not.toContain('## Authentication')
  })
})
