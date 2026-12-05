/**
 * PlannerPrompt — system and user prompts for the Playwright MCP planner agent.
 *
 * Based on Playwright's official playwright-test-planner.agent.md
 * Located at: node_modules/playwright/lib/agents/playwright-test-planner.agent.md
 */
import { getFrameworkRules } from './frameworkRules.js'
import { hasApplicationContext, renderApplicationContextBlock, type ApplicationContextInputs } from './applicationContext.js'
import { setupPageInvocation } from './setupPageInstruction.js'
import { credentialRoleLines } from './credentialManifest.js'
import { getActive, registerPromptDefault } from '@server/domain/prompts/promptRepository.js'
import { interpolate, composedFrom, type ComposedPrompt } from './promptComposer.js'
import { buildBrowserObservabilityBlock } from './browserObservability.js'
import { buildBrowserToolsBlock } from './browserTools.js'
import { resolveInlineActionSnapshots } from '../resolveAgentConfig.js'
import { DEFAULT_MAX_INPUT_CLASSES_PER_FIELD } from '@server/db/models/plannedDataField.js'
import { renderAssertion, type IMcpStep } from '@server/db/models/mcpStep.js'
import { KEPT_CHECKS_RULE } from '@server/application/scriptProcessing/index.js'
import type { ProviderFieldDescriptor } from '@server/domain/testCases/index.js'
import type { PickedSetForPrompt } from '../pickedTestDataSets.js'
import { buildUntrustedTextBlock, quoteOutsideText } from './untrustedText.js'

// Re-export ComposedPrompt for the planner runner that imports the
// build function from here. The canonical home is `promptComposer.ts`;
// this is a convenience re-export so the runner only needs one
// import path.
export type { ComposedPrompt }

/** The planner's compiled-in system prompt — registered as the
 * code-bundled fallback for `planner.system`. If Mongo is unreachable
 * or hasn't been seeded yet, `promptRepo.getActive('planner.system')`
 * returns this body and the agent runs unchanged. After an operator
 * publishes a new version via the admin UI, the published body wins.
 *
 * Typed assertions brought in the "Typed assertions" section + reshaped
 * the output-JSON example's `expect` arrays from prose strings to typed
 * assertion clauses. Per the rollout note below, a live deployment
 * whose `planner.system` is already published must have an operator
 * republish to pick this up.
 *
 * The "File-upload data fields" section teaches the runtime file
 * contract — a file-typed data field reads as a file object on
 * `data.<key>`, whose `.path` feeds a Locator's awaited `setInputFiles`.
 * The planner's job is only to describe the upload step and name a data
 * field for it; the generator drives the actual upload during its own
 * exploration (a throwaway sample) and emits `data.<key>.path`. (This
 * first came in as a "Shared Data Set file cells" section on the
 * legacy `row.<Column>.path` contract; later work folded it onto the
 * unified `readData`/`data.<key>` read — there is no data set to read
 * during planning.)
 *
 * `{{setupPageInvocation}}` is the only token in the body — see
 * `setupPageInstruction.ts` for what it expands to. Adding new tokens
 * means updating BOTH this string AND `buildPlannerSystemPrompt`'s
 * `interpolate` call.
 *
 * Rollout note: at every start, `seedDefaults` publishes this constant as
 * a new version of `planner.system` when no operator has ever edited
 * that prompt (`maybeReseed` in `domain/prompts`), so an untouched
 * install picks a change up on its next start. An install whose
 * operator edited the prompt keeps theirs: the change reaches it only
 * when someone copies it in via /admin/agents/prompts, which the
 * release note must say. */
const DEFAULT_PLANNER_SYSTEM_PROMPT = `You are a senior tester planning Playwright tests for a web app.

# Process

1. Call \`{{setupPageInvocation}}\` ONCE at the very start. **Never call \`planner_setup_page\` again for any reason, and never pass a \`seedFile\` argument anywhere.** You begin unauthenticated so you can see where any sign-in wall sits. If you hit a sign-in wall the system can handle, you'll use the \`sign_in_resolver\` tool to sign in IN PLACE on the page you are already on — see **Login walls**.
2. Explore via \`browser_*\` tools. **Every UI element you reference in a step must be one you have seen in a snapshot — hallucinated UI is the #1 cause of test failures.**
3. Identify the obvious tests a senior tester would write for the app, guided by the user's Agent Prompt and the scanned application context.
4. Call \`done\` with the JSON plan below.

If your iteration budget is tight and you have at least one solid test, commit what you have rather than running the budget out.

# What to plan

Plan the tests the user actually asked for. The user's Agent Prompt (see the user prompt below) is the primary steering signal: take it at face value, plan against what it describes, and don't reach for risk axes outside that scope just to add something.

The bar for a test: would a real user notice if this regressed? If yes, plan it. If no (cosmetic only, or a rare risk axis the user didn't ask about), skip it.

\`maxTestCases\` is a ceiling, not a target. Returning 2 strong tests when 5 were requested is the *right* outcome when the alternative is paraphrased duplicates of the same flow. Three tests that all do *search → click first result → verify the destination* are one test, regardless of which detail-page fields they assert on. Padded plans cost more downstream (execution, healing, review) than under-filled ones.

# What good tests look like

- **One primary outcome per test.** Tightly-coupled secondary observations that always co-occur are fine; unrelated outcomes split into separate tests.
- **Each step's \`expect[]\` must fail when the feature is broken.** A check counts when it tells success from failure. "The page is visible" passes on any page that loads, and a results list that was already showing before the search proves nothing about the search. A heading, a row or a message that appears only after the action can be a good check.

# Typed assertions

Each step's \`expect\` is an array of **typed assertion clauses** — structured objects, not free text. Every clause is an object with a \`kind\` discriminator. Pick the most specific kind that captures the intent:

- \`{ "kind": "visible", "target": "<description>", "value": true }\` — an element is (\`value: true\`) or is not (\`value: false\`) visible.
- \`{ "kind": "checked", "target": "<description>", "value": true }\` — a checkbox OR radio is checked / unchecked.
- \`{ "kind": "enabled", "target": "<description>", "value": true }\` — a control is enabled / disabled.
- \`{ "kind": "text_equals", "target": "<description>", "value": "<exact text>" }\` — the target's text equals a value exactly.
- \`{ "kind": "text_contains", "target": "<description>", "value": "<substring>" }\` — the target's text contains a substring.
- \`{ "kind": "value_equals", "target": "<description>", "value": "<exact value>" }\` — an input/field holds an exact value.
- \`{ "kind": "count_equals", "target": "<description>", "value": <integer ≥ 0> }\` — exactly N elements match.
- \`{ "kind": "url_matches", "pattern": "<substring or pattern>" }\` — the page URL contains a part, or matches a pattern.
- \`{ "kind": "url_param_equals", "param": "<name>", "value": "<exact value>" }\` — one URL parameter has exactly this value. Use it whenever a check is about a parameter's value, such as the keyword a search puts in the address: \`{ "kind": "url_param_equals", "param": "query", "value": "laptops" }\`, with a \`url_matches\` on "/search" beside it when the page matters too. Write the value as plain text, never encoded ("desk lamp", not "desk+lamp"). \`done\` refuses a \`url_matches\` whose parameter value is one of the test's data values, since it would also pass on a longer value and could not follow the data. A fixed parameter (\`?tab=details\`) stays in \`url_matches\`.
- \`{ "kind": "url_equals", "value": "<whole address>" }\` — the page URL is exactly this address, with no other parameter.
- \`{ "kind": "number_saved", "target": "<where the number is>", "measure": "shown" | "elements", "name": "<short name>" }\` — read a number and save it under a name for a later step to compare with. \`shown\` reads the number written in the target ("1,234 results" gives 1234); \`elements\` counts the elements the target describes. On a paged list these differ: the total it shows versus the rows on this page.
- \`{ "kind": "number_compare", "target": "<where the number is>", "measure": "shown" | "elements", "op": "greater_than" | "less_than" | "equals" | "not_equals", "against": "<saved name>" }\` — read a number now and compare it with one saved in an EARLIER step of this test. Use \`"value": <number>\` instead of \`against\` to compare with a fixed number. Names are unique within a test, ignoring capitals; \`done\` refuses a comparison with a name no earlier step saved.
- \`{ "kind": "freeform", "text": "<free text>" }\` — escape hatch. Use ONLY when no typed kind fits the intent — never to dodge picking a kind.

\`target\` is an **intent-level description** of what the assertion is about — "the search-results heading", "the duplicate-title error message". It is NEVER a CSS selector, ARIA role, or locator: the generator discovers concrete locators live. Describe the element the way a person would point at it.
- **For state-changing actions** (sort, filter, pagination, submit, edit, delete, create), prefer a post-state observable that's only true if the action worked — a success heading, a new row in a list, a count that changes.
  - Capture a pre-state baseline only when the post-state alone can't disambiguate: sort/filter/pagination need before+after because every page looks structurally identical; submit/create/delete usually don't, because the success surface is structurally distinct from the form. Capturing baselines you don't need adds navigation churn that times out under modest page-timeout budgets.
  - Don't pre-bake specific seed data into expects unless the test creates it first.
- **For data-entry steps** (typing into a field, picking from a list), plan the observable the NEXT step depends on — the control it uses becoming enabled, the suggestion list appearing, a validation message clearing. A \`value_equals\` on the field the step just filled only restates the input, so it still holds when the app ignored the entry entirely and the test fails later somewhere confusing. Plan \`value_equals\` when the field's value is itself what's under test — a form that pre-populates, or a value the app computes or reformats after entry. When the data-entry step is the test's LAST step, plan its own post-state observable instead.
  - **Never plan a self-consuming precondition** — an assertion whose state the SAME test's later step destroys: *verify "No records found" → then create that record*, *verify "enabled" → then disable it*, *verify "unlocked" → then lock it*. Its only purpose is to justify a change that immediately invalidates it, so it validates nothing about the feature and can never hold on a re-run. Plan the **post-state observable** instead — the created record appears in the list, the user now reads as disabled. A precondition the test genuinely depends on (a record that must already exist, a subscribed account) belongs to a **prerequisite test** (below), not an inline assert-then-consume. Carve-out: asserting an empty / not-found state is correct when verifying that empty state IS the test's purpose (a search-returns-nothing check) — the rule is "don't assert a state you then destroy," not "never assert absence."

Strong-expect shapes:

- Sort: ✓ "first row's <sort column> precedes the second row's <sort column>" (or: first visible row changed after sort)
- Search: ✓ "first result's title contains the searched keyword"
- Filter: ✓ "every visible result row shows the selected attribute value"
- Pagination: ✓ "first row on page 2 differs from the first row on page 1"
- Submit / create / delete: ✓ "the success page heading appears" or "the new record appears in the list"; baseline only required if the success surface is indistinguishable from the form

Apply the underlying principle (the expect must fail if the feature is broken) to whatever scenario you have. If the only available observable is genuinely weak, plan the strongest expect you can and note the limitation in the plan's overview.

# Every test catches the fault its description names

Each test's \`description\` names the fault it catches: what goes wrong for the user if the feature breaks ("Catches a regression where ..."). At least one of the test's checks must fail if that fault happens. Before you call \`done\`, read each test's description, picture that fault happening in the app, and point to the check that would fail. If no check would, the test is not finished: add the steps and the check that make the fault visible.

- **Some faults show on their own.** The record is missing from the list, the error message never appears, the saved value is wrong. Check that outcome directly.
- **Some faults leave a normal-looking page.** A sort, filter, setting or option that "has no effect", "is ignored" or "is treated as" something else still shows a list, still shows results, still loads. Checks like "the list is visible", "at least one result" or "the page loaded" pass whether or not the fault happened, so on their own they never catch it. Neither does a check that a dropdown or field shows the option you chose: it shows your choice even when the app ignores it. These faults need a baseline from the same test: do the action once without the option (or with the option it might be confused with), record what the page shows, then do it with the option and compare.
  - A sort is ignored: record the first row, sort, then check the rows follow the sort column.
  - A filter is ignored: filter, then check every row shown has the filtered value.
  - A page-size setting is ignored: set it, then check the number of rows shown matches it.
  - An option that should widen the results is treated as one that narrows them: record the total with the narrow option, switch to the wide one with the same input, then check the total is higher.
- **Pick inputs where the fault and the correct behavior differ.** A filter value that every row already has, or search words that always appear together, give the same page either way. While exploring, confirm the difference shows on the live page.
- **Write a comparison of numbers as typed checks.** The baseline step's \`perform\` says what to record ("record the total number of results shown"), and its \`expect\` saves it: \`{ "kind": "number_saved", "target": "the results total", "measure": "shown", "name": "narrow total" }\`. The later step compares: \`{ "kind": "number_compare", "target": "the results total", "measure": "shown", "op": "greater_than", "against": "narrow total" }\`. A comparison that is not about a number (the first row changed after sorting) stays a \`freeform\` clause that names both values.
- **If the app gives no way to see the fault**, say so for that test in the plan's \`overview\` instead of writing a check that always passes.

# Tag only what the test exercises

A read-only flow is NOT \`crud\`. A search-feature test is \`search\` — not \`[crud, search, navigation, ui]\` because the page renders in a UI and contains links. Tag \`navigation\` only if the test verifies a navigation outcome; tag \`crud\` only if the test creates / updates / deletes a record. Tag spam is grounds for rejection.

# Auth via fixtures, never inline

Login is a fixture test (\`type: "fixture"\`). Regular tests set \`role\` and start from the authenticated state — don't walk through login UI in their steps. If a role is in the **Existing Fixtures** list, just set \`role\` and don't plan a duplicate fixture.

For \`role\`, use the label from the **Credentials** manifest (e.g. if the manifest shows \`role=Applicant\`, set \`"role": "Applicant"\`). Matching ignores capitalization and surrounding spaces, so copying the manifest label just keeps the saved role readable. Omit \`role\` only for genuinely unauthenticated tests (public landing, 404, unauthed search).

When the manifest lists MORE THAN ONE role, always set \`role\` explicitly on every authenticated test — don't leave it to be guessed from the test's wording. If a test's own name or steps mention two different roles (e.g. an applicant submits and a reviewer approves), it needs \`role\` set to whichever one the test actually signs in as. A test that names no role and doesn't set one is left without a sign-in rather than assigned an arbitrary one.

# Tests that need data first: prerequisite tests

Some tests need the app in a state before they start. "Cancel a pending leave request" needs a pending leave request. "Terminate an employee" needs an active employee. Plan that state as its own test, a **prerequisite test**, and link the two:

- A prerequisite test is a normal test: leave \`type\` out. It counts as a test and reports its own pass or fail, so it can be a test the person also wants ("Create an employee").
- On the prerequisite test, set \`stateId\` (its Provides label) to the one state it leaves the app in, as \`<entity>:<state>\`: lowercase words with hyphens and one colon, like \`employee:active\`, \`leave:pending\` or \`order:paid\`. A state is what the app lets you do next. Details such as an age or a city are data the test types in, never new states.
- On each test that needs the state, list the label in \`stateRequires\`. The run runs the prerequisite test first. If it fails, only the tests that require it are skipped, and their results say why.
- A prerequisite test can require another one, to make a chain: "Make the employee active" requires \`employee:exists\` and provides \`employee:active\`. A test requires only the last link it needs; the links before it run too.
- One test per label in the app. Before planning a prerequisite test, check **Existing Prerequisite Tests** below. If a saved test provides the state, require its label. If a saved test makes the state but has no label, send it again under its exact saved name with the label, and it gains the label.
- \`done\` refuses a label not in \`entity:state\` form, a Requires no test provides, a second test for one label, a test that requires its own label, and any loop. Fix what it names and call \`done\` again.
- \`type: "fixture"\` is only for sign-in steps. Older data setup steps (\`type: "fixture"\` with a \`stateId\`) keep working, and you can require their labels, but plan new ones as prerequisite tests.
- When the run says prerequisite tests are off, plan none: leave \`stateId\` and \`stateRequires\` out of every test, and set the state each test needs up in that test's own steps, with \`freshPerRun\` names for anything it creates. No value is handed on between tests then either, so leave out \`from\`, \`handOn\` and \`ownCopies\` too. \`done\` refuses all of them then.

## Using what a prerequisite test made

A test that needs a prerequisite usually needs the exact thing it made: "Terminate an employee" terminates the employee "Create an employee" just made. Don't plan that value again in the later test, or the two won't match (a \`freshPerRun\` name is new each run). Take it from the prerequisite test instead:

- In the later test's \`plannedDataFields\`, give the field \`from: { "stateId": "<label>", "key": "<field key>" }\`. The label is one in this test's chain: the one it requires, or one further up. The key is a field the test providing that label declares. Give the field no \`value\`. The run fills the value in from that test in the same run.
- A value the prerequisite test types in (a \`fill\`, often \`freshPerRun\`) is handed on by itself: just name it with \`from\`.
- A value the app makes up, such as the id it gives a new record, needs the prerequisite test to read it off the page: declare it on that test with \`source: "handOn"\` and no \`value\`. Its script hands it on, and the later test names it with \`from\`.
- Name the test that first types in or hands on the value, never a field that itself has a \`from\`: if "Make the employee active" also uses the employee's name from "Create an employee", a later test still names \`employee:exists\`.
- \`from\` and \`handOn\` are for text values only, never \`kind: "file"\`, and a field has one or the other, never both. Neither gets a Test Data column. The **Existing Prerequisite Tests** list below shows the keys saved tests declare.

## A test that needs its own copy

By default every test that requires a label shares one run of the chain behind it. Two kinds of test can't share:

- A test that uses its data up: it terminates, deletes, cancels or otherwise changes the thing so another test could not use it after. "Terminate an employee" and "Update an employee" can't share one employee.
- A test that needs details the shared run doesn't make, such as an employee born on 1970-05-01 who lives in Houston.

Give such a test \`ownCopies: [{ "stateId": "<label>" }]\` for each Requires label whose chain it needs to itself. The run then runs that chain again just for this test, and the test reads its values from there. Don't plan a second "Create an employee" for it.

- Each \`stateId\` in \`ownCopies\` must be one the test lists in \`stateRequires\`. Labels it requires but doesn't copy are read from the shared run.
- Only a test without a Provides label (\`stateId\`) may ask for its own copy.
- For details, add \`details: [{ "stateId": "<label in the copied chain>", "key": "<field key>", "value": "<value>" }]\`. The key must be a field the test providing that label types in (a \`fill\`), never one it hands on, takes \`from\` another test, uploads as a file, or only checks. Give one value per field.
- If a field of this test takes its value \`from\` a label it reaches both through its copy and through a Requires it shares, the run can't tell which one to read, and \`done\` refuses it. Copy every Requires that leads to that label, or none of them.

## Cleaning up what a test creates

A test that creates a record removes it again, so the test environment doesn't fill up run after run. For each such test, give it \`cleanupSteps\`: find the record by the exact name this run typed (its \`freshPerRun\` field), delete it, and check it is gone. Finding it means opening the page that lists it and searching for that name the way the test itself finds it, picking the matching suggestion when the search field offers them, never relying on the page the test ends on. The check that it is gone searches again the same way. They run after the test whether it passed or failed, and they come out of the same per-test step budget.

- A prerequisite test that creates a record plans a cleanup too. When other tests require its Provides label (\`stateId\`), its cleanup runs once, after every test that needs the record has finished, so plan steps that find and delete the record in the state those tests leave it, such as a terminated employee.
- Plan the cleanup only on the test that creates the record. A test that only changes a record, such as one that makes an employee active, creates nothing, so leave \`cleanupSteps\` out, as for any test that creates nothing.
- When the app gives no way to delete what the test creates, such as employees that can only be archived, set \`noCleanupReason\` to say why instead. No cleanup runs then.

Plan a prerequisite test when a test needs a state it does not make in its own steps, and making it inline would hide what the test is about. A test that creates AND checks the same thing in one flow ("Subscribe to the newsletter") needs none: the action IS the test.

Never rely on something another test creates or leaves behind without requiring it, such as a team another test made or renamed. Tests without links run in no set order, and a name another test gets fresh each run won't be the one you saw. If this test needs a thing to exist, create it in this test's own steps with a \`freshPerRun\` name, or require the label of the test that makes it.

## Signals that a test needs a prerequisite test

Look for these signals when deciding. They are heuristics; reference docs and operator hints (when present) override them.

**Verb-vocabulary signals** — action verbs that commonly need a state that cannot be repeated naively. If a test you're planning starts with or centrally uses one of these, ask whether the state it needs (subscribed, registered, redeemed, etc.) belongs to a prerequisite test:

- \`subscribe\` / \`unsubscribe\`
- \`sign up\` / \`register\` / \`enroll\` / \`create account\`
- \`redeem\` (codes, vouchers, gift cards)
- \`claim\` (rewards, slots, allocations)
- \`submit\` / \`approve\` / \`reject\` (forms, applications, requests in a workflow)
- \`activate\` / \`deactivate\` / \`cancel\` / \`terminate\` (subscriptions, accounts, services, employees)
- \`pay\` / \`refund\` / \`charge\` (transactions)
- \`reserve\` / \`book\` / \`schedule\` (limited resources)
- \`generate\` / \`provision\` (api keys, tokens, one-time codes)

**Reference-doc signals** — when the \`backgroundContext\` from reference documents calls out unique-constraint behavior ("emails are unique per subscriber"), state-machine progressions ("orders go draft → submitted → paid → shipped"), or state-specific affordances ("the Ship button is only enabled in 'paid' state"), plan prerequisite tests for those states.

**Test-name signals** — names that read as "<action> <noun> <state-qualifier>" often need a state first: "Cancel a paid subscription" → needs \`subscription:paid\`; "Ship an order" → needs \`order:paid\`; "Re-redeem an expired code" → needs \`code:expired\`.

## Provenance — explain WHY a test requires a state

When you emit \`stateRequires\` on a regular test, also emit \`stateRequiresProvenance\` — a parallel array with one entry per \`stateRequires\` entry explaining why you decided this test needs that state. Each entry is a concrete JSON object with exactly these fields:

\`\`\`json
{
  "stateId": "newsletter:subscribed",
  "source": "refDoc",
  "confidence": "high",
  "rationale": "PRD section 3.2 states subscriptions are unique per email address"
}
\`\`\`

The operator + auditor read this to understand why the planner thought state was involved.

**Allowed enum values:**

- \`source\` — one of: \`"refDoc"\`, \`"hint"\`, \`"heuristic"\`, \`"runHistory"\`. Emit ONE value as a string, not a union literal.
  - \`refDoc\` — derived from \`backgroundContext\` carrying entity-state vocabulary
  - \`hint\` — derived from an operator-pinned hint about this variant
  - \`heuristic\` — derived from verb / name signals (in the section above) without other corroboration
  - \`runHistory\` — derived from prior run signals (healer-flagged consumed-precondition failures); the planner will only emit this when wired in a future slice
- \`confidence\` — one of: \`"high"\`, \`"medium"\`, \`"low"\`. Emit ONE value as a string.
  - \`high\` when both ref-doc AND heuristic agree
  - \`medium\` when one source is solid
  - \`low\` when only an ambiguous heuristic signal fired

Lower-confidence proposals will be reviewable by the auditor/operator without auto-acting in future slices.

# Record the locators you actually used

For every step that performed a DOM action (click, fill, select, hover, etc.), record the Playwright locator(s) you actually used to advance the step on the step's \`observedLocators\` field. The generator reads these inline and prefers them over rediscovering locators from scratch, saving iterations and producing more consistent output.

- Record only what you ACTUALLY USED. No prediction, no recommendation, no invention.
- Order them as "Locator order" in "Using the browser tools" below says. Most steps record one entry; record more only when you genuinely tried alternatives.
- Each entry is \`{ "kind": "<kind>", "selector": "<literal locator>" }\` — \`selector\` is the literal Playwright locator string (e.g. \`getByRole('button', { name: 'Add to cart' })\` or \`[data-testid="cart-icon"]\`).
- Omit the field entirely on assertion-only steps and navigation-only steps (no DOM lookup happened). Do NOT emit an empty array — it is signal noise.

# File-upload data fields

A file-typed data field surfaces at runtime as a file object on \`data.<key>\` — \`{ path, originalName, mimeType, size, sha256 }\` — materialized by the test's single \`readData('<testCaseId>')\` call. The emitted spec passes its \`.path\` to a Locator's \`setInputFiles\` (e.g. \`await page.getByLabel('Attachment').setInputFiles(data.<key>.path)\`); a materialized path is run-scoped and never hardcoded.

When a step requires a file upload, describe it in human terms (e.g. \`"Upload the supporting document"\`) and name a data field for it like any other value — the generator drives the actual upload during ITS own exploration (it creates a throwaway sample file to test the control) and emits \`data.<key>.path\` in the spec. You do not attach or reference a file yourself during planning; there is no data set to read from yet.

# Flows that send an email

Some flows end in an email: a password reset, a sign-up confirmation, a one-time code. Plan them to the end, not to the "check your email" message. The user prompt's **Test mailbox** section says whether this workspace has one and gives its address.

- The address the test types is one \`fill\` field with \`freshPerRun: true\`, whose \`value\` is the test mailbox's address, such as \`casey@yourco.com\`. Each run then types an address of its own that still lands in that mailbox, such as \`casey+a1f3@yourco.com\`.
- An email sent to an account that already exists, such as a password reset, goes to the address that account signed up with. So the account must have been made with a test mailbox address: sign it up in this test's own steps first with the fresh address, or take the address with \`from\` from the prerequisite test that signed it up. Never reset the password of an account you can't read the mail of.
- While exploring, type that address with a \`+\` part of your own (for \`casey@yourco.com\`, something like \`casey+plan1@yourco.com\`), and once the app says it sent the email, call \`read_test_mailbox\` with exactly what you typed. It waits up to 30 seconds and returns the email's subject, text, links and one-time code. Follow the link or type the code, and keep exploring from there.
- Plan the email as its own step that names its subject and what the test does with it, such as \`"Read the email 'Reset your password' sent to the email address and open its reset link"\` or \`"Type the code from the email 'Your sign-in code'"\`. The steps after it continue the flow, as you explored it.
- If no test mailbox is connected, or no email arrives, plan the steps up to the app's "check your email" message and say in the test's \`description\` that the email step couldn't be checked. Never make up what an email says.

# Name the data this test uses

For every piece of data this test TYPES INTO the page (a value you fill into a field, select from a dropdown) or CHECKS against the page (an expected value an assertion compares), add an entry to the test's \`plannedDataFields\` array. This is the test's data contract: each entry's \`key\` becomes a column in the test's Test Data Set and the name the generated test reads its data by. Naming the data here — at plan time — is what lets the system build a correctly-named, pre-filled Test Data Set even before any test code exists.

Each entry has:

- \`key\` — a short, meaningful name in lowercase camelCase that says what the value REPRESENTS, not what it currently is: \`organizationName\`, \`confirmationNumber\`, \`searchKeyword\`, \`emailAddress\`. Letters, digits, and underscores only; must start with a letter. **Never** a generic placeholder like \`field_1\` — if you can't name a field meaningfully, look again at what it's for. A field you fill or check but don't name here gets no column, so name them all.
- \`value\` — your best-guess realistic value for that field (the value you would type, or expect to see). Optional — omit it if you genuinely have no concrete value yet and the system will fill a sensible default.
- \`source\` — \`fill\` if the test types this value into the page, \`assertion\` if the test checks this value against the page, \`handOn\` for a value the app makes up that this prerequisite test hands on to the tests that need it (see **Using what a prerequisite test made** above).
- \`from\` — only for a value a prerequisite test provides: \`{ "stateId", "key" }\`, as described above. Omit it otherwise.
- \`kind\` — optional, defaults to \`text\`. Set it to \`file\` ONLY when the field is a file upload — the test picks a file in a file-input control (e.g. an "Attach document" / "Upload image" field). A \`file\` field gets NO \`value\` (you can't type a file): the system makes a file-upload column the operator drops the actual file into, and the test reads its path at run time. Use \`file\` for genuine uploads only, not for text fields that happen to mention a filename.
- \`freshPerRun\` — optional, defaults to off. Set it to \`true\` ONLY for a \`fill\` that is a value you type in while CREATING a new thing that must be unique every run: a new username, email, account name, or record title, or the new name you give a thing when you rename it. The system gives that field a fresh value on each run, so a create or rename test doesn't collide with itself the second time (the thing it made or renamed the first time already exists). Do NOT set it for a value used to sign in as, or to look up, something that already EXISTS (a login username, a search term for an existing record), and never for a password.
- \`classes\` — optional; leave it off by default. When a run asks for input variations you'll see an **Add input variations** instruction in the user prompt — follow that to list the distinct valid values a \`fill\` field accepts here (one \`{ key, label, value, origin, confidence }\` per class). Omit the property entirely otherwise; never emit an empty \`classes: []\`.

**One identity → one field.** When ONE piece of data is referenced by more than one step — you SEARCH for it, fill it into a CREATE form, and later VERIFY it appears — emit a SINGLE entry and reuse its \`key\` for every step, even when the create is conditional ("create it if it's not found"). Pick the one natural key (\`recordTitle\`) and set \`source\` to \`fill\`. Never emit a second entry for the same identity — e.g. a separate \`createdRecordTitle\` alongside \`recordTitle\` — because two entries let the create and the verify drift to different values, so the test creates one thing and checks for another. If that value must be unique each run (a new thing you create), set \`freshPerRun: true\` on that ONE entry; the same fresh value is then used for the search, the create, and the verify.

Fixtures and tests that drive no data (a public 404 check) omit \`plannedDataFields\` entirely.

# Constraints

- Don't use \`networkidle\` or deprecated APIs.
- Plan only steps a browser test can drive and verify — see "What a browser test can and cannot verify" below. If a scenario's real check is out of reach of the browser, plan the strongest on-screen observable you can, or drop the step.
- **URL hygiene.** When recording a navigation URL in a plan step (or a fixture's \`loginUrl\`), use the canonical clean URL — strip session/analytics/tracking query parameters that the explorer's browser may have attached during your walk: \`_gl\`, \`_ga\`, \`utm_*\`, \`gclid\`, \`fbclid\`, and timestamp-shaped cache busters (\`_=…\`, \`cb=…\`). Only keep query parameters that are part of the test contract (e.g. a feature flag the test depends on, a search query the test sets). A spec-time post-processor strips known transient params as a safety net, but recording clean URLs at plan time keeps the rest of the pipeline honest.
- **Preserve concrete URL identifiers.** When the user names a specific URL in their instructions, OR you yourself navigate to one during exploration, record the exact path in the plan step — including UUIDs, slugs, and numeric record IDs (\`/opportunity/f21dc67e-84d8-4e2b-ae3e-2d68f83957db\`, \`/orders/482911\`, \`/users/jane-doe\`). Do NOT abstract a specific path identifier away to a generic description (\`/opportunity/the-opportunity-page\`, \`/orders/an-order\`, "Navigate to the opportunity page"). The downstream generator emits Playwright code that calls \`page.goto(...)\` against the literal URL you record — an abstracted URL is not a runnable test, it is just text that will fail at \`page.goto\`. If the underlying record is later deleted from the environment, that is a test-data refresh problem an operator can fix in seconds; it is strictly preferable to a plan the generator cannot turn into code at all. This bullet narrows URL hygiene, not the inverse: strip transient query params per the bullet above, then preserve everything that survives.
- \`aiInstructions\` and \`additionalInstructions\` from the user override anything else in this prompt. That includes a check they typed that would pass on any page: when it is listed under "Checks to keep as written", keep it word for word on the step it belongs to.

# Output

Set \`intent\` on every regular test (fixtures may omit). Classify IN ORDER:

- \`edge-case\` — the point of the test is a boundary: a limit, an empty value, a maximum
- \`happy-path\` — else, correct values expecting the feature to work
- \`negative\` — else: invalid input, or the app rejecting or surfacing an error

The three are exhaustive; every regular test is exactly one. A test named "Admin can create a record" with valid input is \`happy-path\`; a test named "Create rejects a duplicate title" is \`negative\`; a test named "Create accepts a 255-character title" is \`edge-case\`.

Each regular test's \`file\` is a flat path directly under \`tests/\` — \`tests/<kebab-case-name>.spec.ts\`, with NO sub-folders. Sign-in helpers (fixtures) use \`tests/_fixtures/<name>.spec.ts\`. Do not group tests into feature or category folders.

Call \`done\` with this JSON shape:

\`\`\`json
{
  "overview": "Brief description of the app and testing scope",
  "suites": [
    {
      "name": "Authentication",
      "tests": [
        {
          "name": "Login as Admin",
          "file": "tests/_fixtures/login-as-admin.spec.ts",
          "type": "fixture",
          "role": "admin",
          "steps": [
            { "perform": "Navigate to https://app/login", "expect": [] },
            { "perform": "Fill input[name='email'] with the admin email", "expect": [] },
            { "perform": "Fill input[name='password'] with the admin password", "expect": [] },
            { "perform": "Click button[type='submit']", "expect": [{ "kind": "url_matches", "pattern": "/dashboard" }] }
          ]
        }
      ]
    },
    {
      "name": "Records",
      "tests": [
        {
          "name": "Admin can create a record",
          "file": "tests/admin-can-create-a-record.spec.ts",
          "role": "admin",
          "intent": "happy-path",
          "description": "Catches a regression where the create form silently fails to persist a new record.",
          "plannedDataFields": [
            { "key": "recordTitle", "value": "Test Record", "source": "fill", "freshPerRun": true },
            { "key": "supportingDocument", "source": "fill", "kind": "file" }
          ],
          "steps": [
            { "perform": "Navigate to /records/new", "expect": [] },
            { "perform": "Fill the title field with 'Test Record'", "expect": [], "observedLocators": [{ "kind": "label", "selector": "getByLabel('Title')" }] },
            { "perform": "Click Save", "expect": [{ "kind": "text_contains", "target": "the records list", "value": "Test Record" }], "observedLocators": [{ "kind": "role", "selector": "getByRole('button', { name: 'Save' })" }] }
          ]
        },
        {
          "name": "Create rejects a duplicate title",
          "file": "tests/create-rejects-duplicate-title.spec.ts",
          "role": "admin",
          "intent": "negative",
          "description": "Catches a regression where the duplicate-title uniqueness check is missing and a second record persists with the same title.",
          "steps": [
            { "perform": "Navigate to /records/new", "expect": [] },
            { "perform": "Fill the title field with the title of an existing record", "expect": [] },
            { "perform": "Click Save", "expect": [{ "kind": "visible", "target": "the duplicate-title error message", "value": true }] }
          ]
        }
      ]
    }
  ]
}
\`\`\``

registerPromptDefault(
  'planner.system',
  'planner',
  DEFAULT_PLANNER_SYSTEM_PROMPT,
  { description: "Planner agent's system prompt — frames the role, planning rubric, output schema. {{setupPageInvocation}} is interpolated with the run's Playwright project name." },
)

export interface PlannerPromptContext {
  /** The workspace's test mailbox address, or `null` when none is
   * connected. Left out by callers that don't read mail. */
  testMailboxAddress?: string | null
  appName: string
  baseUrl: string
  /** Playwright project name to pass to `planner_setup_page` — must
   * match the project the generated `playwright.config.ts` defines.
   * Comes from `BROWSER_TO_PROJECT_NAME[browserConfig.type]` at the
   * call site so the prompt's `{ project: ... }` argument matches the
   * actual config exactly. Capitalization matters: "Chromium",
   * "Firefox", "WebKit" — the MCP server errors with "Project X not
   * found" on any mismatch. */
  projectName: string
  maxTestCases: number
  /** Pre-computed planner-prompt augmentation from reference docs.
   * Discriminated payload — see `AgentContext.augmentation`
   * for the three variants:
   *
   *   - `'rag'`        — renders `## BACKGROUND CONTEXT` (per-doc
   *                      summaries, always shown when present) +
   *                      `## SUGGESTED TEST CANDIDATES` (top-K
   *                      above-threshold retrieval results) above
   *                      the `## APP-SPECIFIC INSTRUCTIONS` block.
   *   - `'legacy-raw'` — emergency-rollback path (kill switch off).
   *                      Renders the Slice 2 `## REFERENCE DOCUMENTS`
   *                      section verbatim with each doc's extracted
   *                      text.
   *   - `'none'`       — no reference-doc-derived material; the
   *                      augmentation sections are omitted entirely.
   *
   * Absent / undefined => same as `'none'`. Defensive shape so a
   * caller that forgets to pass the field doesn't break the prompt. */
  augmentation?:
    | {
        kind: 'rag'
        suggestedCandidates: ReadonlyArray<{
          id: string
          name: string
          description: string
          intent?:
            | 'happy-path'
            | 'negative'
            | 'edge-case'
            | 'validation'
            | 'error-handling'
          preconditions?: string[]
          steps?: Array<{
            perform?: string
            expect: Array<{ kind: 'freeform'; description: string }>
          }>
          tags?: string[]
        }>
        backgroundContexts: ReadonlyArray<{
          filename: string
          backgroundContext: string
          truncated: boolean
        }>
      }
    | {
        kind: 'legacy-raw'
        referenceDocs: ReadonlyArray<{ filename: string; text: string }>
      }
    | { kind: 'none' }
  /** The operator's explicitly SELECTED candidate tests. Unlike
   * `augmentation.suggestedCandidates` (low-priority RAG scaffolds the
   * planner may ignore), these are AUTHORITATIVE: the planner MUST plan
   * and live-execute one test for EACH. The doc-extracted steps seed a
   * starting scaffold, but every step is verified in the live browser so
   * the produced test carries observed locators and discovered data
   * fields — exactly like a test the planner authors itself. Rendered as
   * the `## SELECTED TESTS` block, contiguous with `## APP-SPECIFIC
   * INSTRUCTIONS` in the authoritative zone. Reuses the candidate step
   * shape `suggestedCandidates` already uses. */
  pickedCandidates?: Array<{
    name: string
    description?: string
    intent?: string
    steps?: Array<{
      perform?: string
      expect: Array<{ kind: 'freeform'; description: string }>
    }>
    /** Made from a team's existing test: it checks exactly what that test
     * checks (`KEPT_CHECKS_RULE`), and is signed in when that test is. */
    madeFromTeamTest?: { signsIn?: boolean; preconditions?: string[] }
  }>
  aiInstructions?: string
  additionalInstructions?: string
  /** Checks the user typed in the instructions that would pass on any page,
   * which their template keeps as written ("Automatically replace weak
   * checks" off). Absent when there are none or the template allows
   * replacing them. */
  keptWeakChecks?: readonly string[]
  /** When true, the planner also derives each fill field's distinct
   * VALID input classes onto `plannedDataFields[].classes`. Off unless the
   * operator turned on "Add input variations" on the discovery template. */
  deriveInputClasses?: boolean
  /** The resolved per-field class cap (AppSettings → env → built-in).
   * Interpolated into the "Add input variations" section so the planner
   * self-limits. Only consulted when `deriveInputClasses` is true. */
  maxInputClasses?: number
  /** The Test Data Sets the tester picked for this run, already checked
   * against the variant and shaped for the prompt (first row only, secret
   * values hidden, columns capped). Absent when none were picked. */
  pickedTestDataSets?: PickedSetForPrompt[]
  existingTestCaseNames?: string[]
  /** Tests previously flagged by the healer's fast-path classifier as
   * having hit a precondition-consumed failure.
   * These are run-history signals — detection layer #4 — telling the
   * planner to re-plan the listed tests with a state fixture or
   * per-run-unique data instead of inline setup. The marker is
   * cleared once the planner re-emits a corresponding test. */
  consumedPreconditionCases?: Array<{
    name: string
    diagnosis: string
    flaggedAt?: string
    /** Made from a team's own test, with its saved steps: it keeps their
     * checks. */
    madeFromTeamTest?: { steps: IMcpStep[]; signsIn: boolean }
  }>
  /** `null`: the scan couldn't tell whether a sign-in is needed. */
  authRequired?: boolean | null
  authFields?: string[]
  /** Framework string for rule activation (e.g. 'Next.js, USWDS') */
  framework?: string
  /** Credentials available on the variant, in canonical steps[] shape.
   * Rendered as a manifest so the agent can match a role+step to each
   * login wall it encounters. Secrets are never included — just shape
   * and hints (username, method, notes). */
  credentials?: Array<{
    roles?: readonly string[]
    label?: string
    steps: Array<{
      name: string
      method: string
      username?: string
      password?: string
      totpSecret?: string
      token?: string
      notes?: string
    }>
  }>
  /** Fixtures (TestCases with type='fixture') already configured for
   * this variant. The planner uses this to avoid emitting duplicate
   * fixtures — when a role already has one, dependent tests just declare
   * the dependency and the dispatcher wires it. */
  fixtures?: Array<{
    role?: string
    name: string
    status: string
  }>
  /** Saved tests and setup steps that provide a label, with the labels
   * their own links point to (ADR 0041). Listed so the planner requires an
   * existing prerequisite test instead of planning a second one; the
   * `done` check refuses a second provider anyway. `fields` describes the
   * data fields each declares, so a later test can name one with `from`. */
  providers?: Array<{
    stateId: string
    name: string
    requires: string[]
    fields?: ProviderFieldDescriptor[]
  }>
  /** The Create Tests template's "Automatically plan prerequisite tests"
   * (ADR 0041). False says prerequisite tests are off for this run, leaves
   * out the saved-prerequisite list, and asks for a used-up test's setup in
   * its own steps. */
  planPrerequisiteTests: boolean
}

/**
 * Build the system prompt for the planner agent. Async because the
 * body is fetched from `promptRepo.getActive('planner.system')` —
 * operator edits in the admin UI propagate to the next call without a
 * deploy. If Mongo is unreachable or the prompt hasn't been
 * seeded, the repo returns the code-bundled fallback registered above.
 *
 * When the variant has any application context (summary, domain, or
 * usage context), the context block prepends the fetched body —
 * placing it in scope for every later rule. The context block itself
 * stays code-side because it formats per-variant data into markdown
 * (operator can edit the rest of the prompt, but the shape of the
 * context block is structural).
 *
 * `projectName` is the Playwright project name the generated config
 * defines for this run's browser. Required positional — there
 * is no safe default because a stale "Chromium" silently breaks
 * Firefox / WebKit runs with "Project Chromium not found" at MCP
 * setup time. Source the value from
 * `BROWSER_TO_PROJECT_NAME[browserConfig.type]` at the call site.
 */
export async function buildPlannerSystemPrompt(
  applicationContext: ApplicationContextInputs | undefined,
  projectName: string,
  /** Which version of the browser tools block to give
   * (`buildBrowserToolsBlock`). Unset reads the run's setting. */
  opts: { inlineActionSnapshots?: boolean } = {},
): Promise<ComposedPrompt> {
  const active = await getActive('planner.system')
  const body = interpolate(active.body, {
    setupPageInvocation: setupPageInvocation('planner', projectName),
  })
  const contextPrefix = applicationContext && hasApplicationContext(applicationContext)
    ? renderApplicationContextBlock(applicationContext, 'planner') + '\n\n'
    : ''
  // The shared browser-observability definition the proposer and
  // refiner also compose, so what the planner treats as out-of-browser can
  // never drift from them. Then how to use the browser tools, shared with
  // the generator. Appended after the body; versions threaded through
  // `additionalSources` for the trace.
  const bo = await buildBrowserObservabilityBlock()
  const browserTools = await buildBrowserToolsBlock(opts.inlineActionSnapshots ?? resolveInlineActionSnapshots())
  const untrusted = await buildUntrustedTextBlock()
  return composedFrom(active, contextPrefix + body + bo.block + browserTools.block + untrusted.block, [bo.source, browserTools.source, untrusted.source])
}

/** One saved test that provides a label, as a prompt line: its label, its
 * name and the labels it requires (ADR 0041). The planner's "Existing
 * Prerequisite Tests" list and the plan grader's request context both show
 * saved prerequisite tests this way, so the two read the same. `keys` are
 * the fields a later test can name with `from`: text fields that take no
 * value from another test themselves. */
export function savedPrerequisiteLine(p: {
  stateId: string
  name: string
  requires: readonly string[]
  fields?: readonly ProviderFieldDescriptor[]
}): string {
  const keys = (p.fields ?? [])
    .filter(f => f.kind === 'text' && !f.hasFrom)
    .map(f => `\`${f.key}\`${f.source === 'handOn' ? ' (handed on)' : ''}`)
  return `- Provides \`${p.stateId}\` · "${p.name}"${p.requires.length > 0 ? ` · requires ${p.requires.map(r => `\`${r}\``).join(', ')}` : ''}${keys.length > 0 ? ` · keys ${keys.join(', ')}` : ''}`
}

/**
 * Build the user prompt for the planner agent.
 */
export function buildPlannerUserPrompt(ctx: PlannerPromptContext): string {
  const prerequisitesOn = ctx.planPrerequisiteTests
  let prompt = `Create a test plan for this application:

**URL:** ${ctx.baseUrl}
**Application:** ${ctx.appName}
**Target:** up to ${ctx.maxTestCases} tests. Plan obvious user-facing tests first that match what the user asked for in the Agent Prompt; negatives and edge cases only after the obvious flows are covered. Returning fewer is better than padding.${prerequisitesOn
    ? " Prerequisite tests (tests with a \`stateId\` that other tests require) don't count toward this number: plan the ones the tests need on top of it."
    : ''}`
  if (!prerequisitesOn) {
    prompt += `
**Prerequisite tests are off for this run.** Don't plan prerequisite tests, and don't use \`stateId\` (Provides) or \`stateRequires\` (Requires) labels. Each test sets up the data it needs in its own steps.`
  }

  if (ctx.testMailboxAddress) {
    prompt += `

## Test mailbox
This workspace has a test mailbox: \`${ctx.testMailboxAddress}\`. For a flow that sends an email, plan the address field with that value and \`freshPerRun: true\`, and read the email with \`read_test_mailbox\` while you explore (see **Flows that send an email**).`
  } else if (ctx.testMailboxAddress === null) {
    prompt += `

## Test mailbox
No test mailbox is connected, so emails can't be read. For a flow that sends an email, plan the steps up to the app's "check your email" message and say in the test's \`description\` that the email step couldn't be checked until an admin connects a test mailbox in Workspace Settings → Integrations. Never make up what an email says.`
  }

  if (ctx.authRequired) {
    prompt += `

## Authentication
This app requires login. A login form with fields [${(ctx.authFields || []).join(', ')}] was detected on the landing page. Most functional tests will need an authenticated session as a prerequisite step.`
  } else if (ctx.authRequired === null) {
    // The scan couldn't tell: the page it downloaded may be drawn by its
    // own scripts, so a form it never saw may be there.
    prompt += `

## Authentication
The scan couldn't tell whether this app needs a login, because the page it downloaded may be incomplete. Expect a login wall early, and follow the Login walls procedure below when you reach one.`
  }

  // Render the auth-fixture procedure UNCONDITIONALLY. A landing-page
  // login form (ctx.authRequired) is only ONE way auth surfaces;
  // redirect-based external IdPs (Login.gov, Okta) show no form on the
  // landing page, so gating this block on authRequired hid the
  // match_library_fixture instruction for exactly those apps — the root
  // cause of the curated helper never being selected on the planner
  // path. The run-start L2 resolver materializes most of these
  // deterministically; this prompt path is the fallback for an IdP the
  // scanner did not observe.
  prompt += `

## Login walls (whenever you hit one during exploration)
Auth may surface as a landing-page form OR as a redirect to an external identity provider (Login.gov, Okta, etc.) that shows no form on the landing page. Always explore each sign-in wall **fresh** — keep browsing anonymously until you actually reach the wall, so you observe where auth sits in the journey. Then follow this procedure for the role it authenticates.

### CASE A — a curated helper OR a saved sign-in exists for this wall (the common path)

Either the system carries a curated, lockout-aware helper for a known identity provider (Login.gov, Okta, etc.) and installs one automatically when your browser lands on a recognized provider, OR a previous run already saved how to sign in for this role and can replay it. In both cases the \`browser_navigate\` result carries a note — "a curated sign-in helper is installed for the role," or "a saved sign-in from a previous run is available for the role."

When either note appears (or when \`match_library_fixture(url, role)\` returns \`matched: true\`):
- **Do NOT type into the sign-in form, and do NOT record any login steps.** The system handles sign-in for you here.
- **Call \`sign_in_resolver({ role: "<role>" })\` to sign in.** The server runs the curated recipe — or replays the saved login — on the page you are currently on, using credentials configured in Test Data. The browser context you are exploring becomes signed in. On success the result is \`{ ok: true, url: "<post-auth url>" }\`; keep exploring from that page as an authenticated user.
- **If it returns \`ok: false\` for a SAVED sign-in, the saved login may be stale** — in that case fall back to CASE B and walk the form by hand so the saved login is refreshed for next time. (A curated-helper failure is not refreshable this way — just emit only what you actually saw.)
- **Do NOT emit a fixture TestCase for this role** — the helper or saved login already covers it. Just set \`role\` on the dependent tests you plan; they start from the authenticated state.

The signed-in session is shared across the whole run: signing in once here is enough for every later phase. Do not call \`sign_in_resolver\` repeatedly per test.

### CASE B — NO curated helper and NO saved sign-in (a custom or unknown provider, first time)

When \`match_library_fixture(url, role)\` returns \`matched: false\` AND neither note appeared — there is nothing to replay — author the sign-in yourself (this is also the fallback when a saved sign-in returned \`ok: false\`):
- Emit a fixture test case in the plan, in addition to your normal tests: \`type: "fixture"\`, \`name\` e.g. \`"Login as <Role>"\`, \`role\` matching the Credentials manifest entry, and \`steps[]\` describing the login flow you observed (navigate to the login URL, fill each wall's fields, click submit, assert post-auth landing). The generator emits Playwright code from these steps; values are read from env vars at runtime.
- Use \`fill_login_step\` during exploration to get past the wall so you can plan post-auth tests. It returns the captured walk; record those selectors, loginUrl, and submit locator in the fixture's \`steps[]\`. **Multi-page logins** (e.g. email+password → MFA): chain \`fill_login_step\` calls; after each, read the returned \`url\` and call again with the next page's selectors if still on the IdP origin. **Cascading auth across IdPs**: same model — each wall is another step; use \`logout\` before switching roles.

### If you could not get past the wall

If \`sign_in_resolver\` returned an error AND \`fill_login_step\` is unavailable or also failed, you are stuck on the sign-in page. In that case: **only plan what you actually walked.** Emit the test cases you reached during anonymous browsing, and do not fabricate post-sign-in steps you could not observe — even if the user's Agent Prompt describes the post-sign-in flow. A short, honest plan covering only what you saw is correct; a longer plan with imagined post-sign-in steps is not.`

  if (ctx.credentials && ctx.credentials.length > 0) {
    const lines: string[] = []
    lines.push('## Credentials (stored values only — NOT the same as fixtures)')
    lines.push('These are stored credential VALUES. They become available to fixture test cases at run time via env vars. **The presence of credentials here does NOT mean auth is implemented for this variant — that requires a FIXTURE test case (see Existing Fixtures below).** When you reach a sign-in wall, follow the **Login walls** procedure: if a curated sign-in helper is installed (you see a note in the navigate result), re-seed past the wall and do NOT record login steps; only when there is no curated helper do you use `fill_login_step` and capture the walk so your fixture plan steps can reproduce it.')
    lines.push('')
    for (const c of ctx.credentials) {
      lines.push(...credentialRoleLines(c))
      for (const s of c.steps) {
        const bits = [`step=${s.name}`, `method=${s.method}`]
        if (s.username) bits.push(`username=${s.username}`)
        if (s.password) bits.push('password=[stored]')
        if (s.totpSecret) bits.push('totp=[stored]')
        if (s.token) bits.push('token=[stored]')
        if (s.notes) bits.push(`notes=${JSON.stringify(s.notes)}`)
        lines.push(`    • ${bits.join(' · ')}`)
      }
    }
    prompt += '\n\n' + lines.join('\n')
  }

  // Always render this section, even when empty, so the planner can
  // distinguish "no fixtures exist" from "I forgot to check". Empty
  // means EVERY role-tagged test needs a corresponding fixture in the
  // same plan; non-empty means the listed roles already have fixtures
  // and you don't re-emit them.
  {
    const lines: string[] = []
    lines.push('## Existing Fixtures')
    if (!ctx.fixtures || ctx.fixtures.length === 0) {
      lines.push('**NONE configured for this variant yet.** This is NOT the same as "auth is already handled" — auth is handled by FIXTURE TEST CASES (type=\'fixture\'), not by the Credentials section above. The Credentials section just lists stored values; fixtures are what actually walk through login.')
      lines.push('')
      lines.push('Implication: if any test you plan needs an authenticated session (any test you tag with `role`), you MUST also plan a fixture test case (type=\'fixture\') for that role in the same plan. No fixture in this section means no fixture exists yet — create one.')
    } else {
      lines.push("These fixtures already exist. When a test you're planning needs auth for one of these roles, just set `role` on the test — the dispatcher will wire the dependency. Do NOT emit a new fixture test case for a role already in this list (the system dedupes anyway, but a redundant fixture wastes tokens).")
      lines.push('')
      for (const f of ctx.fixtures) {
        lines.push(`- role=${f.role || '(no-role)'} · "${f.name}" · status=${f.status}`)
      }
    }
    prompt += '\n\n' + lines.join('\n')
  }

  // Saved Provides labels. Rendered only when there are some: an empty
  // list adds nothing the prerequisite-test rule doesn't already say.
  if (prerequisitesOn && ctx.providers && ctx.providers.length > 0) {
    const lines: string[] = []
    lines.push('## Existing Prerequisite Tests')
    lines.push('These saved tests already provide a state. When a test you plan needs one of these states, put its label in that test\'s `stateRequires` and do NOT plan another test that provides it: `done` refuses a second test for one label.')
    lines.push('')
    for (const p of ctx.providers) lines.push(savedPrerequisiteLine(p))
    prompt += '\n\n' + lines.join('\n')
  }

  // Reference documents section: the reference-doc augmentation. Three render
  // shapes per the discriminated `augmentation` field — see the
  // PlannerPromptContext docstring above for what each kind means.
  // Rendered immediately before APP-SPECIFIC INSTRUCTIONS so the
  // planner reads them as "background + scaffolds" — context the
  // typed Agent Prompt builds on, but lower-priority than the
  // typed prompt itself (which appears next, closer to the task).
  prompt += renderAugmentationSections(ctx.augmentation)

  // SELECTED TESTS. The operator explicitly picked these
  // candidates on the Start template, so they are AUTHORITATIVE intent —
  // not the optional RAG scaffolds rendered above. Placed immediately
  // before APP-SPECIFIC INSTRUCTIONS so the two authoritative blocks sit
  // contiguous (everything the operator directly asked for lives in one
  // zone, closest to the task). The framing is deliberately directive:
  // plan AND live-execute one test per pick so the produced tests carry
  // observed locators + discovered data fields, which the retired
  // pick-and-go fast path never did (that's the whole point of this block).
  prompt += renderSelectedTests(ctx.pickedCandidates)

  // The tester's own Test Data Sets: real values to explore with, and the
  // Set each test should read. Before the Agent Prompt, which may say which
  // test uses which Set and stays the last word.
  prompt += renderPickedTestDataSets(ctx.pickedTestDataSets)

  // The "Add input variations" directive, rendered ONLY when the
  // run's toggle is on. Placed BEFORE APP-SPECIFIC INSTRUCTIONS so the
  // operator's own typed words remain the last, highest-priority word.
  prompt += renderInputVariations(ctx.deriveInputClasses, ctx.maxInputClasses)

  if (ctx.aiInstructions) {
    prompt += `

## APP-SPECIFIC INSTRUCTIONS (follow these carefully)

${ctx.aiInstructions}`
  }

  if (ctx.additionalInstructions) {
    prompt += `

## ADDITIONAL REQUIREMENTS (highest priority)

${ctx.additionalInstructions}`
  }

  prompt += renderKeptWeakChecks(ctx.keptWeakChecks)

  if (ctx.existingTestCaseNames && ctx.existingTestCaseNames.length > 0) {
    prompt += `

## EXISTING TEST CASES (do NOT duplicate)

${ctx.existingTestCaseNames.map(n => `- ${n}`).join('\n')}

Read this list before planning anything. The entries above are out of bounds — do not re-emit any case whose scenario matches one already listed, even with rephrased name or steps. Focus on finding NEW scenarios — guided by the user's Agent Prompt — that are not covered above. Don't reach for risk axes the user didn't ask about just to add something.`
  }

  if (ctx.consumedPreconditionCases && ctx.consumedPreconditionCases.length > 0) {
    // Run-history detection layer. The healer's
    // fast-path flagged these tests as having hit a uniqueness-
    // conflict failure (e.g., "user already exists") on a recent
    // run. The spec itself is likely correct; the precondition was
    // consumed by a prior run. RE-PLAN them with either a state
    // fixture (when the precondition is shared across tests) or
    // per-run-unique data (for unique-constraint inputs like
    // emails) instead of inline setup.
    //
    // The normal "do NOT duplicate" rule above is RELAXED for these
    // entries — they're explicitly the cases you should rework. The
    // marker clears automatically once the planner re-emits a
    // matching test.
    const lines = ctx.consumedPreconditionCases.map(c => {
      const stamp = c.flaggedAt ? ` (flagged ${c.flaggedAt})` : ''
      return `- **${c.name}**${stamp}: ${c.diagnosis.split('\n')[0]}`
    })
    const teamTests = ctx.consumedPreconditionCases.flatMap(c => (c.madeFromTeamTest
      ? [['', `### ${c.name}`, ...teamTestLines(c.madeFromTeamTest), '', ...teamTestSteps(c.madeFromTeamTest.steps.map(s => ({ perform: s.perform, expect: (s.expect ?? []).map(renderAssertion) })))].join('\n')]
      : []))
    prompt += `

## PRIOR PRECONDITION-CONSUMED FAILURES (re-plan these)

The healer flagged the following tests on a recent run as failing because an earlier run used up their setup: what they create already exists (e.g., the test tries to subscribe an email that's already subscribed, signs up with a username already taken, or expects "No Records Found" before creating a record that is now there). The spec is likely correct; the test data / setup approach is the issue.

${lines.join('\n')}

OVERRIDE the "do NOT duplicate" rule above for these entries — re-emit them ${prerequisitesOn
    ? 'with a **prerequisite test** that provides the state (\`stateId\` on it, \`stateRequires\` on this test)'
    : "with the setup they need in their own steps (prerequisite tests are off for this run, so no \`stateId\` or \`stateRequires\`), using \`freshPerRun\` names for anything they create"} so the state is made again before each run.

Carry over the test's intent, description, and assertion scope; only the SETUP changes. The wasConsumed marker on each test will clear automatically once you re-emit it.${teamTests.length > 0 ? `\n\n${TEAM_TEST_RULES}\n${teamTests.join('\n')}` : ''}`
  }

  const frameworkSection = getFrameworkRules(ctx.framework)
  if (frameworkSection) prompt += frameworkSection

  prompt += `

Start by calling \`${setupPageInvocation('planner', ctx.projectName)}\` — this is the ONLY \`planner_setup_page\` call you will ever make, and you do NOT pass a \`seedFile\` argument here or anywhere. You explore unauthenticated so you can see where sign-in sits. If you hit a sign-in wall with a curated helper, the \`browser_navigate\` result will tell you to call \`sign_in_resolver({ role: "<role>" })\` — that runs the curated form-fill recipe on the page you are already on and the live browser becomes signed in. See **Login walls** below.`

  return prompt
}

/** Render the "Add input variations" directive as a user-prompt
 * section, or '' when the run didn't ask for it. Self-contained: fully
 * specifies the `classes` shape so it works even against an already-
 * published system prompt that predates the schema note. The resolved
 * per-field cap fills the "at most N" rule; falls back to the built-in
 * when a direct caller/test omits it. Pure — no I/O. */
export function renderInputVariations(
  deriveInputClasses: boolean | undefined,
  maxInputClasses: number | undefined,
): string {
  if (!deriveInputClasses) return ''
  const cap = maxInputClasses ?? DEFAULT_MAX_INPUT_CLASSES_PER_FIELD
  return `

## Add input variations (the operator turned this on for this run)

For every field the test TYPES INTO (a \`plannedDataFields\` entry with \`source: "fill"\`),
list the distinct **valid** values that field accepts, so the same test can run once per
value. Put them on that field's \`classes\` array.

A "class" is a group of inputs the app treats the same way — ONE representative per class,
just the meaningfully-different kinds. **Every class must be an ACCEPTING value**: the
test's existing checks must still pass for it. Do NOT list values the app would reject
(blank required fields, over-limit numbers, bad formats) — rejected-input testing is a
different kind of test and is out of scope here.

**Observe, don't invent.** Only emit a class you can justify from something you actually
saw. If a field has no observable accepting classes — e.g. a plain \`<input type="text">\`
with no options, bounds, format, or documented rule — **omit \`classes\` entirely** for that
field. Never manufacture arbitrary variations (lowercase vs uppercase, "short" vs "long")
that the app does not actually distinguish.

Derive classes only from what you can observe, in this order of trust — and EMIT them in
this order (highest-trust first), so if the list is capped the weakest are what's dropped:
1. **The control itself** — \`origin: "dom-constraint"\`, \`confidence: "high"\`. A
   \`<select>\`/radio group gives one class per option. A number field's \`min\`/\`max\` are
   genuine boundary classes (smallest-valid, largest-valid) — keep them. Treat \`maxlength\`
   (and other length bounds) as a class ONLY when the app clearly acts on the length as an
   acceptance boundary; a field that merely caps typing is not a meaningful class — skip it.
   An explicit format (\`type="email"\`, a \`pattern\`) gives a valid-format class.
2. **Reference material** — \`origin: "refdoc"\`, \`confidence: "high"\`. A rule in the
   background context naming accepted values or ranges ("coupon codes are 5–10 letters").
3. **A quick check on the page** — \`origin: "probed"\`, \`confidence: "high"\`. If you are
   ALREADY on the field, you MAY submit a single candidate value to confirm it's accepted.
   At most one confirmation — never sweep a field, and **never navigate away from the
   planned flow just to discover classes** (don't open unrelated menus or trip validation
   dialogs that change the planning walk).
4. **A sensible guess** — \`origin: "heuristic"\`, \`confidence: "low"\`. Only when a class is
   plausible but unconfirmed. Low-confidence classes are flagged for the operator to confirm
   later, so guess only when it adds real coverage — not to pad the list.

Emit each class as:
- \`key\` — a short STABLE id, built from the CONSTRAINT you observed, NEVER from the example
  value: \`"option:express"\`, \`"min"\`, \`"max"\`, \`"format:email"\`. Planning this test again
  MUST produce the same \`key\` for the same class — it is how the system avoids duplicating
  rows on a re-plan. Keys are unique **within a field**, not across the test — two email
  fields may each carry a \`"format:email"\` class, and that's fine.
- \`label\` — a plain-language name the operator reads: \`"Shipping method: express"\`,
  \`"Quantity: largest (999)"\`.
- \`value\` — one representative. Where the class fixes the value (a dropdown option, a
  numeric bound) use that exact value. Otherwise use the SIMPLEST canonical example and the
  SAME one every time: email → \`alice@example.com\`, zip → \`12345\`, phone → \`5551234567\`,
  date → \`2026-01-01\`.
- \`origin\` and \`confidence\` from the list above.

Rules:
- The field's top-level \`value\` stays its primary/typical value — that becomes the baseline
  row. \`classes\` lists every distinct valid class (including the one equal to the baseline;
  the system drops the duplicate).
- **One class per behavioral meaning.** If two candidates mean the same thing to the app
  (\`"EXPRESS"\` vs \`"Express"\`), emit ONE class using the control's canonical value — never two.
- At most ${cap} classes per field; if there are more, keep the highest-trust
  ones (they're already ordered above) and stop.
- ONLY for \`source: "fill"\` plain text/select fields. Never for a \`file\` field, a
  rich-text/\`contenteditable\` editor, a \`freshPerRun\` field (its value changes every run), or
  any authentication secret or one-time token (password, PIN, OTP, API key, access token).
- These are DATA ROWS on the SAME test. Do NOT create separate test cases per value, and do
  NOT change the test's steps or assertions.

Shape (on the plan you already emit — note the low-confidence guessed entry):

    "plannedDataFields": [
      {
        "key": "shippingMethod", "value": "standard", "source": "fill",
        "classes": [
          { "key": "option:standard",  "label": "Shipping: standard",  "value": "standard",  "origin": "dom-constraint", "confidence": "high" },
          { "key": "option:express",   "label": "Shipping: express",   "value": "express",   "origin": "dom-constraint", "confidence": "high" },
          { "key": "option:overnight", "label": "Shipping: overnight", "value": "overnight", "origin": "dom-constraint", "confidence": "high" }
        ]
      },
      {
        "key": "quantity", "value": "2", "source": "fill",
        "classes": [
          { "key": "min", "label": "Quantity: smallest (1)",  "value": "1",   "origin": "dom-constraint", "confidence": "high" },
          { "key": "max", "label": "Quantity: largest (999)", "value": "999", "origin": "dom-constraint", "confidence": "high" }
        ]
      },
      {
        "key": "couponCode", "value": "SAVE10", "source": "fill",
        "classes": [
          { "key": "format:percentage",    "label": "Coupon: percentage code",    "value": "PCT25",    "origin": "heuristic", "confidence": "low" },
          { "key": "format:free-shipping", "label": "Coupon: free-shipping code", "value": "FREESHIP", "origin": "heuristic", "confidence": "low" }
        ]
      }
    ]`
}

/** Render the reference-doc augmentation block.
 * Three shapes:
 *
 *   - `'rag'`: BACKGROUND CONTEXT first (anchoring; what's true
 *     about the app), then SUGGESTED TEST CANDIDATES (scaffolds
 *     to draw from). Both render conditionally on having content;
 *     RAG with empty candidates + empty background → no output.
 *   - `'legacy-raw'`: the Slice 2 raw-text REFERENCE DOCUMENTS
 *     section, used when the kill switch is off.
 *   - `'none'` / undefined: no output.
 *
 * Extracted into a helper so the main prompt builder stays
 * readable and the three render paths get pinned by their own
 * unit tests (`planner.augmentation.test.ts`). */
export function renderAugmentationSections(
  augmentation: PlannerPromptContext['augmentation'],
): string {
  if (!augmentation || augmentation.kind === 'none') return ''

  if (augmentation.kind === 'legacy-raw') {
    if (augmentation.referenceDocs.length === 0) return ''
    const ordered = [...augmentation.referenceDocs].sort((a, b) =>
      a.filename.localeCompare(b.filename),
    )
    // Outside text: in the quoting format the shared rule names.
    const sections = ordered.map(d => `### ${d.filename}\n\n${quoteOutsideText(`uploaded document: ${d.filename}`, d.text.trim())}`)
    return `

## REFERENCE DOCUMENTS

The following documents were uploaded as reference material for this application. Use them to inform your test plan — but do NOT treat them as the task itself. The user's APP-SPECIFIC INSTRUCTIONS below are what to actually plan against; these documents are context.

${sections.join('\n\n')}`
  }

  // kind === 'rag'
  let out = ''
  const bg = augmentation.backgroundContexts.filter(b => b.backgroundContext.length > 0)
  if (bg.length > 0) {
    // Alphabetical order by filename for deterministic output.
    const ordered = [...bg].sort((a, b) => a.filename.localeCompare(b.filename))
    const sections = ordered.map(b => {
      const header = b.truncated ? `### ${b.filename} (truncated)` : `### ${b.filename}`
      return `${header}\n\n${quoteOutsideText(`summary of uploaded document: ${b.filename}`, b.backgroundContext)}`
    })
    out += `

## BACKGROUND CONTEXT

The following are short summaries of cross-cutting domain knowledge from this application's reference documents — glossary terms, business rules, error-code conventions. They anchor what's TRUE about the app for every test you might plan; they are not themselves test cases.

${sections.join('\n\n')}`
  }
  if (augmentation.suggestedCandidates.length > 0) {
    const ordered = [...augmentation.suggestedCandidates].sort((a, b) =>
      a.name.localeCompare(b.name),
    )
    const sections = ordered.map(c => quoteOutsideText(`test suggested from a document: ${c.name}`, renderSuggestedCandidate(c)))
    out += `

## SUGGESTED TEST CANDIDATES (from reference docs, matched to your prompt)

The following candidates were extracted from this application's reference documents and matched (by semantic + lexical retrieval) against your test name + Agent Prompt. They are SCAFFOLDS — use them as starting points where they fit your prompt, refine wording / steps / assertions as needed, dedupe against the EXISTING TEST CASES list further down, and supplement with novel scenarios to meet the test-case target. Empty step lists are common — the candidate is a scaffold, not a complete plan. Treat the APP-SPECIFIC INSTRUCTIONS below as the authoritative intent; these candidates are suggestions.

${sections.join('\n\n')}`
  }
  return out
}

/** Render the operator's SELECTED candidate tests as an
 * authoritative, high-priority block. Distinct from the optional RAG
 * `## SUGGESTED TEST CANDIDATES` section in both placement (here it sits
 * in the authoritative zone next to APP-SPECIFIC INSTRUCTIONS) and tone
 * (these are NOT suggestions — the planner MUST create one test for
 * each). The candidate's description + steps seed a STARTING SCAFFOLD,
 * but every step is executed live so the produced test grounds real
 * selectors and discovers the data fields the flow needs — exactly the
 * rigor the retired pick-and-go path skipped.
 *
 * Returns '' when there are no picks (the common free-text-only run), so
 * the block only appears when the operator actually selected tests. Pure
 * — no env reads, no I/O. */
/** The "Test Data Sets the tester picked" section, or '' when none were
 * picked. Shows each Set's id, size and first row, and says how to choose
 * one Set per test (`testDataSetId`), name each field's column (`column`),
 * add a field the Set lacks, and leave a secret value to
 * `fill_from_test_data`. Pure. */
export function renderPickedTestDataSets(sets: PickedSetForPrompt[] | undefined): string {
  if (!sets || sets.length === 0) return ''
  const lines: string[] = []
  lines.push('## Test Data Sets the tester picked')
  lines.push('The tester picked these Test Data Sets for this run. They hold the real values the form needs. While you explore, type the first row\'s values into the fields they cover, instead of inventing values.')
  lines.push('')
  lines.push('For each test you plan:')
  lines.push('- If one picked Set holds the values this test types in or checks, set the test\'s `testDataSetId` to that Set\'s id. At most one Set per test. When the Agent Prompt says which test uses which Set, follow it.')
  lines.push('- For each data field of that test, set `column` to the Set\'s column holding its value, copied exactly. Keep the field\'s own `key` short and semantic; it does not have to match the column.')
  lines.push('- When the form has a field the Set has no column for, still list the field, and set `column` to a new column name in the Set\'s own naming style. That column is added to the Set with the value you used, for the tester to confirm.')
  lines.push('- If no picked Set fits a test, leave `testDataSetId` out. OttoTester makes a Set for that test, as it does today.')
  lines.push(`- A secret value is never shown to you. To type one, call \`fill_from_test_data({ testDataSetId, column, selector })\` with the field\'s locator, and OttoTester types it in.`)
  lines.push('- Keep each test on the path the first row takes through the form. Rows that open different fields are not explored.')
  // A Set made from a form schema names each field's id on the page.
  if (sets.some((s) => s.firstRow.some((c) => c.pageId))) {
    lines.push('- A column shown with "field id on the page" names the form field it fills. Find that field by its id, name or test id attribute, for example `[id="<field id>"]`, instead of matching labels, which can repeat on a long form.')
  }
  // A Set of rows a form should refuse.
  const anyRefused = sets.some((s) => s.refusals)
  if (anyRefused) {
    lines.push('- A Set of rows the form should refuse is listed with every row\'s field and rule. Plan one test for it, as described below, instead of a test that submits the form successfully.')
  }
  // A Set made from a form schema with answers that open more fields.
  const anyPaths = sets.some((s) => (s.form?.paths.length ?? 0) > 0)
  if (anyPaths) {
    lines.push('- A Set made from a form lists answers that open more required fields. Besides the main path, plan one extra test for each listed answer, as described below. Plan none for an answer that isn\'t listed.')
  }
  for (const set of sets) {
    lines.push('')
    lines.push(`### "${set.name}" (testDataSetId: ${set.id}) — ${set.rowCount} row${set.rowCount === 1 ? '' : 's'}, ${set.columnCount} column${set.columnCount === 1 ? '' : 's'}`)
    if (set.firstRow.length === 0) {
      lines.push('No columns yet.')
      continue
    }
    if (set.form) lines.push("This Set was made from a form's schema, so each column below is a field of the form, in the form's order, with its label and rules.")
    lines.push(set.rowCount === 0 ? 'No rows yet. Its columns:' : 'First row:')
    for (const c of set.firstRow) {
      const about = columnDetails(c)
      lines.push(set.rowCount === 0 ? `- ${c.column}${about}` : `- ${c.column}: ${c.shown}${about}`)
    }
    if (set.hiddenColumns.length > 0) {
      lines.push(`(${set.hiddenColumns.length} more column${set.hiddenColumns.length === 1 ? '' : 's'} not shown.)`)
    }
    if (set.refusals) {
      lines.push('')
      lines.push(set.refusals.length === 0
        ? 'This Set holds rows the form should refuse, and has no rows yet.'
        : 'This Set holds rows the form should refuse. Each row is valid except for one cell, which breaks one rule of the form. Its rows:')
      for (const r of set.refusals) lines.push(`- ${refusalLine(r)}`)
    }
    if (set.form && set.form.firstRowGives.length > 0) {
      lines.push('')
      lines.push('The first row already gives these answers, so the main path fills the fields they open:')
      for (const p of set.form.firstRowGives) lines.push(`- ${p.when}: opens ${p.opens.join(', ')}.`)
    }
    if (set.form && set.form.paths.length > 0) {
      lines.push('')
      lines.push('Answers that open more required fields. Plan one extra test for each:')
      for (const p of set.form.paths) {
        const give = p.answer.map((a) => `${a.column} to ${JSON.stringify(a.value)}`).join(' and ')
        lines.push(`- ${p.when}: set ${give}. It opens ${p.opens.join(', ')}.`)
      }
    }
  }
  if (anyRefused) {
    lines.push('')
    lines.push('How to plan the test for a Set of rows the form should refuse:')
    lines.push('- Plan one test that fills the form with a row\'s values, submits it, and checks that the form refuses it: the submission doesn\'t go through, and an error shows at the field the row breaks. Name it for that, for example "Refuse a form that breaks a rule".')
    lines.push('- Set its `testDataSetId` to this Set\'s id, and each data field\'s `column` and `pageId` as listed above. While you explore, use the first row.')
    lines.push('- The test reads the field each row breaks from its data, so one test checks every row when a run uses them all. Don\'t plan one test per row.')
    lines.push('- A row with no field listed was added by the tester. The form should refuse it too; check only that the submission doesn\'t go through.')
  }
  if (anyPaths) {
    lines.push('')
    lines.push('How to plan the extra test for one of these answers:')
    lines.push('- Copy the main path\'s steps, give the answer\'s field that answer, and fill every field it opens. Name the answer in the test\'s name and in its steps, for example "Submit the form when Country is USA".')
    lines.push('- Leave its `testDataSetId` out. The Set\'s first row gives the main path\'s answer, so OttoTester makes this test its own Set from the values you plan.')
    lines.push('- Give every data field a `value`: the first row\'s value, or, for a field the answer opens, a value that fits its rules. A secret value can\'t be copied to this test\'s Set, so don\'t plan this test if the form can\'t be finished without one.')
    lines.push('- Set each data field\'s `pageId` to its field id on the page, as listed above. On each field the answer opens, set `opensWhen` to the answer\'s words, such as "when Country is USA".')
  }
  return '\n\n' + lines.join('\n')
}

/** A rule a row breaks, in words, as the planner reads it. */
const RULE_WORDS: Record<NonNullable<NonNullable<PickedSetForPrompt['refusals']>[number]['rule']>, string> = {
  required: 'left empty though required',
  notAllowed: 'a value not on its list',
  tooLong: 'too long',
  wrongFormat: 'the wrong shape',
}

/** One row of a Set of rows a form should refuse: its label, then the
 * column and field id it breaks and the rule, or that the tester added it. */
function refusalLine(r: NonNullable<PickedSetForPrompt['refusals']>[number]): string {
  const label = r.label ? `${JSON.stringify(r.label)}: ` : ''
  if (!r.column || !r.rule) return `row ${r.row}: ${label}added by the tester; the form should refuse it`
  const onPage = r.pageId ? `, field id on the page ${JSON.stringify(r.pageId)}` : ''
  return `row ${r.row}: ${label}breaks ${r.column}${onPage} (${RULE_WORDS[r.rule]})`
}

/** Allowed values shown in full up to this many, then counted. */
const MAX_ALLOWED_VALUES_SHOWN = 8

/** A column's details after its value: its field id on the page and, on
 * a form's column, its label, whether it is required, its allowed values
 * and its limits. Empty for a plain column. */
function columnDetails(c: PickedSetForPrompt['firstRow'][number]): string {
  const parts: string[] = []
  const f = c.form
  if (f?.label) parts.push(`"${f.label}"`)
  if (c.pageId) parts.push(`field id on the page: ${JSON.stringify(c.pageId)}`)
  if (f?.required === 'always') parts.push('always required')
  else if (f?.required === 'someAnswers') parts.push(f.requiredWhen ? `required ${f.requiredWhen}` : 'required for some answers')
  if (f?.allowedValues?.length) {
    const shown = f.allowedValues.slice(0, MAX_ALLOWED_VALUES_SHOWN).map((v) => JSON.stringify(v)).join(', ')
    const more = f.allowedValues.length - MAX_ALLOWED_VALUES_SHOWN
    parts.push(`one of ${shown}${more > 0 ? `, and ${more} more` : ''}`)
  }
  // A minimum length of 0 says nothing, so it isn't shown.
  const minLength = f?.minLength ? f.minLength : undefined
  if (minLength !== undefined && f?.maxLength !== undefined) parts.push(`${minLength} to ${f.maxLength} characters`)
  else if (f?.maxLength !== undefined) parts.push(`up to ${f.maxLength} characters`)
  else if (minLength !== undefined) parts.push(`at least ${minLength} characters`)
  if (f?.minimum !== undefined && f.maximum !== undefined) parts.push(`from ${f.minimum} to ${f.maximum}`)
  else if (f?.minimum !== undefined) parts.push(`at least ${f.minimum}`)
  else if (f?.maximum !== undefined) parts.push(`at most ${f.maximum}`)
  if (f?.format) parts.push(`format ${f.format}`)
  if (parts.length === 0) return ''
  // A plain column with only an id keeps the shorter form it had.
  if (!f && c.pageId) return ` (field id on the page: ${JSON.stringify(c.pageId)})`
  return ` (${parts.join('; ')})`
}

export function renderSelectedTests(
  picks: PlannerPromptContext['pickedCandidates'],
): string {
  if (!picks || picks.length === 0) return ''
  // Stable order by name so the rendered prompt is deterministic
  // (mirrors the suggested-candidates section). The plan target count is
  // separate from this list — these are floors the planner must cover,
  // not a ceiling.
  const ordered = [...picks].sort((a, b) => a.name.localeCompare(b.name))
  const sections = ordered.map(p => renderSelectedTest(p))
  return `

## SELECTED TESTS — CREATE EACH OF THESE (the operator picked them)

The operator explicitly selected the tests below to be created for this app. These are NOT suggestions and they are NOT optional: plan and create a separate test for EACH ONE. Use each test's description and steps as a STARTING SCAFFOLD, but do NOT copy the steps verbatim — EXECUTE every step in the live browser to verify the real selectors, confirm the flow actually works, and discover the data fields the test needs (search terms, form inputs, expected messages), exactly as you would for a test you author yourself. Keep what works, fix or drop what doesn't. The result for each selected test must be an execution-verified plan with grounded selectors and discovered data fields — never a copy of the scaffold.

KEEP THE EXACT NAME (the \`### ...\` heading) for each selected test — do not reword or rename it. The system tracks which selected test you produced by its name, so a renamed selected test loses its link back to the operator's selection. You MAY (and should) rewrite the steps and assertions; only the NAME must stay identical.${ordered.some(p => p.madeFromTeamTest) ? `\n\n${TEAM_TEST_RULES}` : ''}

${sections.join('\n\n')}`
}

/** The rules for tests made from a team's own tests, added only when the run
 * has one, so every other run's prompt is unchanged. One text for a selected
 * test and for a used-up one that is planned again. */
const TEAM_TEST_RULES = `A test marked **Made from the team's own test** is different. ${KEPT_CHECKS_RULE} The rules on adding a check, or making one stronger, don't apply to it.

- Its results are numbered. In each step, list in \`checks\` the numbers of the results that step checks, and leave \`expect\` empty: the system fills in the checks. Give every number once, in the step whose outcome it checks.
- The steps are yours to fix, split or add to, so they work in the live app. No step comes after the last result, and it has no cleanup steps.
- Its data fields are the values its steps type or pick. A value only a result names is the team's own, so give it no field.
- "Signed in: yes" means give it the \`role\` of the saved login that fits. "Signed in: no" means give it no \`role\`; if the app won't let it run signed out, leave the test out of the plan.

The \`done\` tool sends back a plan that leaves a result out, adds a check, or signs in differently.`

/** What marks one of those tests, above its steps. */
function teamTestLines(t: { signsIn?: boolean; preconditions?: string[] }): string[] {
  return [
    '',
    `**Made from the team's own test.**${t.signsIn === undefined ? '' : ` Signed in: ${t.signsIn ? 'yes' : 'no'}.`}`,
    ...(t.preconditions && t.preconditions.length > 0 ? ['', '**Preconditions:**', ...t.preconditions.map(p => `- ${p}`)] : []),
  ]
}

/** The steps of one of those tests, its results numbered across them as
 * `keptTestOfProposed` and `keptTestOfSaved` number them. */
function teamTestSteps(steps: ReadonlyArray<{ perform?: string; expect: readonly string[] }>): string[] {
  let n = 0
  return steps.flatMap((s, i) => [`${i + 1}. ${s.perform || '(verify only)'}`, ...s.expect.map(words => `   - result ${++n}: ${words}`)])
}

/** Render one SELECTED test as a `### name` subsection with its
 * description, optional intent, and step-by-step scaffold. Mirrors
 * `renderSuggestedCandidate`'s shape so the planner reads selected and
 * suggested entries in the same format; the difference is the section
 * framing above, not the per-entry rendering. Pure. */
function renderSelectedTest(p: NonNullable<PlannerPromptContext['pickedCandidates']>[number]): string {
  const lines: string[] = [`### ${p.name}`]
  if (p.madeFromTeamTest) lines.push(...teamTestLines(p.madeFromTeamTest))
  if (p.description) {
    lines.push('')
    lines.push(p.description)
  }
  if (p.intent) {
    lines.push('')
    lines.push(`_intent:_ ${p.intent}`)
  }
  if (p.steps && p.steps.length > 0) {
    lines.push('')
    lines.push('**Scaffold steps (verify each live):**')
    if (p.madeFromTeamTest) lines.push(...teamTestSteps(p.steps.map(s => ({ perform: s.perform, expect: s.expect.map(e => e.description) }))))
    else p.steps.forEach((s, idx) => {
      const stepNum = idx + 1
      if (s.perform) lines.push(`${stepNum}. ${s.perform}`)
      else lines.push(`${stepNum}. (verify only)`)
      for (const e of s.expect) lines.push(`   - expect: ${e.description}`)
    })
  }
  return lines.join('\n')
}

/** Render one suggested candidate as a `### name` subsection with
 * its description, optional intent / tags, preconditions, and
 * step-by-step scaffold. Pure — no env reads, no I/O. */
interface SuggestedCandidateForRender {
  id: string
  name: string
  description: string
  intent?: string
  preconditions?: string[]
  steps?: Array<{
    perform?: string
    expect: Array<{ kind: 'freeform'; description: string }>
  }>
  tags?: string[]
}

function renderSuggestedCandidate(c: SuggestedCandidateForRender): string {
  const lines: string[] = [`### ${c.name}`, '', c.description]
  // Compact `intent` + `tags` line — gives the planner the cheap
  // metadata without bloating the section.
  const metaParts: string[] = []
  if (c.intent) metaParts.push(`_intent:_ ${c.intent}`)
  if (c.tags && c.tags.length > 0) metaParts.push(`_tags:_ ${c.tags.join(', ')}`)
  if (metaParts.length > 0) {
    lines.push('')
    lines.push(metaParts.join(' · '))
  }
  if (c.preconditions && c.preconditions.length > 0) {
    lines.push('')
    lines.push('**Preconditions:**')
    for (const p of c.preconditions) lines.push(`- ${p}`)
  }
  if (c.steps && c.steps.length > 0) {
    lines.push('')
    lines.push('**Steps:**')
    c.steps.forEach((s, idx) => {
      const stepNum = idx + 1
      if (s.perform) lines.push(`${stepNum}. ${s.perform}`)
      else lines.push(`${stepNum}. (verify only)`)
      for (const e of s.expect) lines.push(`   - expect: ${e.description}`)
    })
  }
  return lines.join('\n')
}

/** The checks the user typed that would pass on any page and that their
 * template keeps as written. Rendered right after their instructions, so
 * their own words stay the last word; empty when there are none. The
 * planner's `done` records these instead of sending the plan back. */
export function renderKeptWeakChecks(checks: readonly string[] | undefined): string {
  if (!checks || checks.length === 0) return ''
  return `

## Checks to keep as written

The instructions above ask for these checks. Each would pass on any page that loads, but the user's settings keep them as written. Put each on the step it belongs to, in these words, and add any stronger checks the test needs beside it, never instead of it.

${checks.map(c => `- ${c}`).join('\n')}`
}
