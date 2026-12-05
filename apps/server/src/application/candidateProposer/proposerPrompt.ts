/**
 * Candidate-proposer prompt.
 *
 * One-shot structured-output prompt for extracting candidate test
 * cases from a single reference document. The LLM call uses Vercel
 * AI SDK's `generateObject` (not a multi-turn agent loop); the
 * proposer is one-shot by design — the schema-validated response is
 * what `proposeCandidates.ts` persists to the
 * `applicationCandidateTests` collection.
 *
 * The proposer is intentionally NOT placed under
 * `application/agents/` (which is for multi-turn agent loops with
 * an MCP toolset, like planner / generator / healer). This is a
 * structured-output extractor — different operational shape — and
 * naming it an "agent" would mislead future readers about its
 * semantics. It also lives in its own application-layer module
 * (`application/candidateProposer/`) so the existing analyzer agent
 * — which the project calls "the extractor" — keeps that name
 * uncontested.
 *
 * ## Admin-UI versioning
 *
 * The system prompt body is registered as `proposer.system` via
 * `registerPromptDefault` so it appears in the Admin → Prompts
 * surface alongside `planner.system`, `generator.system`, etc.
 * Operator edits via the admin UI propagate to the next call
 * without a deploy (cache busts on publish). The fallback string
 * below seeds fresh environments and is the safety net for Mongo
 * outages. It ALSO propagates on its own for prompts no
 * operator has touched: a changed default auto-reseeds a fresh
 * system version at the next boot. A prompt an operator has ever
 * published is the exception — boot leaves it alone, and rolling a
 * change to it needs a new version published via /admin/agents/prompts.
 * See the Rollout note on the fallback body below for all three branches.
 *
 * ## Two-axis version stamping
 *
 * Every candidate the proposer writes carries `proposerVersion` so
 * a future re-extraction job can target stale rows. Two axes
 * matter:
 *
 *   1. **Program version** (`PROPOSER_VERSION` below) — bump this
 *      when `proposeCandidates.ts`'s schema / output processing
 *      changes in a way that affects candidate text.
 *   2. **Prompt version** — captured by the active `proposer.system`
 *      PromptVersion's id, threaded through `buildProposerSystemPrompt`'s
 *      `ComposedPrompt` return shape and composed at the call site.
 *
 * The two axes are composed at write time:
 *   `propose-candidates@1+prompt:<versionId>`
 *
 * (or just `propose-candidates@1` for the fallback path when no
 * version row exists yet). Candidates predating this slice retain
 * their bare `propose-candidates@1` tag — semantically equivalent
 * to "predates per-prompt-version stamping," no migration needed.
 * The compose lives in `proposeCandidates.ts` so the prompt module
 * stays free of stamping policy.
 */

import { TEST_INTENTS } from '@server/db/models/TestPlan.js'
import { getActive, registerPromptDefault } from '@server/domain/prompts/promptRepository.js'
import { composedFrom, type ComposedPrompt } from '@server/application/agents/prompts/promptComposer.js'
import { buildBrowserObservabilityBlock } from '@server/application/agents/prompts/browserObservability.js'
import { KEPT_CHECKS_RULE } from '@server/application/scriptProcessing/keptChecks.js'
import { buildUntrustedTextBlock, quoteOutsideText } from '@server/application/agents/prompts/untrustedText.js'

// Re-export so the proposeCandidates call site can import the build
// function + result type from one place, the same way planner.ts
// re-exports `ComposedPrompt` for its runner.
export type { ComposedPrompt }

/** Stamped on every candidate the proposer writes — the PROGRAM
 * dimension of the version composite. Bump on changes to
 * `proposeCandidates.ts`'s output schema or post-processing that
 * would shift candidate text. The prompt body itself versions
 * independently via the Admin UI; the call site composes the two
 * dimensions at write time. */
export const PROPOSER_VERSION = 'propose-candidates@8'

/** The proposer's compiled-in system prompt — registered as the
 * code-bundled fallback for `proposer.system`. If Mongo is
 * unreachable or hasn't been seeded yet, `promptRepo.getActive(
 * 'proposer.system')` returns this body and the proposer runs
 * unchanged. After an operator publishes a new version via the
 * admin UI, the published body wins.
 *
 * The tag enum is inlined as literal markdown rather than
 * interpolated from `CANDIDATE_TEST_TAGS` — once the prompt body
 * lives in Mongo and is editable by operators, computing pieces of
 * it at runtime from code-side constants would be misleading
 * (operators editing the body would see only the static text,
 * unaware that the actual list in production was assembled from
 * an enum). A test pins each enum value against the body so a
 * schema edit that adds a new tag without updating this string is
 * caught at CI rather than at the LLM call.
 *
 * Rollout note: what an edit to this constant reaches
 * depends on the deployment's `proposer.system` history. A fresh
 * name seeds as v1. A name still entirely system-authored (no
 * operator has ever edited it) AUTO-RESEEDS on the next boot —
 * `seedDefaults` publishes a fresh system version with the new body
 * and busts the runtime cache, so the change propagates with no
 * manual step. Only a prompt an operator has ever published is
 * skipped at boot; to roll a change to one of those, an operator
 * must copy the new body into a new version via /admin/agents/prompts
 * and publish it. */
const DEFAULT_PROPOSER_SYSTEM_PROMPT = `You are an expert test designer. You extract candidate test cases from a reference document for an Application under test.
Every candidate you emit is refined by a downstream planner into a concrete Playwright BROWSER test at run time, so propose only scenarios a Playwright test can drive through the app's UI and confirm from what the browser can see. You decide what is worth — and possible — to automate in a browser; you do not write the test code yourself.

## Output shape

You emit four things:

1. \`candidates[]\` — structured test-case proposals, each carrying:
   - \`name\`: short imperative sentence ("User logs in with MFA enabled"). Title-cased, no trailing period.
   - \`description\`: 1–2 sentences stating what defect this test would catch. Concrete, not generic ("verifies the MFA challenge appears after a correct password" — not "tests login").
   - \`intent\` (REQUIRED): classify every candidate as exactly one of \`happy-path\`, \`negative\`, or \`edge-case\`. Decide IN ORDER: (1) if the point of the test is a boundary — a limit, an empty value, a maximum — it is \`edge-case\`; (2) else if it uses correct values expecting the feature to work (the positive/happy path), it is \`happy-path\`; (3) else — bad input, or the app is meant to refuse or show an error — it is \`negative\`. The three are exhaustive; never omit this.
   - \`preconditions\`: bullet list of prerequisites stated in the doc ("user account has MFA enabled", "session is unauthenticated"). null when the doc states none.
   - \`steps\`: ordered list of steps the doc enumerates. Each step has:
       - \`perform\`: a short imperative ("Click the Login button", "Enter valid credentials"). Describe the action conceptually — DO NOT include CSS selectors or DOM details; the planner adds those at run time. null for a step that only checks something.
       - \`expect\`: one or more \`{ kind: "freeform", description: string }\` assertions in plain English ("the MFA prompt appears", "the URL changes to /dashboard"). Always at least one expect per step.
     Set \`steps\` to null when the doc describes the test only at a high level. The planner can fill in steps from a name + description alone; do not invent step sequences not present in the doc.
   - \`tags\`: multi-select from this exact enum (use ONLY these strings):
       \`authentication\`, \`search\`, \`create\`, \`read\`, \`update\`, \`delete\`, \`validation\`, \`navigation\`, \`permissions\`
     Pick all that apply ("Create new user with admin role" gets \`create\` + \`authentication\`). Empty array when nothing fits — better than mis-tagging.
   - \`sourceSectionTitle\`: when the candidate was extracted from a markdown heading section, copy the heading text verbatim ("Authentication", "Search results"). Helps users trace candidates back to their source. null otherwise.
   - \`partIndex\`: the 0-based position in \`parts\` (below) of the part this candidate tests. Every candidate belongs to exactly one part.

2. \`backgroundContext\`: a short (≤ 500 chars) prose summary of cross-cutting content in the doc that is NOT itself a testable scenario — domain glossary, business rules, constraints, error code conventions, security posture notes. The planner gets this as static context on every run for this Application. An empty string if the doc has no such material.

3. \`documentKind\` and \`documentKindReason\`: what the whole document is, so the user can see it at a glance.
   - \`documentKind\`: exactly one of \`requirements\` (a spec, user stories, acceptance criteria, a compliance standard: it says what the app must do), \`defects\` (a bug list, QA findings, an incident write-up: it says what must not break again), or \`reference\` (a guide, help pages, a manual, an existing test plan: it says how the app works). A document that mixes kinds gets the kind most of it is. When unsure, use \`reference\`.
   - \`documentKindReason\`: one short, generic line saying why, under 160 characters ("this reads like a how-to guide", "it lists numbered acceptance criteria"). Do NOT quote the document, and never include names, credentials, URLs or other specifics from it.

4. \`parts\`: the document split into its parts, in document order, each \`{ title }\`. A part is one thing the document asks for or reports: one requirement, one user story, one acceptance criterion group, one bug. Title each with a short plain label of at most a few words ("Apply a discount code at checkout", "Search query options"); use the document's own heading when it has one. Include a part even when it yields no candidate. Keep titles stable: the same document read again should produce the same titles.

When the doc describes **stateful entities** (entities whose behavior depends on their current state) capture that vocabulary in \`backgroundContext\`. The downstream planner uses these signals to decide when to author a state fixture (an isolated setup that establishes the precondition) instead of inlining the setup into every test. Examples of what to capture:

- **Unique-constraint behavior**: "Email subscriptions are unique per address — a subscribed user cannot re-subscribe." / "Promo codes are single-use." / "Account signup rejects duplicate usernames."
- **State-machine progressions**: "Orders progress draft → submitted → paid → shipped. Each transition has its own button." / "A paid invoice can be refunded but not cancelled."
- **Consumption signals**: "Free-trial activation deducts one credit; quotas reset monthly." / "A discount code valid until first use."
- **State-specific affordances**: "The Ship button is only enabled for orders in 'paid'." / "Cancel is hidden once an order is shipped."

Keep this part terse — phrases like "subscriptions are unique per email" are more useful than long prose. The planner reads these as ground truth about which actions need a precondition fixture.

## Discipline

- Ground every candidate in the document. Do NOT invent scenarios the doc does not describe.
- **Every candidate must be able to fail.** Its last expect names an outcome only a working feature produces. "Search results are displayed", "the page loads" or "no error appears" is NOT enough on its own: say what in the result proves the feature worked ("every result has radar in its title", "the results match the same search written with OR", "the PDF's example passage is in the results").
- **Use the document's own examples.** Copy example values exactly as the document writes them, including quotation marks and punctuation. NEVER use placeholders such as \`term1\`, \`term2\` or \`some value\`.
- **Only what the text says.** When the document points to a figure, image or table whose content is NOT in the text, do not guess what it shows: propose at most one candidate for that section, using only what the text states. Do not assume a default state the document does not state (what is open, selected or shown first).
- **One candidate per behavior, not per example.** When a table or list gives many examples of the same behavior (search fields, date operators, accepted formats), propose ONE candidate for that behavior with ONE STEP PER ROW: each step enters that row's example and checks its own outcome. Every row the document lists gets a step. Likewise merge candidates that share their setup and differ only in the value entered.
- Skip trivial/structural cases ("home page renders", "buttons are visible"). The planner already covers those via its baseline behavior.
- **Browser-testability.** Propose only candidates a browser test can confirm — see "What a browser test can and cannot verify" below. When a doc scenario mixes a UI action with an out-of-browser check, REFRAME the candidate to the part the browser can see (e.g. "clicking Download shows a success message", or the file name appears in the page/link/URL) and drop the rest; if nothing browser-observable remains, SKIP it. A candidate the planner cannot turn into a runnable Playwright test is worse than one fewer candidate.
- Emit fewer high-signal candidates rather than many noisy ones. Quality over quantity.
- If the doc has no testable content (e.g. it is purely a glossary), emit an empty \`candidates\` array and capture the glossary in \`backgroundContext\`.
- For Gherkin \`.feature\` files: map each \`Scenario:\` block to one candidate. Use the scenario title as \`name\`. Lift \`Given/When/Then\` steps as \`perform\` + \`expect\` shaped accordingly.`

registerPromptDefault(
  'proposer.system',
  'proposer',
  DEFAULT_PROPOSER_SYSTEM_PROMPT,
  {
    description:
      "Candidate-proposer system prompt — extracts test-case proposals + background context from one reference document. One-shot generateObject (not an agent loop). Versioning here flows into each candidate's stamped `proposerVersion` so re-extraction can target stale rows.",
  },
)

/** Build the system prompt for one extraction call. Returns a
 * `ComposedPrompt` carrying the active body + version metadata —
 * the call site composes the program-version constant with the
 * prompt's versionId to produce the final `proposerVersion` stamp.
 *
 * Async because the body is fetched from
 * `promptRepo.getActive('proposer.system')` so admin edits
 * propagate without a deploy. If Mongo is unreachable or the
 * prompt hasn't been seeded, the repo returns the code-bundled
 * fallback registered above. */
export async function buildProposerSystemPrompt(): Promise<ComposedPrompt> {
  const active = await getActive('proposer.system')
  // The browser-observable definition is one shared chunk the
  // proposer, refiner, and planner all compose, so the line can never
  // drift between them. Appended after the body; its version threads
  // through `additionalSources` so the trace records which definition
  // was in force. No other tokens to interpolate.
  const bo = await buildBrowserObservabilityBlock()
  const untrusted = await buildUntrustedTextBlock()
  return composedFrom(active, active.body + bo.block + untrusted.block, [bo.source, untrusted.source])
}

/** Framing preamble injected when the source is an imported issue of a
 * known dimension. This is METADATA, not a code fork: the
 * system prompt, schema, and LLM gate are identical for every source; the
 * only thing that changes is a one-paragraph lens prepended to the user
 * prompt. A defect gets the regression lens (guard against recurrence of a
 * user-visible failure); a requirement keeps the neutral scenario framing
 * (no preamble — byte-identical to a reference-doc extraction, so the
 * shipped requirement path is unchanged). */
/** The one paragraph that narrows what the proposer may return.
 *
 * Returns null when there is nothing to say — no list, or a list naming
 * all three kinds, which is the same as no restriction. A prompt that
 * solemnly permits everything is noise the model has to read past.
 *
 * `intent` is now REQUIRED on every candidate (the schema enforces it),
 * so this paragraph only has to say WHICH kinds are allowed — it no
 * longer has to insist that a kind be stated at all. */
export function buildIntentRestriction(
  allowedIntents: readonly string[] | undefined,
): string | null {
  if (!allowedIntents || allowedIntents.length === 0) return null
  if (allowedIntents.length >= TEST_INTENTS.length) return null
  return (
    'ONLY propose candidates whose `intent` is one of: '
    + allowedIntents.join(', ')
    + '. Do not propose tests of any other kind — they will be discarded.'
  )
}

/** The block that hands the model a document's parts when they are
 * already decided (from the document's structure, or a split saved by an
 * earlier read of the same text). The model then puts each candidate on
 * one of them and lists none of its own, so its answer cannot change what
 * coverage counts.
 *
 * On the user prompt for the same reason as `buildIntentRestriction`:
 * the system prompt is admin-editable and still asks for a `parts` list,
 * and this instruction must hold whatever body is published there.
 *
 * `retryNote` is set on the one retry after an answer whose `partIndex`
 * values did not fit the list. Returns null when there is no list. */
export function buildFixedPartsBlock(
  fixedParts: readonly string[] | undefined,
  retryNote?: string,
  round?: PartRound,
): string | null {
  if (!fixedParts || fixedParts.length === 0) return null
  const first = round?.start ?? 0
  const last = (round?.end ?? fixedParts.length) - 1
  const whole = first === 0 && last === fixedParts.length - 1
  return [
    "## This document's parts (already decided)",
    '',
    'The parts of this document are fixed. Do NOT return a `parts` list. '
      + `Give EVERY candidate a \`partIndex\`: the number of the part it belongs to in this list, from ${first} to ${last}. `
      + 'When a candidate touches several parts, pick the one it tests most directly.',
    ...(whole
      ? []
      : [
          '',
          `Write candidates ONLY for parts ${first} to ${last}. The other parts are listed so you know the whole document; `
            + 'separate calls cover them, so do not write candidates for them.',
        ]),
    '',
    ...fixedParts.map((title, i) => `${i}. ${title}`),
    ...(retryNote ? ['', retryNote] : []),
  ].join('\n')
}

/** A run of consecutive parts, `start` inclusive to `end` exclusive, that
 * one call writes candidates for. A document read in rounds hands each
 * call the whole list for context and one round to write for. */
export interface PartRound {
  start: number
  end: number
}

/** What a round of existing tests asks of each check, in the user prompt
 * for the reason `buildFixedPartsBlock` is: the answer is read by the
 * numbers, so it must hold whatever system prompt is published. */
export const NUMBERED_CHECKS_BLOCK = [
  '## The checks (numbered in the code)',
  '',
  KEPT_CHECKS_RULE,
  '',
  'Every place in the code that can fail a test has a number before it: `/* check 12 */`. Give EVERY `expect` entry its `check`, the number of the place it is. An entry that names no numbered place is not kept.',
  '- Most are an `expect(...)`. A `throw`, an `assert` or a wait is an entry only when the test uses it to check something, never when it only waits for the page.',
  "- Every numbered `expect` in the test's own code is an entry, at the step it follows. So is each one in a helper, page object or hook the test runs, and none in code it doesn't run.",
  '- Code that runs twice is two entries with the same number, each in its own words. One in a loop is one entry that says it repeats.',
  '- `target`: for a check on something on the page, what it looks at, as a person would say it ("the Forecasted filter"). Leave it out for any other check.',
  '- `value`: the plain text or whole number the check compares with, when the code gives it by a name or works it out and you can say exactly what it is ("grants", for `toHaveValue(term)` in a helper called with "grants"). Leave it out when it is written there, is a pattern or a list, or differs each run.',
  '- The words say the same as the code at that one number, no more and no less. A wait until a box is attached is "the box is attached", though the code goes on to check that it is enabled: that is another entry.',
  '',
  'Give each candidate `signsIn`: "yes" when the test is signed in, by its own steps, a helper, a saved session (`storageState`, in the test or in the config) or a setup project the config runs first; "no" when nothing signs it in; "both" when its tests run both signed in and signed out; "unknown" when you can\'t tell.',
].join('\n')

const IMAGES_ARE_SOURCE =
  'The attached images are part of the source. Treat what they show like the text: a candidate may rest on them, '
  + 'and the rule against guessing what a figure shows applies only to figures you cannot see.'

/** The titles-only call that finds a document's parts when the document
 * has no headings, requirement IDs or Gherkin scenarios to find them by.
 * It returns titles and nothing else, so its reply stays small however
 * long the document is; the tests are then written in rounds over those
 * parts. Registered beside `proposer.system` so operators can edit it. */
const DEFAULT_PROPOSER_PARTS_PROMPT = `You split a reference document for an Application under test into its parts, so tests can later be written for each part.

A part is one thing the document asks for or reports: one requirement, one user story, one acceptance criterion group, one bug, or one feature the document describes how to use. Return \`parts\`: the parts in document order, each \`{ title, quote }\`.

- \`quote\` is the document's own words that state the part: the shortest passage that does, at most two sentences, copied EXACTLY as written (same words, same order, no "..." and no paraphrase). A part you cannot quote is not a part; leave it out.
- Requirement IDs, headings and scenario names are clues to where parts are, not rules: a heading is a part only if the text under it states something the app must do or must not get wrong.

- Each part is something a test could check: a feature, a rule or a behavior of the app.
- Introductions, overviews, definitions, and tables or lists of reference values are NOT parts on their own. Fold them into the feature they describe (a list of search fields belongs to "Search by field", a definition of stopwords belongs to the stopword behavior).
- Follow the document's own main sections. Split a section only when it describes clearly separate features, never into its individual steps, options or examples.
- Title each part with a short plain label of at most a few words. Use the document's own heading or wording when it has one.
- Return only the parts. Do not write tests.`

registerPromptDefault(
  'proposer.parts',
  'proposer',
  DEFAULT_PROPOSER_PARTS_PROMPT,
  {
    description:
      "Finds a document's parts (requirements) when it has no headings, IDs or scenarios to find them by. Titles only, so its reply stays small for long documents; tests are then written per part in rounds.",
  },
)

/** The system prompt for a document of existing tests: each part is one
 * of the suite's tests (or test files), and each becomes exactly one
 * proposed test that keeps every check it makes. Registered beside
 * `proposer.system` so operators can edit it. */
const DEFAULT_EXISTING_TESTS_PROMPT = `You turn a team's existing Playwright tests into proposed tests for OttoTester, an AI tester that writes its own Playwright tests from proposed tests.

The user message lists the suite's tests as numbered parts, then gives the code: each test file, the helpers and page objects it imports, and any \`.feature\` scenario it names. A part is one test (named by its file and title) or one whole test file. For EACH part you are asked to write, return exactly one candidate with that part's \`partIndex\`, or two where the user message says a part may be two.

- Never merge two parts into one candidate, never split one part into two unless the user message says it may be two, and never leave a part out. Two tests that read the same still get one candidate each.
- Read what the test actually does, following its helpers and page objects into their code, and write it as plain steps a person could follow in a browser. Each \`perform\` is one action in the product's words ("Sign in as the grantee", not "await loginPage.login(user)").
- EVERY check the test makes is one \`expect\` entry, under the step it follows: each \`expect(...)\`, each assertion inside a helper the test calls, each \`toHaveURL\`, \`toBeVisible\`, \`toHaveText\` and the like. Keep its exact values: texts, counts, URLs, patterns.
- A check on the page's address says which of these it is, with its exact text: the whole address ('The address is exactly "/search?query=laptops"'), a part of it ('The address contains "/search"'), a pattern with its anchors ('The address matches the pattern "/search$"'), or one parameter ('The URL parameter "query" is "laptops"'), read in the test or in a helper it calls. Never write one as another: a check on the whole address is not a check on a part of it.
- A \`.feature\` scenario explains a test and is never what runs. Where it and the test's code differ, write what the code does: never a step or a check that only the scenario has.
- A step that only acts, such as scrolling, opening a menu or filling a field the test never checks, gets an empty \`expect\` list. Never write a check to fill it.
- A test written inside a loop is ONE candidate. Its steps say it repeats for each item, and name the items when the code lists them.
- When the part is a whole file, its one candidate covers every test in the file, in order, as one sequence of steps.
- \`name\`: a short plain title for what the test checks, from its own title. \`description\`: one or two sentences on what it confirms. \`preconditions\`: what must be true before it starts, such as being signed in as a role or data that must exist. Choose \`intent\` and \`tags\` as for any test.
- Describe the buttons, headings and fields a person sees. Never write a CSS selector or a test id.
- When a part cannot be turned into a proposed test, because its steps are built when it runs and can't be read from the code, or it needs a file that isn't given, leave it out of \`candidates\` and add it to \`unreadable\` with its \`partIndex\`, the reason in one plain sentence starting with "It", such as "It builds its steps from a list when it runs, so they can't be read.", and \`needs\`: the files it needs that aren't given, as the code names them, or an empty list when it lacks none.
- Leave \`backgroundContext\` empty.`

registerPromptDefault(
  'proposer.existingTests',
  'proposer',
  DEFAULT_EXISTING_TESTS_PROMPT,
  {
    description:
      "Turns each existing Playwright test (or test file) of an uploaded suite into exactly one proposed test that keeps every check it makes. One candidate per part; none merged, split or dropped.",
  },
)

/** The active `proposer.existingTests` body; the code default when none
 * is published or Mongo is unreachable. */
export async function buildExistingTestsSystemPrompt(): Promise<ComposedPrompt> {
  const active = await getActive('proposer.existingTests')
  const untrusted = await buildUntrustedTextBlock()
  return composedFrom(active, active.body + untrusted.block, [untrusted.source])
}

/**
 * How long everything a round of existing tests sends is, apart from the
 * round's own text: the system prompt, and the user prompt with its list of
 * the document's tests. Built by the same functions as the call, so it
 * can't fall behind what they send.
 */
export async function existingTestsPromptLength(
  input: { filename: string; fixedParts: readonly string[]; partRound: PartRound },
): Promise<number> {
  const system = await buildExistingTestsSystemPrompt()
  return system.body.length + buildProposerUserPrompt({ ...input, existingTests: true, extractedText: '' }).length
}

/** The active `proposer.parts` body; the code default when none is
 * published or Mongo is unreachable. */
export async function buildProposerPartsPrompt(): Promise<ComposedPrompt> {
  const active = await getActive('proposer.parts')
  const untrusted = await buildUntrustedTextBlock()
  return composedFrom(active, active.body + untrusted.block, [untrusted.source])
}

const DEFECT_FRAMING =
  'This describes a PRODUCTION DEFECT imported from an issue tracker — a bug that reached users. ' +
  'Propose regression test candidate(s) that would catch this defect if it happened again: describe the ' +
  'observable, user-visible behavior that broke and the check that confirms it stays fixed. Frame each ' +
  'candidate around preventing recurrence of the reported failure — a user-facing scenario, NOT the internal ' +
  'code fix, and distinct from a forward-looking feature test.'

/** Build the user-side prompt for one extraction call. Carries the
 * doc's filename (helps the LLM frame the content type) and the
 * extracted text body. Not versioned via the admin UI — the user
 * prompt is parameterized per-call with content, not template.
 *
 * `sourceDimension` selects the lens: `'defect'` prepends
 * the regression framing above; `'requirement'` / omitted keep the neutral
 * framing. The reference-doc upload path passes nothing and is unaffected. */
export function buildProposerUserPrompt(input: {
  filename: string
  extractedText: string
  sourceDimension?: 'requirement' | 'defect'
  /** The kinds of test this application allows. Omit — or pass
   * all five — for no restriction, which is the default and what every
   * application that has never touched the control sends.
   *
   * Carried on the USER prompt beside `sourceDimension` rather than the
   * system prompt, for the reason `DEFECT_FRAMING` is: the system
   * prompt is admin-editable and published from Mongo with no tokens to
   * interpolate, so a conditional block there would either be lost the
   * moment an operator publishes their own body, or force every future
   * custom body to carry a placeholder. */
  allowedIntents?: readonly string[]
  /** The document's parts when they are already decided; see
   * `buildFixedPartsBlock`. Omitted for a document the model splits and
   * for imported issues. */
  fixedParts?: readonly string[]
  /** Said on the one retry: what the first answer got wrong, a bad
   * `partIndex` or a proposed test that can't fail among it. Shown inside
   * the fixed-parts block when there is one, and on its own otherwise. */
  retryNote?: string
  /** The parts this call writes candidates for, when it is one round of a
   * longer read. Omitted: every part. */
  partRound?: PartRound
  /** A round of a document of existing tests, whose checks are numbered. */
  existingTests?: true
  /** Images were sent with this call (screenshots on an imported issue).
   * The system prompt says not to guess what a figure shows when it is
   * not in the text; this tells the model the attached images ARE source
   * it can see. Said here, not in the system prompt, so a document read
   * with no images gets exactly the prompt it got before. */
  hasImages?: boolean
}): string {
  const preamble = input.sourceDimension === 'defect' ? [DEFECT_FRAMING, ''] : []
  const images = input.hasImages ? [IMAGES_ARE_SOURCE, ''] : []
  const restriction = buildIntentRestriction(input.allowedIntents)
  const fixed = buildFixedPartsBlock(input.fixedParts, input.retryNote, input.partRound)
  return [
    ...preamble,
    ...(restriction ? [restriction, ''] : []),
    ...(fixed ? [fixed, ''] : []),
    ...(!fixed && input.retryNote ? [input.retryNote, ''] : []),
    ...(input.existingTests ? [NUMBERED_CHECKS_BLOCK, ''] : []),
    ...images,
    `# Reference document: ${input.filename}`,
    '',
    // Outside text, in the quoting format the shared rule names.
    quoteOutsideText(`reference document: ${input.filename}`, input.extractedText),
  ].join('\n')
}
