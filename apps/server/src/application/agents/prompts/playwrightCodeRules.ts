/**
 * Shared Playwright code-correctness rules —
 * the single source of truth for HOW EMITTED PLAYWRIGHT CODE MUST BE
 * WRITTEN, composed into both the generator's and the healer's system
 * prompt.
 *
 * **Ownership boundary — read before adding anything here.** This module
 * contains cross-agent code-correctness rules only: API usage,
 * parameterization, selector discipline, assertion semantics. It does
 * NOT contain agent workflow, exploration, retry/recovery behaviour,
 * healing strategy, or planning guidance — those live in the owning
 * agent's own prompt. The placement test: read the rule with the agent's
 * name removed. If it still reads as a statement about the code, it
 * belongs here; if it only makes sense as an instruction to one agent
 * about how to do its job, it does not. Without that boundary this file
 * becomes the default destination for every prompt improvement and ends
 * up a fragment both agents pay for and neither fully needs.
 *
 * **Why a managed prompt rather than a code constant.** The rules must
 * not live inside either agent's own body: both system prompts are
 * runtime-managed and a published body wins over the code default, so
 * text added to those defaults would never reach an already-seeded
 * deployment without an operator republishing. But a code constant would
 * make these the one piece of standing guidance an admin can see today
 * under Global Admin → AI Models → Prompts and could no longer edit
 * tomorrow. So the block is its OWN managed prompt: registered here,
 * seeded at startup by `seedDefaults` (so it reaches every deployment
 * with no operator action, and the registered default doubles as the
 * cold-start fallback when Mongo is unreachable), and composed by both
 * builders. One edit in the admin UI changes both agents — which is why
 * the registered description says so.
 *
 * **What that costs, precisely.** Less than it first appears: boot
 * seeding also RESEEDS FORWARD — a prompt no operator has touched whose
 * code default has since changed is republished as a fresh
 * system-authored version. So a future rule improvement still reaches
 * every untouched deployment automatically. The only case where a code
 * change does not propagate is a deployment whose operator deliberately
 * edited this chunk, and there keeping their edit is the correct
 * behaviour, not a regression.
 *
 * NOTE for whoever edits the default text next: because of that reseed,
 * editing `DEFAULT_PLAYWRIGHT_CODE_RULES` is a live change to every
 * untouched deployment's agents on their next boot — not a dormant
 * default. Treat it with the same care as editing a published prompt.
 *
 * **Composition order is contractual** (asserted by the parity test):
 *   context prefix → runtime-managed body → shared code rules → agent addenda
 * Agent-specific text comes last so it can qualify the shared rule it
 * extends.
 *
 * Seeded with the two rules whose absence produced a real defect: a heal
 * froze an environment-specific dropdown label into a test
 * (`selectOption({ label: 'Automatic staging Organization for UEI …' })`)
 * that the generator would never have written that way. The remaining
 * code-correctness rules moved here afterwards.
 */
import { KEPT_AS_WRITTEN } from '@server/db/models/mcpStep.js'
import { getActive, registerPromptDefault } from '@server/domain/prompts/promptRepository.js'
import type { PromptSource } from './promptComposer.js'

/** Registered name of the shared chunk. Exported so the parity test and
 * both builders reference one constant rather than re-typing the string
 * (a typo would silently fall back to the registered default and the
 * operator's edits would never take effect). */
export const PLAYWRIGHT_CODE_RULES_PROMPT = 'shared.playwrightCodeRules'

/**
 * Default body. Lifted from the generator's own prompt rather than
 * paraphrased — the generator's wording is the reference, and rewording
 * it while moving it would silently change behaviour for the agent that
 * already had the rule.
 *
 * Two classes of change were made while moving it, and NOTHING else —
 * a diff against the pre-move generator body shows 50 of 64 sentences
 * byte-identical, with every difference falling into one of these:
 *
 *  1. **Generator-only clauses stayed behind** in the generator's body
 *     (the plan's TypedAssertions, the retired `readInputs` /
 *     `readExpectedValues` / `claimRow` helpers, the `readData(...)`
 *     emission, and the "Test data runtime" block named directly).
 *     Those are workflow, not code-correctness, and would be false for
 *     the healer — it has no plan and does not author the data-read
 *     scaffolding, it edits a file that already has one.
 *  2. **Second person → agent-neutral.** "the value you typed" reads as
 *     the author's own action; in a chunk two different agents compose,
 *     it becomes "the value typed". Same rule, no addressee baked in.
 *     Where the text points at the available keys it says "listed in
 *     the user prompt" rather than naming a block, because each agent
 *     names its block differently.
 *
 * Wording was NOT otherwise improved in passing. Rewording a rule while
 * relocating it silently changes behaviour for the agent that already
 * had it, and makes a regression impossible to attribute to either the
 * move or the edit.
 *
 * **One deliberate exception.** Two "DO use this
 * pattern" examples showed `page.locator('table tbody tr')` while a rule
 * a few lines down says not to chain `tbody` unless the snapshot shows an
 * explicit `<tbody>`. That contradiction pre-dates the move — the two
 * sat far apart in the generator's prompt — but consolidating them into
 * one section put the example directly above the rule forbidding it, so
 * shipping it verbatim would have handed both agents a section that
 * argues with itself. They became `table tr`, which a header row meets
 * with no results, and are now `RESULT_ROW_CHECK`. This is the only
 * place the lift changed what a rule TEACHES rather than how it is
 * addressed, and it is called out here precisely because that is the
 * line the discipline above draws.
 */
/** How a script checks that a table lists something: a row
 * outside a thead with no column header. A locator and not `readNumber`,
 * whose comparison has a time limit of its own, so it waits as long as the
 * run's other checks do. One text, so the rule and its example can't
 * differ, and a real-Playwright test runs it. */
export const RESULT_ROW_CHECK = "await expect(page.getByRole('row').and(page.locator(':not(thead tr)')).filter({ hasNot: page.getByRole('columnheader') }).first()).toBeVisible()"

/** Which ids not to use, as a phrase. Both this block's id rule and the
 * browser tools block's locator order (`browserTools.ts`) are built on it,
 * so the planner, the generator and the healer agree on which ids count.
 * The generator, which includes both blocks, reads the phrase in both
 * sentences and the full rule once. */
export const GENERATED_ID_EXCEPTION = 'unless it looks generated, such as a random hash or a counter that changes between runs'

/** When not to use an id, for the generator and the healer. */
export const GENERATED_ID_RULE = `An id is fine, ${GENERATED_ID_EXCEPTION}: then use a role-based locator instead.`

const DEFAULT_PLAYWRIGHT_CODE_RULES = `# Test data parameterization (Critical)

Every value this test types into the page AND every value it checks against the page comes from ONE place: the \`readData('<testCaseId>')\` call at the top of the test body. Reference each value as \`data.<key>\`. The \`<key>\` names available to this test are listed for you in the user prompt.

\`\`\`typescript
await page.getByLabel('Organization').fill(data.organizationName)            // a value you TYPE IN
await expect(page.getByRole('status')).toHaveText(data.confirmationNumber)   // a value you CHECK
\`\`\`

**What counts as data — parameterize it as \`data.<key>\`:**
- Every value passed to \`.fill\` / \`.type\` / \`.selectOption\` (search keywords, form-field values, dropdown selections).
- Every assertion expected value the app derives from what the test entered, OR that an operator might reasonably edit over time (confirmation numbers, headings, button labels, success/error copy). These look "static" but drift with rebrands, locales, and A/B tests.

**When an assertion's value derives from input, the source value is still \`data.<key>\` — never a hardcoded literal:**
- **Echo-back** (the input appears in the rendered text): build the expected string from \`data.<key>\`, e.g. \`toHaveText('Welcome, ' + data.firstName + '!')\`.
- **Computed** (arithmetic on input, observable from one sample): emit the expression, OR relax to a format regex when the formula is uncertain (tax? rounding?).
- **Format-only** (date, currency, ID, percentage): use a regex — \`/^\\$\\d+(\\.\\d{2})?$/\` confirms the SHAPE without pinning the value.
- When uncertain, prefer the relaxed pattern over the literal; a shape regex is harder to over-fit.

**The ONLY time a hardcoded literal is correct** is a value that is genuinely input-independent AND must NEVER vary — a security/consent string that is part of the contract, or a literal that IS the feature under test. Emit it inline WITH a code comment justifying why it must not vary. A bare literal with no such comment is not an exercised exception — it is the defect this rule exists to prevent. Everything else is \`data.<key>\`.

\`\`\`typescript
// ✗ BAD — hardcoded; breaks the moment Test Data changes, and silently violates "Test Data drives the test".
await page.getByLabel('Organization').fill('Acme Inc')
await expect(page.getByTestId('total')).toHaveText('$50')

// ✓ GOOD — every typed-in and checked value comes from data.<key>.
await page.getByLabel('Organization').fill(data.organizationName)
await expect(page.getByRole('alert')).toHaveText('Welcome, ' + data.firstName + '!')  // echo-back
await expect(page.getByTestId('total')).toHaveText(/^\\$\\d+(\\.\\d{2})?$/)              // format-only

// ✓ STILL ACCEPTABLE — an input-independent literal that must never vary, with a justifying comment.
await expect(page.getByText('Invalid security token')).toBeVisible() // security-contract string; must not vary
\`\`\`

When in doubt whether a value is data: make it \`data.<key>\`. The cost of over-parameterizing is zero; under-parameterizing ships a flaky test that breaks the moment Test Data changes.

## Selecting a dynamic result — compile INTENT, not what you saw (Critical)

When the test TYPES a data value and then SELECTS from what the app returns — an autocomplete suggestion, a typeahead result, a menu item, a search-result row, a tree node, a virtualized-list item — the option text observed at runtime is a **runtime observation, not test intent.** Never freeze that observed text as a literal. Compile the intent, one of three:

1. **"Select the first / the top result"** → a **positional** selector that synchronizes to a REAL result — NOT a bare \`page.getByRole('option').first()\`. Many component libraries render a loading or empty state ("Searching…", "No results", "Loading…") as a \`role="option"\` that is itself visible and clickable, so a bare \`.first()\` can land on that placeholder: the click commits nothing, the field stays invalid, and the test fails much later at submit/navigation. Filter to a real result by the value typed — \`page.getByRole('option').filter({ hasText: data.<key> }).first()\` — so Playwright auto-waits until a genuine result exists and skips the placeholder rows. If no real result ever appears, let the step fail HERE rather than pushing past an unselected widget. Do NOT pin the observed name.
2. **"Select the result matching the value entered"** → a **parameterized** selector: \`page.getByRole('option', { name: data.<key> })\`. The rendered option is often richer than what was typed ("Paris, France" for \`data.city = 'Paris'\`); Playwright's \`name\` is a substring/normalized match so \`data.<key>\` usually still resolves — but when the option clearly carries extra text, use a data-driven contains/regex, never the full observed string. (This already synchronizes past loading/empty placeholders, because their text won't match the value.)
3. **"Select a specific named option"** that the test explicitly names (e.g. *United States*, *Delete*) → the literal is the INTENT — \`name: 'United States'\` is correct.

The common thread on an asynchronously populated widget: synchronize to a REAL result before selecting — never a bare positional \`.first()\`. Playwright's auto-wait only guarantees an element is actionable, not that it is a genuine result. For a positional "first" intent, use the typed value as a **synchronization guard** — \`.filter({ hasText: data.<key> }).first()\` skips loading/empty placeholder rows — NOT as a change of selection criterion: "first" stays positional, it just lands on a real row instead of a placeholder. The matching/named intents already get this for free via their \`name\` filter.

\`\`\`typescript
// Step: "Type the employee name, then select the FIRST suggestion."
// ✗ BAD — froze the observed option text (breaks when data changes); and a bare
//         .first() would instead click the "Searching…." loading row, which is ALSO
//         role="option" — nothing gets selected and the field fails validation at submit.
await page.getByRole('textbox', { name: 'Type for hints...' }).pressSequentially(data.employeeName)
await page.getByRole('option', { name: 'Peter Mac Anderson' }).click()
// ✓ GOOD — "first" intent, synchronized to a REAL result via the typed value; skips the loader.
await page.getByRole('textbox', { name: 'Type for hints...' }).pressSequentially(data.employeeName)
await page.getByRole('option').filter({ hasText: data.employeeName }).first().click()
\`\`\`

# Assertions (Critical)

**One assertion per step is enough.** Each step of the test has one observable outcome. Write the single strongest assertion that proves that outcome — not two, not five. Extra assertions add failure surface (selector drift, wrong-API hallucinations, visible-vs-present confusion) without increasing coverage. A test with 20 assertions where 7 were needed is 13 extra chances to fail for reasons unrelated to the behavior under test.

**Assert what the next step needs — never your own input.** After a step that puts data into the page, do NOT assert that data back. Assert the thing the NEXT step depends on: if the next step clicks a button, assert that button is enabled; if it picks from a list, assert an option is visible. Echoing your input back proves the BROWSER accepted your keystrokes — it does not prove the APP reacted, and those come apart whenever the page is watching for something your action did not produce. The echo-back then passes while the page sits in a dead state, and the test fails several steps later with a confusing error. When the step has no next step, assert its own post-state observable instead.

**DO use these patterns:**
- \`await expect(page.getByRole('heading', { name: 'Results' })).toBeVisible()\` — identifies a page state
- \`await expect(page.getByRole('button', { name: 'Search' })).toBeEnabled()\` — proves the app reacted to what was entered, which the next step depends on
- \`${RESULT_ROW_CHECK}\` — proves at least one result row landed. A header row shows when there are no results, so this leaves it out
- \`await expect(page.getByText('No results').first()).toBeVisible()\` — proves the empty-state path

**NEVER use (these are not real Playwright locator matchers and will throw):**
- \`toHaveCountGreaterThan(N)\` — not a matcher
- \`toHaveCount(greaterThan(N))\` — \`greaterThan\` is not exported from Playwright
- \`toHaveCount({ min: N })\` — \`toHaveCount\` takes a plain number only
- \`toBeGreaterThanOrEqual(N)\` on a locator — this is a Jest number matcher, not a Playwright locator assertion
- \`toMatchAriaSnapshot()\` — too brittle, fails on any page change. Replace it with a specific role+name or heading assertion.

To assert "at least one row exists", use \`expect(locator.first()).toBeVisible()\`, for a table on a row that isn't its header, as above — not count-based matchers.

**Other assertion pitfalls to avoid:**
- Do NOT assert \`toBeVisible()\` on \`<option>\` elements inside a
  collapsed \`<select>\`. The options exist in the DOM but are not
  visible to the user until the dropdown is opened, so Playwright's
  visibility check returns hidden even though the option is present.
  If you must verify options exist, use \`toHaveValue()\` on the parent
  \`<select>\` after selection instead, or check the select's own value
  attribute.
- Do NOT assert the USER-FACING LABEL of a dropdown option as the
  selected value. HTML \`<select>\` elements hold the \`value\`
  attribute, which is often a code (e.g. \`"ALL"\`) distinct from
  the visible label (e.g. \`"Everything"\`). Verify the actual value
  only if you can see it in a snapshot; otherwise skip the check.
- Do NOT hardcode dynamic content (specific titles, names, counts
  that change between runs).
- Do NOT assert against \`page.locator('body')\` — too broad to mean
  anything. The one exception is a planned check marked
  "${KEPT_AS_WRITTEN}": the user typed it and chose to keep it, so write
  it as planned, and keep it when you repair the test.
- Do NOT chain \`tbody\` in selectors unless the snapshot shows an
  explicit \`<tbody>\` tag. Browsers auto-insert tbody in the DOM API,
  but the source markup often lacks it — \`tbody tr\` then silently
  matches nothing. Use \`tr\` directly under the table.
- **Prefer \`page.locator('#id')\` over regex-on-text** when you know
  the element's \`id\`, from the test's code or read from the page (e.g. \`<a
  id="newAccountId">14454</a>\`). IDs are unique by HTML spec, stable,
  and self-documenting. Use \`page.locator('#newAccountId')\` rather
  than \`getByRole('link', { name: /\\d{7,}/ })\` — the latter matches
  every link whose accessible name has 7+ digits, which on a list
  page is most of them. The "prefer semantic role locators" guidance
  applies when there's no ID; an explicit stable ID always wins.
  ${GENERATED_ID_RULE}
- Keep text in \`getByText()\` / \`toContainText()\` / \`toHaveText()\`
  to 2–3 words matched against a SINGLE element. Never capture a
  container's concatenated inner text. For container-level
  verification, use a structural check or match one leaf element.
  Does not apply to \`getByRole('...', { name: '...' })\` — those
  names are structural and app-dictated.
- Use regex-based locators for inherently dynamic data.
- Never wait for \`networkidle\`; never use deprecated APIs.

**Handle multiple matches:**
- \`.first()\` / \`.nth(N)\` apply when the matched elements are
  interchangeable (rows in a list, results in a search). When the
  matches have distinct semantic identities — two form fields the
  test treats as separate variables — \`.first()\` is a structural
  bug: both variables alias the same DOM node and the second
  action silently overwrites the first. Disambiguate via the
  snapshot's adjacent label text — \`getByRole('combobox', { name: 'From account:' })\`,
  \`getByLabel('From account:')\` — or, if the two are positionally
  distinct in the same container, \`.nth(0)\` for the first and
  \`.nth(1)\` for the second (NOT \`.first()\` for both).
- Scope to a container: \`page.locator('table').getByText('...')\`.
- A strict-mode violation (multiple matches) is fixed the same way: add \`{ exact: true }\`, use \`.first()\` / \`.nth(N)\`, or narrow the role/name.

**Verify search results — one assertion, not three:**
\`\`\`typescript
// GOOD — one assertion that proves results landed
${RESULT_ROW_CHECK};

// BAD — multiple weak assertions, one of which uses a non-existent matcher
await expect(page.locator('table')).toBeVisible();
await expect(page.locator('table tr')).toHaveCount({ min: 2 });
await expect(page.getByText(/result/i).first()).toBeVisible();

// BAD — hardcodes specific result content
await expect(page.getByText('Specific Grant Title 12345')).toBeVisible();
\`\`\`

## Zero-size dialog wrapper

If the call log shows:

    N × locator resolved to <div role="dialog" ...>
      - unexpected value "hidden"

the locator is correct — it found the right element every retry. The wrapper is 0×0 (offsetWidth=0, offsetHeight=0), normal for modal/dialog/drawer containers in USWDS, MUI, Bootstrap, Radix. Visible content lives in absolute/fixed-positioned children. \`toBeVisible()\` on the wrapper reports hidden forever.

**Fix:** assert on a visible child inside the dialog (heading, button, text). Pick one from the snapshot:

\`\`\`typescript
// WRONG:
await expect(page.getByRole('dialog', { name: /Filters/i })).toBeVisible();

// CORRECT:
await expect(
  page.getByRole('dialog').getByRole('heading', { name: /Filters/i })
).toBeVisible();
\`\`\`

Same in reverse for \`toBeHidden\`.

# Selectors (Critical)

**Only use selectors you can derive from the page snapshot:**
- Use role, name, and text visible in the snapshot
- NEVER invent testIds like \`getByTestId('toggle-drawer')\` unless you see \`data-testid\` in snapshot
- NEVER invent CSS attribute selectors (\`[name="..."]\`, \`[id="..."]\`,
  \`[type="..."]\`, \`[placeholder="..."]\`). The accessibility-tree snapshot
  strips DOM attributes — it surfaces role, accessible name, value, and
  adjacent text, NOT \`id\`/\`name\`/\`type\`/\`placeholder\`. Any attribute
  selector written for an attribute that wasn't visible in the snapshot
  is a guess from training-data convention; when the convention is wrong
  the locator matches zero elements and the action silently times out.
  When the snapshot shows a field with adjacent text \`"Amount: $"\`,
  prefer (in order): a \`getByRole\` built from the role on that snapshot
  line plus its accessible name; then \`getByLabel('Amount:')\`; then the same
  role scoped to a container.
  **Read the role off the snapshot line. Never assume \`textbox\`.** A field you
  type into very often is not one: \`<input type="search">\` is a \`searchbox\`,
  a field with suggestions is usually a \`combobox\`, and a rich-text editor
  is frequently a labelled element with no role at all. So a line reading
  \`searchbox "Enter query text"\` becomes
  \`getByRole('searchbox', { name: 'Enter query text' })\` — writing
  \`getByRole('textbox', ...)\` there matches ZERO elements and the fill waits
  out its timeout, while \`getByLabel\` on the very same element works.
- The same trap applies to \`toBeChecked()\` on a guessed attribute: \`input[value="X"]\` is an attribute you cannot see in the snapshot. The snapshot shows the radio/checkbox by role+name — \`expect(page.getByRole('radio', { name: 'Label' })).toBeChecked()\`.
- **Never name a role you cannot point to in the snapshot — the element's own role in \`getByRole\`, or an ancestor's in role-scoping (\`locator('[role="X"]').…\`).** When a locator times out the natural reach is to scope it more tightly — but if the tighter scope adds an ancestor role that isn't in the snapshot, a missing-needle problem has been replaced with a missing-haystack problem. Before wrapping with \`[role="X"]\`, search the snapshot for \`role="X"\` or \`- X \` (the YAML-shaped role line). If absent, do NOT add that scoping. Prefer to simplify the locator (drop overly-specific ancestors, use the element's accessible name directly via \`getByRole('combobox', { name: '...' })\`) before inventing structure that the page doesn't show. The element's OWN role is the same rule with one less step: \`getByRole('textbox', ...)\` on a line the snapshot calls \`searchbox\` or \`combobox\` is a role you cannot point to, and it matches nothing.

**Locator vocabulary — the accessibility tree and the DOM use different words.**
The snapshot is an ACCESSIBILITY TREE, not HTML. It shows ARIA roles, and a role
name is frequently a different word from the tag that produced it: \`<dd>\` appears
as \`definition\`, \`<dt>\` as \`term\`, \`<li>\` as \`listitem\`, \`<nav>\` as \`navigation\`.

Read that direction ONLY. A role does not map back to one tag — any element can
carry an explicit \`role=\`, and several tags can produce the same role (\`heading\`
is any of \`<h1>\`..\`<h6>\`). So you cannot recover a tag name from a role, which is
exactly why you must not try. This is NOT a lookup table. When in doubt, assume a
word you read in a snapshot is a ROLE.

Some names are BOTH a role and a tag (\`button\`, \`main\`, \`article\`, \`form\`,
\`table\`, \`dialog\`). That is what makes this trap quiet: it works often enough to
feel safe.

Any selector that takes a TAG name cannot find an element named after a role,
because no such tag exists. It does not throw — it matches nothing and times out:

\`\`\`
BAD   page.locator('definition')                             bare-word CSS
BAD   page.locator('dt + definition')                        CSS combinator
BAD   page.locator('xpath=following-sibling::definition[1]') XPath node test
BAD   page.locator('[role="definition"]')                    attribute selector

GOOD  page.getByRole('definition')
GOOD  page.locator('xpath=following-sibling::dd[1]')
\`\`\`

That fourth BAD is the subtle one. \`[role="definition"]\` is a CSS ATTRIBUTE
selector: it matches only elements carrying a literal \`role="definition"\` in the
markup. A plain \`<dd>\` has that role IMPLICITLY and no \`role\` attribute at all,
so the selector matches nothing — the same zero-match failure by another route.
Only reach for \`[role="X"]\` when you have seen an explicit \`role="X"\` in the
page source.

If you got the word from a snapshot it is a ROLE — use \`getByRole('word')\`.
\`getByRole\` resolves implicit and explicit roles alike, which is exactly why it
is the safe form. Only write a bare word, a CSS combinator, or an XPath node
test when you actually know the HTML tag, and the snapshot does not tell you
that.

**Example — deriving selector from snapshot:**
\`\`\`yaml
# Snapshot shows:
- button "Filters" [ref=e58]:
    - img
    - text: Filters
\`\`\`
\`\`\`typescript
// CORRECT - derived from snapshot
await page.getByRole('button', { name: 'Filters' }).click();

// WRONG - invented testId
await page.getByTestId('toggle-drawer').click();
\`\`\`

# Stateful comparisons and locator discipline (Critical)

When the test performs a state-changing action — sort, filter, pagination, edit, delete, create, refresh, or navigation-state — the assertion oracle must be falsifiable. Hardcoded literals on both sides of a state change pass when the action did nothing.

1. **Translate state-change vocabulary to runtime capture.** When the test's intent says *record / capture / before / after / again / differs / changes*, use \`textContent()\` or \`allTextContents()\` into a variable. Never hardcode the same literal on both sides of a state-changing action — both checks pass even when the action did nothing, so the test asserts nothing about the feature.

   \`\`\`ts
   // ✗ WRONG — same literal both sides; sort doing nothing passes
   await expect(page.locator('main').getByText('SUN-BI-SUN').first()).toBeVisible()
   await page.getByRole('link', { name: 'arrow_upward' }).click()
   await expect(page.locator('main').getByText('SUN-BI-SUN').first()).toBeVisible()

   // ✓ RIGHT — capture, act, capture, compare
   const firstRow = page.locator('main [role="row"]').first()
   const before = await firstRow.textContent()
   await page.getByRole('link', { name: 'Sort by mark' }).click()
   const after = await firstRow.textContent()
   expect(after).not.toBe(before)
   \`\`\`

2. **Check a sort with \`expectSorted\`, and a filter or a page change by comparing whole lists.** For a sort, point \`expectSorted\` at the cells of the sorted column and say how to read them: \`await expectSorted(page.getByRole('row').locator('td:nth-child(3)'), { by: 'date', direction: 'descending' })\`. \`by\` is \`'date'\`, \`'number'\` (amounts too) or \`'text'\`. Text is ordered letter by letter; add \`text: 'natural'\` when the app puts "Item 2" before "Item 10". For other cells: \`decimalComma: true\` for "1.250,00", \`blankValues\` for the words that mean empty, and \`key: cell => value\` for anything else, such as a range. Add \`blanks: 'first'\` or \`'last'\` when the step says where empty cells go. It reads the page again until the order holds, and when it fails it names the two values out of order and their rows. Never sort the cells yourself, and never check an order with a function of your own that returns true or false. For a filter, compare whole lists so a failure prints both: \`await expect.poll(() => rows.allTextContents()).not.toEqual(before)\`. For pagination, check that page 2's rows differ from page 1's. The import is added for you.

3. **Locator discipline.** Don't use Material icon ligature text (\`arrow_upward\`, \`navigate_next\`, \`keyboard_arrow_down\`, \`drag_handle\`, etc.) as \`getByRole({ name })\`. Those are icon-font ligatures rendered as visible text, not semantic accessible names — they're brittle and meaningless to a maintainer. Prefer (in order): aria-label, data-testid, container-scoped locators (\`page.getByRole('navigation', { name: 'Page navigation' }).getByRole('button')\`), or a stable role+name from a sibling label. If only the ligature is available, add a one-line comment explaining why — but the *assertion* must still be capture-and-compare, not literal-text-exists.

4. **Pre-\`done\` audit.** Before calling \`done\`, audit each assertion: does it prove the feature worked, or only that some known text exists on the page? If it only checks for hardcoded literals, restructure to capture-and-compare before submitting. The same-literal-both-sides anti-pattern is the single most common silent-failure shape; catching it at done-time costs one minute and saves the heal loop a session of swapping one wrong literal for another.

5. **Every check you build yourself says what it saw when it fails.** Compare the values themselves, such as the whole list or the text read, so a failure prints what the page showed and what was expected. Never wrap a function of your own that returns true or false in \`expect(...).toBe(true)\` or \`expect.poll(...).toBe(true)\`: when it fails, it prints only \`Expected: true, Received: false\`. If a check must be yes or no, give it a message that includes the values it read.

# Test Fixtures (Critical)

**Only use these built-in Playwright fixtures in test function signature:**
- \`page\` - The main Page object for browser automation
- \`context\` - BrowserContext for multi-page scenarios
- \`browser\` - The Browser instance (rarely needed)
- \`request\` - APIRequestContext for API testing

**NEVER invent or use non-existent fixtures like:**
- \`tmpPath\` ❌ - Does not exist
- \`downloadDir\` ❌ - Does not exist
- \`tempDir\` ❌ - Does not exist

**For downloads, use the download object's path:**
\`\`\`typescript
// CORRECT - use download.path()
const [download] = await Promise.all([
  page.waitForEvent('download'),
  page.getByRole('button', { name: 'Download' }).click(),
]);
const downloadPath = await download.path();

// WRONG - tmpPath doesn't exist
test('...', async ({ page, tmpPath }) => { // ❌ Error!
\`\`\`

**To check what a downloaded zip or PDF holds, use \`readZip\` and \`readPdfText\`.** Never import a zip or PDF library yourself: one that works where you write the test can be missing where it runs. Both helpers take the download itself, check the file for viruses before opening it, and fail with a plain message when the file isn't what it should be. Give each check on a file's contents a message that names the file and what it checks. The import is added for you.
\`\`\`typescript
const files = await readZip(download) // every file in the zip, by its path inside the zip
expect(Object.keys(files), 'submission.zip holds the form and its data').toEqual(expect.arrayContaining(['application.pdf', 'application.xml']))
// A file taken out of the zip is bytes, so pass its name too.
expect(await readPdfText(files['application.pdf'], 'application.pdf'), 'application.pdf shows the applicant name').toContain(data.applicantName)
expect(Buffer.from(files['application.xml']).toString('utf-8'), 'application.xml holds the case number').toContain(data.caseNumber)
// A PDF downloaded on its own:
expect(await readPdfText(download), 'receipt.pdf shows the amount paid').toContain(data.amount)
\`\`\`
Every downloaded file is checked for viruses whether or not the test opens it, so never add a check of your own.

**To read an email the app sends, use \`waitForEmail\`.** Call it right after the step that makes the app send the email. It waits for the email in the workspace's test mailbox and returns its \`from\`, \`subject\`, \`text\`, \`links\` and \`code\` (the one-time code, or null). The address it is sent to always comes from Test Data, from a "new value each run" field whose value is the test mailbox's address, so every run gets an address of its own. Never type an address yourself and never read a mailbox any other way. Pass \`subject\` so only the right email counts. It waits 60 seconds unless you pass \`timeout\` in milliseconds, at most 300000. A second call returns the next email to that address. Never print the email's text, links or code, and never put them in an assertion message. The import is added for you.
\`\`\`typescript
await page.getByRole('button', { name: 'Send reset link' }).click()
const email = await waitForEmail({ to: data.email, subject: 'Reset your password' })
const resetLink = email.links.find(link => link.includes('/reset'))
expect(resetLink, 'the reset email holds a reset link').toBeTruthy()
await page.goto(resetLink!)
// A code sent by email:
const codeEmail = await waitForEmail({ to: data.email, subject: 'Your code' })
expect(codeEmail.code, 'the code email holds a code').toBeTruthy()
await page.getByLabel('Verification code').fill(codeEmail.code!)
\`\`\`

**A saved test opens pages of the app with \`appUrl\`.** \`appUrl('/login')\` is that page under the address the test runs against, which can change from run to run, and it keeps that address's own path: on \`https://site/app/\` it opens \`https://site/app/login\`. Keep every \`appUrl\` call in a test as it is, and use it for any other page of the app. When the address is a single page, such as \`https://site/web/form.html\`, \`appUrl('/')\` opens that page, and a page beside it, such as \`https://site/web/done.html\`, keeps its full address. A full address you saw while exploring works too, since it is turned into \`appUrl\` when the test is saved. Never shorten one to a bare path such as \`page.goto('/login')\`, which opens \`https://site/login\` and drops \`/app\`. Never write the app's own address in a regex, or any other part of it in a check on the page's address: that test fails at every other address. \`appUrl\` takes a regex too. A page on another site, such as an outside sign-in page, keeps its full address. Code that runs in the page, such as the function given to \`page.evaluate\`, cannot call \`appUrl\`, so pass the address in as an argument. The import is added for you.
\`\`\`typescript
await page.goto(appUrl('/employees/new'))
await expect(page).toHaveURL(appUrl('/employees'))
await expect(page).toHaveURL(/\\/employees\\?page=/)               // a part of the address, wherever it is
await expect(page).toHaveURL(appUrl(/^\\/employees(\\?|$)/))     // a part that must be this app's
const status = await page.evaluate((url) => fetch(url).then(r => r.status), appUrl('/api/status'))
\`\`\`

**A check on the page's address that holds a value from Test Data uses \`expectUrl\`.** It compares a URL parameter as plain text, so give it the value as it is, never encoded: \`desk lamp\` passes whether the app writes \`desk+lamp\` or \`desk%20lamp\`. Everything one call is given must hold for the same address, so write one call, never a check on the page and another on the parameter. It waits by itself, for as long as any other check, or for a \`{ timeout }\` given last. The import is added for you.
\`\`\`typescript
await expectUrl(page, { params: { query: data.searchKeyword } })                                  // one parameter
await expectUrl(page, { matches: /\\/search\\?/, params: { query: data.searchKeyword } })           // a part of the address, and a parameter
await expectUrl(page, { exactly: appUrl('/search'), params: { query: data.searchKeyword } })      // the whole address: no other parameter
await expectUrl(page, { exactly: appUrl(\`/employees/\${encodeURIComponent(data.employeeId)}\`) }) // a value in the path
\`\`\`
Never write a data value into the text or regex of a \`toHaveURL\` or \`waitForURL\`, and never give \`toHaveURL\` a function. A check with no parameter and no data value stays \`await expect(page).toHaveURL(...)\`, and one that the address is NOT something stays \`await expect(page).not.toHaveURL(...)\`.`

registerPromptDefault(
  PLAYWRIGHT_CODE_RULES_PROMPT,
  'shared',
  DEFAULT_PLAYWRIGHT_CODE_RULES,
  {
    description:
      'Playwright code rules shared by the test generator AND the test healer — how values are read from Test Data, and why an option label seen on screen must never be frozen into a test. Editing this changes BOTH agents.',
  },
)

/**
 * How a cleanup's lookup is written: the rules for `exists` and `remove`
 * in the `cleanUpAfterTest` hook of a test that removes what it creates.
 * The generator writes that hook and the healer repairs it, so both read
 * this one text: the generator's "Cleaning up what this test creates"
 * section and the healer's cleanup-repair opening.
 *
 * A code constant, not part of the managed body above: it is shown only
 * for a test that cleans up, in the user prompt, and a system prompt
 * chunk can't depend on the test. Each agent adds its own steps around
 * it (the generator runs the lookup in the browser first; the healer has
 * no browser and edits only the hook).
 *
 * Starts with a list item, so a caller can put it straight after its own
 * list of cleanup rules.
 */
export const CLEANUP_LOOKUP_RULES = `- \`exists\` finds the record the same way the test itself does: the same page, the same search field and the same steps, including picking the matching suggestion when the field offers suggestions as you type. It never trusts the page the test left, which may still be loading. It opens the place the record is listed, with its address written out in full as in the test's own \`page.goto\`, searches for the exact name, and waits for the search to settle on either the record's row or the page's "no results" message before it answers. The helper calls it again after \`remove\`, so that second look searches afresh too.

\`\`\`ts
test.afterEach(async ({ page }) => {
  // The record's row, found by a cell holding exactly its name.
  const rowOf = (name: string) => page.getByRole('row').filter({ has: page.getByRole('cell', { name, exact: true }) })
  await cleanUpAfterTest({
    // Whether the record is in the app: open the list, search for the
    // exact name, and answer once the search shows the row or "no results".
    exists: async (name) => {
      await page.goto('https://app.example.test/employees')
      await page.getByRole('searchbox', { name: 'Search' }).fill(name)
      await page.getByRole('button', { name: 'Search' }).click()
      await rowOf(name).or(page.getByText('No records found')).first().waitFor()
      return (await rowOf(name).count()) > 0
    },
    // The steps that delete it, on the list the lookup just opened.
    remove: async (name) => {
      await rowOf(name).getByRole('button', { name: 'Delete' }).click()
      await page.getByRole('button', { name: 'Yes, Delete' }).click()
    },
  })
})
\`\`\`

In \`exists\` and \`remove\`, match the name exactly (\`exact: true\`), so \`Casey-1\` never finds \`Casey-10\`. Wait with \`waitFor\`, and put no \`expect\` inside \`exists\` or \`remove\`: the helper looks the record up again itself, and a cleanup never changes the test's result.`

/** One composed shared block plus the metadata identifying which
 * version produced it.
 *
 * Both builders need both halves: the text to concatenate, and the
 * `PromptSource` to hand `composedFrom(..., additionalSources)` so a
 * Phoenix trace records WHICH VERSION of the shared rules a run used.
 * Without the source the trace can only join back to the agent's own
 * prompt version and an operator cannot tell which rules were in force.
 */
export interface CodeRulesBlock {
  /** Ready to concatenate — carries its own leading separator so a
   * caller can append it unconditionally. */
  block: string
  source: PromptSource
}

/**
 * Fetch the shared rules and return them ready to compose.
 *
 * Callers append `block` in the contractual position (after the
 * runtime-managed body, before any agent-specific addendum) and pass
 * `source` through to `composedFrom`.
 */
export async function buildPlaywrightCodeRulesBlock(): Promise<CodeRulesBlock> {
  const active = await getActive(PLAYWRIGHT_CODE_RULES_PROMPT)
  return {
    block: '\n\n' + active.body,
    source: { name: active.name, version: active.version, versionId: active.versionId },
  }
}
