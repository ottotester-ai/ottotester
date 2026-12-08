# Agent instructions

The engineering rules for this codebase, for every agent and every contributor. Setting up a machine and the local dev and test loop are in `CONTRIBUTING.md`.

Each rule is written here once and nowhere else. Two copies of the same conventions drift, and drift between two copies of one behavior is the most common defect class in this codebase — it has produced a curated sign-in helper that demanded a code its sibling treated as optional, two lookups for one identity that disagreed by run type, and a shared helper copied into two provider templates that then diverged. Do not start another pair.

## Project overview

OttoTester is an AI tester for web applications: its agents plan tests, write them as Playwright code, run them, and fix them when the application changes. This repo is its engine: the server (`apps/server`), the web app (`apps/frontend`) and the help docs (`apps/docs`), with shared packages under `packages/`.

### Project layering

`apps/server/src/` is structured as three layers:

- **`domain/`** — entities and their persistence. Each entity gets a module owning its repository, cascade hooks, validation, and lifecycle. Some are umbrellas with sub-modules inside, such as `orgs/`, `workspaces/` and `slack/`.
- **`application/`** — orchestration, agent runners, pipeline phases, use cases. `bi/` holds agent and run analytics only, and `testReporting/` holds how well an application is tested; see below.
- **`infrastructure/`** — cross-cutting services.

The folders themselves are the list of modules. Look there before adding one; this file does not keep a copy, because a copy here went out of date.

`routes/`, `db/`, and `types/` stay at top level.

#### `application/bi/` vs `application/testReporting/` — the question decides

**`application/bi/` is admin analytics about how the agents and runs perform, and nothing else.** Test reporting, coverage included, never goes there.

The two modules are easy to mix up because both "report numbers", and coverage was misplaced in `bi/` for months. Decide by the question the number answers:

- **`application/testReporting/`** answers "how well is this application or variant tested?". That means run results, trends, triage and comparisons, and also **coverage**: the coverage calculations, the coverage route's logic and the coverage trend readers live in `testReporting/coverage/`.
- **`application/bi/`** answers "how well and how cheaply are the agents working?": cost, model usage, pricing, agent quality scores and run drill-downs. Its readers are admins: superadmin screens and evaluation tools today. If a workspace admin's own view ships, it adds a second route, and the code stays the same.

The test: if the number says how well an application or variant is tested (pass rates, flaky tests, coverage), it belongs in `testReporting/`, even when it reads data stored in the analytics database. Where the data is stored does not decide where the code goes. The coverage trend snapshots are still saved in the analytics database, but the code that writes and reads them is in `testReporting/coverage/`. The word "coverage" alone is not a signal either: `bi/pricingCoverage.ts` checks whether every model in use has a price, which is admin analytics and stays in `bi/`.

Before adding a calculation to `bi/`, check that it describes the agents, not the application under test. If it describes the application, put it in `testReporting/` from the start.

#### `routes/admin/` — trust-boundary grouping (not "admin UI stuff")

`apps/server/src/routes/admin/` is a deliberate exception to the entity-flat convention the rest of `routes/` follows (e.g. `routes/orgs.ts`, `routes/testCases.ts`). It groups routes by **trust boundary**: every file under `admin/` mounts `requireSession` followed by a superadmin gate — `requireSuperadmin` for ordinary admin routes (logs the access), or `requireSuperadminWithoutAccessLog` for the audit-read route specifically (the recursion-break variant, so reading the audit log doesn't write a new audit row per request). Both gates enforce the same superadmin allowlist + opt-in header escalation — the variant only changes whether the access is itself audited. The directory is the structural signal — "this lives behind the admin-tier gate," not "this is the admin UI surface."

Workspace-scoped routes — anything gated by `requireWorkspaceMember + requirePermission(...)` — belong at `routes/` top-level, NOT under `admin/`, even if a superadmin happens to be the only consumer today. Putting a workspace-scoped route in `admin/` would be a category error: the trust boundary would be wrong, the middleware chain would be wrong, and a future contributor reading the directory name would draw the wrong conclusion about who can hit the endpoint.

See `docs/ARCHITECTURE.md` for the full prose explanation, and `docs/adrs/README.md#0008-layered-architecture-for-the-server` for the decision rationale.

### Test framework: Playwright (deep, deliberate dependency)

ottotester is purpose-built for Playwright. Generated test scripts, agent system prompts, healer edit semantics, MCP browser automation, the auditor's quality rubric, and the report-drill-down surface all assume Playwright. The depth of this integration is a feature — every agent's behavior benefits from knowing Playwright's specifics (locator priorities, retry semantics, anti-patterns, trace format).

**Do not abstract for framework-agnosticism speculatively.** A `TestFramework` interface, per-framework prompt overlays, or pluggable runner backends would dilute the prompts, complicate the healer, and add maintenance surface — all in service of capability ottotester does not currently sell. Multi-framework support is not a goal and abstracting for it would be premature.

If a customer asks for another framework (Cypress, WebDriverIO, Selenium) ever surfaces, treat it as a meta-issue and a multi-week initiative, not an incremental refactor. Until then, embrace the dependency: write framework-aware prompts, codify Playwright idioms in the auditor rubric, link directly to the Playwright HTML report from the reporting UI.

## Build and test commands

- `pnpm run typecheck`: every package.
- `pnpm --filter @ottotester/server exec vitest run --project=unit`: the server's unit tests. `--project=integration` runs the tests that need MongoDB, at `localhost:27018`.
- `pnpm --filter @ottotester/frontend exec vitest run`: the web app's tests.
- `pnpm test:scripts`: the repo scripts' tests.
- `pnpm restart` after a source-only change to the dev stack. After `package.json` or `pnpm-lock.yaml` changes, `pnpm install` and then `pnpm run rebuild` (see Verification surfaces below).

Setting up a machine, and the full dev loop, are in `CONTRIBUTING.md`.

## Code style guidelines

### Architecture & code organization

Which layers exist and what they hold is in "Project layering" above and in `docs/ARCHITECTURE.md`. These are the rules for working within them.

1. **Domain objects belong to one module.** A persistent entity (database model, external API client, etc.) should be imported by exactly one module — its repository / wrapper. Routes, services, handlers, agents, and other call sites go through that module's public API. Direct cross-module imports of models or clients scatter lifecycle logic and create silent inconsistencies that are expensive to find later.

2. **Layered imports are one-directional.** `domain/` doesn't import from `application/` or `infrastructure/`. `application/` can import from `domain/` and `infrastructure/`. `infrastructure/` knows nothing else. Don't take shortcuts that invert this; if you need to, surface a design question first.

   *Distinguishing `application/` vs `infrastructure/`.* `application/` is for core concerns *of this system* — orchestration, agent runners, pipeline phases, the auditor, the MCP tool layer the agents call into. `infrastructure/` is for horizontal mechanical primitives that any project would have under a different name — database drivers, file system, observability sinks, auth/email plumbing, crypto helpers. When in doubt, ask: would a different system replicate this module nearly verbatim, just renamed? Yes → infrastructure. No → application. The rule applies at the module level, not at every file: an `application/` module may use `infrastructure/` primitives without becoming infrastructure itself.

   *Pragmatic exception, materialized projections.* An infrastructure module whose role is to maintain a derived view of domain state (an audit log, a search index, a cache mirror, the current `infrastructure/git/` mirror that materializes test artifacts as canonical files) MAY import from domain repositories — its function inherently requires reading the source of truth. Pure-primitive infrastructure (database driver, file system, network/LLM/email clients) still cannot. The git-mirror exception will dissolve when the bespoke `infrastructure/git/` layer is replaced — either by moving canonical sync out of `infrastructure/` into `application/` orchestration, or by adopting an external substrate (customer-owned git provider, Gitea-backed mirror) where the sync surface lives at the application layer by construction. Until then: a documented exception, not a violation.

3. **Names reflect what a module *is*, not *when* it's used or *who supplies it*.** Activity-based names ("planning/", "reporting/") drift in meaning over time. Entity-based or capability-based names ("testCases/", "reports/") stay accurate. If the name reads as "this is the X phase / step / activity," but the contents are "this manages X-related entities," rename.

   Supplier-based names drift the same way, and worse: the supplier changes and the name becomes a lie. A vendor's name belongs in exactly two places: the SDK boundary where the dependency physically lives, and the *value* of a setting recording which supplier is selected. It does not belong in a type, a function, a file name, the *name* of an environment variable, or a branch in control flow. `PROVIDER=<name>` is fine, because the variable name is generic and the supplier is data; `<VENDOR>_API_KEY` is not. The reason is narrow and worth stating: switching suppliers should cost a setting, not a refactor.
4. **New modules are rare; extending existing ones is the default.** Before creating a new directory, check whether an existing module owns the concern. Sprawl comes from creating siblings rather than extending. New modules should be a deliberate decision.

5. **Two unrelated concerns in one directory is a smell.** If a module's contents need two paragraph-long descriptions to cover what's inside, split it.

### Architecture meta-rule

For any change that touches more than two files, introduces a new module, or establishes a new pattern: **propose the module structure / naming / placement before coding, and pause for sign-off.** The cost of pausing is minutes; the cost of an architectural mistake compounds for the life of the codebase.

For an outside contributor, sign-off means posting the plan on the issue or in a draft PR and waiting until a maintainer agrees.

### Code change discipline

Every code change follows these rules. They prevent the most common failure modes when multiple contributors (especially parallel agents) work in the same codebase.

#### SWEEP FIRST

Before proposing any new field, function, prompt, type, constant, or env var: grep the codebase (both merged and open PRs) for existing ones serving the same role. Report what the sweep found before asking for sign-off.

This rule is mandatory. The cost of a 5-minute sweep is trivial; the cost of a fourth `kind`-style discriminator that shadows an existing `intent` field is permanent.

The sweep must include open PRs as well as merged code. In a multi-agent workflow, another open PR may have just landed the primitive you are about to invent. `gh pr list --search "is:open"` + grep the diffs of PRs touching adjacent modules. Two days post-merge is too late to consolidate cheaply.

#### TRACE THE WHOLE PATH

SWEEP FIRST asks "does this already exist?" This asks the other question: **"does the thing I am adding actually make it from end to end?"** They fail differently. A duplicate is loud — two things do one job. An untraced path is silent: the type accepts the field, the producer sets it, every test above the gap passes, and the value is simply never there.

Before planning any change that moves a value across layers, walk it producer → consumer and name every hop. Then, per hop, ask what would happen if you skipped it. If the answer is "nothing fails, the value just disappears," that hop is load-bearing and belongs in the file plan.

Tripwires this codebase actually has — each of these silently dropped a value at least once:

- **Mongo update builders enumerate optional fields one at a time**, with an explicit set-or-unset per field. A field missing from that list is never written. Nothing errors.
- **Some paths have more hops than their siblings.** Generator and planner run capture → auditor → write. Heal runs capture → per-attempt aggregation → pass-through → auditor → write. Two extra places to stop.
- **CSV exports define their columns separately from the tables** they mirror. Add to one and the export quietly disagrees with the screen.
- **The frontend API types are a hand-maintained mirror** of the backend row types. There is no codegen, so a backend field that is not hand-copied does not exist to the UI.
- **An upsert's overwrite branch is not its insert branch.** Fields set only on insert go stale forever on every subsequent write.

The rule of thumb: a file plan that names a producer and a consumer but nothing in between is not finished. When in doubt, open the function — do not trust the name, the comment, or a reviewer's citation that it does what it claims.

#### Refactor for reuse, do not copy-paste

When SWEEP FIRST surfaces code that does 70–90% of what you need, refactor the existing code into a reusable shape and call it from both sites. The variation between the two call sites becomes a parameter or callback; the common shape lives in one place.

**Rule of three.** First instance: write locally, no abstraction. Second instance: copy-paste is tolerable but tag it mentally. Third instance: that is the signal to extract. The third PR's job is the refactor plus the new call site.

**Scope discipline.** Refactor only the call sites your change motivates. Do NOT opportunistically refactor neighboring code you noticed — that expands PR scope, drags review, and the diff becomes harder to reason about. If you find unrelated duplication worth fixing, file a follow-up issue and move on.

**Same-PR vs follow-up-PR cutoff.** If the refactor is under ~75 lines of net change and you are already in the affected files, do it in the same PR. If it touches more, file a follow-up issue and ship the duplicating change with a code comment naming the future cleanup (`// TODO: merge with the same logic in <module>`). The comment names the cleanup, not the issue: issue numbers never go in code (see "Comment and docstring density"). Do not quietly ship a duplicate with no signal.

**Guardrails against premature abstraction.** Refactor-for-reuse is not universally good. Skip the refactor when:

- The variation between call sites is wider than the common part — your "shared" helper becomes a switch statement that just relocates the original if-block
- The abstraction requires runtime branching the call sites do not currently need
- The local version reads cleanly and the abstracted version requires the reader to follow indirection to understand what runs

Intentional duplications get a code comment naming WHY. Example: `rrfFuse` was deliberately not generified per the "duplication is cheaper than abstraction" call for retriever classes; the comment records that decision so the next agent does not try to "fix" it.

#### One builder per domain object (no parallel construction)

A persistent entity has exactly ONE place that assembles its shape for persistence — a canonical builder/shaper. Every path that creates that entity routes through it. The dangerous failure mode is *conceptual* duplication: a second code path that hand-assembles the same object "just this once," diverges from the canonical one, and silently drops a field. In an LLM-heavy codebase the bad example then mushrooms — the next agent greps, finds the hand-built pattern, and copies it.

The cautionary example: the picked-candidate materializer hand-built the `upsertByName` input instead of routing through the planner's `createTestCase` shaper. It dropped `file` (the generator derives the spec write-path from it → "called done without producing a spec file", 0/1 scripts), plus `categories` and `workflow`. The fix promoted the shaper to an exported `createShreddedTestCase` and routed both paths through it.

**Do:**

- **Before** writing a `repo.create` / `upsert` call for an existing entity, grep for the canonical builder that already shapes it and reuse it. If it's private, export it (and update the one internal caller) rather than duplicating.
- Keep all field inference (derived paths, inferred categories, status/type defaults, fallbacks) in that single builder, so a new producer inherits every field — present and future — for free.
- In the new producer's test, exercise the **real** builder and assert the output is **complete and usable downstream** (for a TestCase: `file`, `categories`, `workflow` are all populated), not just the one field you added.
- When you legitimately must add a builder param a caller needs, add it to the canonical builder — don't fork.

**Don't:**

- **Don't** hand-assemble a persistable object's fields at a new call site because routing through the builder "needs one extra param." Add the param to the builder.
- **Don't** let a test mock the builder/shaper away and assert only your new field. That mock is precisely what lets a dropped-field regression ship — the mock can't drop a field the real builder sets.
- **Don't** treat "it's just a second path, the shapes are basically the same" as a reason to copy. Basically-the-same is how `file` went missing. Two builders for one entity is the smell, even when the bodies look identical today.
- **Don't** copy a hand-built persist input you find in the codebase — check whether it predates (or violates) the canonical builder before treating it as the pattern.

Strongest prevention is structural: make the persist input a type only the canonical builder can produce, so a hand-built shape won't compile. Reach for that when an entity has (or is gaining) more than one producer.

#### Comment and docstring density

This codebase has a distinctive convention: file headers and major function docstrings explain *why this exists* and *what trade-offs were chosen*. New code should match the surrounding density.

- Every new module gets a header docstring explaining its layer placement, and the alternative it rejected when there was a real one
- Every non-trivial function gets a docstring naming the invariant it maintains
- Surprising design choices get a code comment naming the surprise
- A non-obvious choice is explained in place, in the comment itself, or points at an ADR, a symbol or a file in the repo

This is hard to absorb from reading code alone — density varies by file age. The rule helps new contributors (human or agent) calibrate.

#### Never cite our issue numbers in code

**Never cite an issue or pull request number of ours** in code, comments, docstrings, tests or the docs that ship. That covers the public repo's numbers too, not only the private tracker's. A private issue is a dead reference to a public reader, and can name internal work. A public one sends the reader off to a thread to learn what one sentence here would have said, and it reads as a number for anyone who forks the code. Write the reason the issue would have given instead: "(the materializer once dropped `file`)", not the issue's number. Another project's reference a reader can follow, such as `owner/repo#N`, is fine. Commit messages and pull request and issue bodies may cite our issues. The `Public refs` check enforces this.


### Architectural patterns we have converged on

These patterns are established in the codebase. New code that needs them should match the existing shape rather than invent a parallel mechanism.

#### Async-via-outbox for expensive operations

The codebase has converged on an outbox pattern for LLM calls, embeddings, and other slow side-effects: the caller enqueues an outbox row, a dispatcher worker picks it up, runs the work, marks the row done. The `candidateProposer` channel is the model to copy: `application/candidateProposer/` holds its `enqueue`, `dispatcher` and `backfill`, and its outbox model is `CandidateProposalOutbox`.

Use the outbox when:

- The operation holds a request open for more than ~500ms in a user-facing path
- The operation is retriable on failure
- The operation should not block the synchronous response

Each channel has its own outbox collection beside the domain entity it works on. Idempotency on the outbox key is mandatory. Boot-time backfill catches pre-pattern data.

#### Agent output checks run at the finish step

A deterministic content check that reliably finds a real defect in an agent's output runs at that agent's finish step, not only in the audit. It is written once, in the shared set for that kind of output, and marks itself stop or record. The step checks for plans are in `domain/testPlans/checks/`, run at the planner's finish step by `checkTestSteps` (`application/scriptProcessing/outputChecks.ts`), and read by the plan audit too. Logs get the check's fixed reason and counts, never its words.

#### Schema-change discipline

Three patterns, in preference order:

1. **Additive-only** — new optional field with a default. Ships with zero migration. Always prefer this when the new field can be undefined for existing rows.
2. **Boot-time idempotent backfill** — when state needs computing for existing rows, write a backfill that streams every affected row at boot and updates idempotently. Safe to re-run. The `systemFixtures` seeder and the `candidateProposer` backfill are models.
3. **No data migration** — used only when no production data exists yet for the field being changed. Document in the PR body that the no-migration choice was made deliberately and verified.

Schema-breaking changes (renames, type changes, field deletions on populated collections) require an explicit migration script and a recorded design decision. Maintainers record it as an ADR. An outside contributor explains the decision in the PR, and a maintainer writes the ADR.

**A startup update that drops or rewrites stored data moves `OLDEST_COMPATIBLE_VERSION` forward** (`db/migrations/oldestCompatibleVersion.ts`), in the same PR. It tells a self-hosted install's update helper whether a failed update can be undone by starting the previous version again. Leave it alone for additive changes.

**Boot-time work writes rollback artifacts ONLY when there is actual work to do.** The "backup every boot regardless of cursor state" pattern (the testDataUnify anti-pattern) never ships again. An idempotent migration is reconciliation, and reconciliation does not snapshot. If a boot pass really needs a per-run rollback collection, gate the write on `documentsProcessed > 0` and stamp the produced collection name into the migration log so an operator can find it without scanning collection names.

**Migration completeness.** A schema change that adds an index ALSO drops the orphan old index — Mongoose does not auto-drop. A field rename ships with a migration of the legacy data. A migration handles every transition state: a fresh database, a partially-migrated one, and a re-run.

#### No defaults in notification routing

Every routing decision is an explicit per-(app, variant, …) customer choice. No catch-all rows. No "any" sentinels. No master toggles in pickers.

For example, a Slack routing rule names one channel, one application, one variant and at least one run type. There is no rule that means "every application" or "every run type". The route, the repository (`slackChannelRoutingRuleRepository`) and the schema each refuse a rule with a field missing.

#### Cascade semantics: preserve user edits as orphans

When deleting a parent entity that owns child entities, preserve user-edited children as orphans rather than silently destroying them. Stamp `wasOrphaned: true` and null the parent reference. Surface in the UI as "originally from <deleted parent>."

The `candidateTests` cascade on reference-doc delete is the model. Customers' edits to candidates persist across upstream deletes; only auto-generated children disappear with their parent.

A child that something else points at counts as kept too, edited or not. A suggestion a test was built from is orphaned, never deleted, on a source delete, and kept on a source re-read: the test's `candidateTestId` is what coverage reads, and deleting its target silently drops the test from coverage. Before adding a delete path for an entity, check what links to it.

### Plain language for everything we write

**One level, everywhere: plain language a high-school graduate can read without stumbling.** This is the bar for *every* word we produce for a human — chat with the maintainer, GitHub issue and PR bodies, acceptance criteria, file plans, ADRs, code comments and docstrings, commit messages, and every application screen. There is no separate, more-technical tier. The old "CS-freshman level for technical writing" split is retired: write the technical thing in plain words too.

The codebase uses American English spelling everywhere: "behavior", "color", "organize", "canceled".

What that means:

- Short sentences, one idea each. Everyday words. No jargon the reader has not been taught right there.
- Explain the surprising part with a plain description or a small analogy — the way you would to a sharp person who does not program (a helper that never checks for updates; a "fingerprint" instead of a "content hash"). A reader with no programming background should follow it.
- When a precise technical word is genuinely the clearest one (hash, index, migration, HTTP), you may use it — but explain it in plain words the first time it appears, then trust the reader. Do not reach for jargon by default when a plain word works.
- Name the trade-off and the reason in plain terms. Skip the showing-off.

**Code identifiers stay technical.** Types, function names, schema fields, constants, route paths are read by contributors and stay as code (`hash`, `sourceLibraryVersion`, `applySourceRewrites`). This rule governs the PROSE around the code, never the code itself.

When one artifact mixes parts — a GitHub issue with acceptance criteria AND a file plan — write every part at this one plain level: criteria a reader can check, a file plan a reader can follow.

#### Plain language on every screen and in customer docs

The hardest rule on this page, and the one that slips most often. **Every string a user reads must be plain language — written for someone with no programming background, no domain training beyond what the test author already knows, and the readability of a high-school graduate (per the plain-language standard above).** This applies to: field labels, button labels, dialog titles, help text, tooltips, error messages, page headers, table column headers, empty states, success/failure toasts, and every line of customer-facing documentation.

**Banned in user-facing strings.** These words leak technical vocabulary even when they feel natural to someone who built the system. Replace before shipping:

| Don't say | Say |
|---|---|
| bind / binding / unbind / re-bind | use / using / connect to / select / pick / attach / add / remove / stop using |
| pool / pool mode / pool-mode | (rephrase around what the operator actually wants) |
| mode / static mode / expected-values mode | (the mode concept is itself jargon — describe the behavior directly) |
| fixture (when meaning the runtime spec) | sign-in helper / setup script / setup step (depending on context) |
| orphan / orphaned | left without / detached / unused |
| persist / persistence | save / saved |
| invoke / dispatch | run / start |
| invalidate / mutate / state | (rephrase — these all read as programmer-speak) |
| entity / record / row / collection (when not literally a row in a table) | thing they actually mean — customer, run, test, file, etc. |
| matrix (as in "matrix of rows and columns") | rows / data / table / spreadsheet |
| tick / ticked / untick / tickable | select / selected / clear / checkbox |
| schema / migration | structure / update (in customer docs) |

**Two exceptions.** "schema" and "migration" are fine in self-hoster docs, whose reader runs the database. "fixture" is fine in contributor docs and in this file. Screens testers use keep the full list.

**Specific guidance for common UX moments:**

- **Buttons** use plain verbs the user would speak aloud: *Add a test*, *Remove*, *Save*, *Select Test Data*, *Reset*. Never *Bind*, *Invoke*, *Dispatch*, *Persist*.
- **Empty states** state the situation, then what the user can do next, in one sentence: *No tests are using this Set yet. Add one to get started.* Not: *No bindings exist. Click the button to create one.*
- **Error messages** describe what happened and what to try next, never the underlying code: *That test isn't set up to use Test Data yet — pick a Set or skip the data step.* Not: *No DataBinding found for scriptId.*
- **Tooltips** answer the question a confused user would ask if they could. Two sentences max. No internal jargon even if the rest of the screen shows it.
- **Confirmation dialogs** name the consequence in everyday words: *Stop using this Set for this test?* Not: *Delete binding?*
- **Field labels** describe the field's job, not its database column: *When this test runs, pick a row…* Not: *Iteration mode*.

**Never leak internal development artifacts into a user-facing string.** A label, help text, toggle description, or option name must say what the control *does for the operator's task* — never reference the codebase's own development process or build details: slice numbers (*"Slice 2"*), phase/milestone names, PR or issue numbers, the implementation technique (*"raw-text injection"*, *"augmentation"*, *"resolver"*, *"materialize"*), or *"revert to <the old behavior>"* framing. These leaks are doubly broken — **jargon** (the operator has no idea what "augmentation" or "injection" is) AND **temporal** (they assume the reader knows our build timeline, and they rot into pure nonsense the moment the prior version is forgotten). The cautionary example is a real runtime-config flag that shipped: *"Augmentation enabled (uncheck = revert to Slice 2 raw-text injection)."* That is meaningless to every operator who reads it. The fix is to describe the actual effect in plain terms — what the feature uses when on, what changes when off — with zero mention of slices, "augmentation", or "injection". When you add ANY toggle or option, write its label from the operator's seat: *what will be different for them when they flip it?* If the only way you can describe a setting is by naming how it's built or which version it restores, the setting is mis-framed — describe its effect, or don't surface it.

**When the right word is genuinely technical (e.g. CSV, JSON, URL, file path, `$CONSUMED`):** keep it, and explain it inline the first time it appears on a screen, then trust the user to remember.

**One-time terms of art the customer learns from us are OK** if the rest of the UI teaches them: *Test Data Set*, *test step*, *test run*. They are short, English-shaped, and explained where they first appear. Don't invent more — every additional term raises the operator's cost of learning the product.

**The CLAUDE rule for assistants and dispatched agents:** before you submit any PR that touches operator-visible strings, re-read every string from the perspective of an operator who has never used the product. If you'd have to explain a single word over their shoulder, that word is the wrong word.

The cautionary example is the word *bind* leaking into operator-visible buttons after a 50-comment design pass insisted on plain language. The fix is not to add another word to the banned list every time we slip; it is to read every user-facing string from the operator's seat before merging.

### Shared UI controls

Each common screen job already has one component. Use it, in the form named here, instead of writing your own markup or picking a different look. Mockups follow the same list, because an approved mockup is binding and a mockup that invents a control ships that control.

A check holds screens to this table: `pnpm check:shared-controls` (`scripts/check-shared-controls.mjs`) runs in CI and fails on a plain `<button>`, `<select>`, `<textarea>`, `<table>` or `<details>`, a text-like `<input>`, a control role or `aria-pressed`/`aria-expanded` set by hand, `onClick` on `Button` or `Chip`, a link styled with `buttonVariants`, or a spread of props it can't read. Its "use this instead" advice is this table's **Use** cell, so keep one row per control family, each Use cell starting with the family's name. An approved exception is one use, listed in `apps/frontend/shared-controls-exceptions.json` with its reason; only the maintainer adds one.

If a job isn't listed, look in `apps/frontend/src/components/ui/` and `apps/frontend/src/components/` before writing anything. If you do create a new shared control, add its line here in the same PR. Build a new interactive control on React Aria Components (`react-aria-components`), as `DateField` and `TimeField` are.

| Job | Use | Form |
|---|---|---|
| Copy a value | `CopyIconButton` | Icon only: two overlapping squares, which turn into a check after copying. This includes a code block's header. Don't use its text "Copy" label in new work. The one existing use, the update command on the Version panel, came before this rule. |
| Switch between views on one page | `Tabs` (`components/ui/tabs`) | |
| A status | `Badge` | A soft tone: `statusOk` (green, set up and working), `statusOff` (gray, not set up yet or nothing to do; the default), `statusWarn` (amber, needs someone to act), `statusBad` (red, broken). `Badge` offers only these and the six environment tones (`production` to `custom`), so a status can't look like a button. A status inside a paragraph or heading uses `badgeVariants` on a span. |
| An action beside a section's title (Edit, Manage) | `Button` | `variant="outline"`, `size="sm"`. Never plain text, which reads as a label. A form's main action stays filled. |
| A count or small tag (Needs, Suites, Sources) | `Chip` | One component owns the look, so chips don't drift apart. It picks its element from what it does: `onPress` makes a button, `href` a link, and neither a tag nobody presses. Colored scales (environment, audit category, cost category) keep their own colors. |
| Any button, or a link that looks like one | `Button` | `onPress` runs on a press by mouse, touch, pen, Enter or Space. A press stays with the button, so a button inside a clickable row doesn't also press the row; never `stopPropagation` for that. `href` makes it a link that moves through React Router. `variant="bare"` draws only focus, for a button whose look is all in `className`. There is no `onClick`, and `type` is "submit" unless set, so a button in a form that must not submit says `type="button"`. Never a plain `<button>` (`DragHandle` is the one exception), `role="button"` on another element, or a link styled as a button by hand. |
| Hover help | `Tooltip` | Two sentences at most. |
| Nothing here yet | `EmptyState` | One sentence: what the situation is, and what to do next. |
| Confirm a recoverable or low-stakes action | `ConfirmDialog` | |
| Confirm a delete that can't be undone | `ConfirmDeleteDialog` | The person types a word to confirm: the thing's own name when the delete reaches further than the screen suggests, otherwise DELETE. Its button always says Delete, so it is for deletes only. |
| Confirm any other action that can't be undone (transfer ownership, for example) | `TypedConfirmDialog` | The person types to confirm, and the button names the action. |
| Details beside the current page | `Drawer` | |
| A small panel that opens beside a button (a notifications list, a workspace switcher) | `PopoverPanel` | `trigger` and `triggerClassName` for the button; `children` and `className` for the panel. An error in it shows inside it (`DialogError`): the page behind is hidden from screen readers while it is open. Never a hand-made pop-up with its own outside-click listener. |
| A focused task on top of the page | `Dialog` | `DialogContent`'s `overlayClassName` raises one dialog's layer, for a dialog opened from something above dialogs (a toast's "Error details" uses `z-[110]`). Other dialogs keep the default. |
| A handle to drag a row in a sortable list (dnd-kit) | `DragHandle` | Pass `useSortable`'s `attributes` and `listeners`. The one approved plain button: dnd-kit puts its own pointer and key handlers on it, which React Aria's `Button` doesn't pass through. |
| Say why a dialog's action failed | `DialogError` | Inside the dialog, which stays open. Never on the page behind it: an open dialog hides the page from screen readers, so an error there is never read out. A `ConfirmDialog`'s `onConfirm` throws instead, and the dialog shows it. |
| A row's extra actions | `KebabMenu` | Three dots, or a small text button with `triggerLabel`. It is `Menu` with that button, and takes the same items. |
| Any other button that opens a list of actions (an app picker, an export) | `Menu` | Each item's `onAction` runs when it's chosen, by mouse, Enter or Space. `trigger` and `triggerClassName` give the button the screen's own content and look; `selectedKey` checks the choice in effect. A pop-up that holds more than actions (buttons inside it, a search box, a form) is a `PopoverPanel`, not a menu. Never a hand-made menu with its own outside-click listener. |
| Pick one item from a short list | `Select` | A drop-down the app draws, not the browser. `onChange` gets the value. Name it with `label` (the text shown above it), or `aria-label` when nothing is shown. When the visible label must sit outside it (an info button shares the label's row), give the label an `id` and `htmlFor` the drop-down's `id`, and pass `aria-labelledby` the label's id. Never the browser's own `<select>`. |
| Pick one item from a list people search | `SearchableSelect` | For a list long enough to need a search box. For free text with suggestions, use `Combobox`. |
| Type a value with suggestions, or add values one by one | `Combobox` | Free text with a list of suggestions under it: typing a value not in the list is allowed. `onChange` gets the text. To add picks as chips, pass `onPick`: a pick goes there with the option's value, and the screen clears the box and draws the chips. Options can be `{ value, label }` when the value is an id. Pass `filter={false}` when the server already narrowed the list, and `loading` while it searches. To offer the typed text itself, add it as one more option. Never a hand-made text box with its own suggestion list. |
| Type a line or a few lines of text | `TextField` | `onChange` gets the text. Name it with `label` (shown above it), or `aria-label` when nothing is shown; `labelEnd` puts a link or button at the end of the label's row. A hint goes in `description` and the screen's own error in `errorMessage`, so a screen reader hears both with the box. The browser's own checks (`required`, `type="email"`) show under the box too, once the form is sent. `multiline` makes it a text area; `clearable` adds an X. `className` styles the box, `fieldClassName` the element around it. Never `Input`, `Textarea` or `Label` in new work; they go once every screen has moved. |
| A search box | `SearchField` | A magnifier at the left and an X while there is text. Escape clears it, and only an empty box lets Escape close a dialog. |
| A number | `NumberField` | `onChange` gets a number, or `undefined` when empty. Text that isn't a number when the box is left (a lone "-") counts as empty, never as the old number. The arrow keys step it, and letters can't be typed in. It takes no limits: the screen checks the range and shows its message in `errorMessage`. It reports when the box is left or Enter is pressed; where a Save button waits on the value, pass `reportWhileTyping` so the first click saves, unless the screen's check has a floor above 0, which would jump a half-typed number. Never `type="number"`. |
| A password or secret field | `PasswordInput` | `TextField` with a show button, so it takes the same props. `revealLabel` names what the button shows ("Show API token"); `reMaskOnBlur` hides it again when focus leaves. |
| Show and hide a section | `Disclosure`, with a `DisclosureTrigger` and a `DisclosurePanel` inside | `Disclosure` wraps whatever holds both the button and the panel, as a real box that keeps the parent's spacing (a parent's `space-y` or `divide-y` can't reach inside a `display: contents` box); the button may sit anywhere inside it. `expanded` and `onExpandedChange` hold the state outside. The panel's content renders only while open (`keepMounted` keeps it in the page, hidden, for fields a form still needs), and `className` styles the open box. Where nothing can wrap both (a details row in a table, two sections whose buttons share a toolbar), use `useSplitDisclosure` on the screen's own button and panel, and give the panel `SPLIT_PANEL_CLASS`. Never `<details>`, and never `aria-expanded` by hand. |
| Tick a box | `Checkbox` | `checked` and `onCheckedChange`. Name it with `children`, the text beside it, and style that row with `labelClassName`: React Aria's checkbox is itself a label, so never wrap it in another `<label>`. Keep links and buttons out of `children`, beside the box, because a click anywhere inside the label ticks it. With no visible text, use `aria-label`, or an `id` that a `Label` points at. `indeterminate` shows a dash on a "pick all" box when only some rows are picked. Never the browser's own checkbox. |
| Turn a setting on or off, taking effect at once | `Switch` | `checked` and `onCheckedChange`. Name it with `children` (its text beside it), or `aria-label` when the text sits elsewhere. Never a button with `role="switch"`. |
| Pick one of a few choices, all shown at once | `RadioGroup` with `Radio` | `value` and `onChange`. Name the group with `label`, or `aria-label` when nothing is shown; each `Radio` is named by its text. Never the browser's own radio buttons or `role="radio"` on a button. |
| A button that stays pressed, or a row of them | `ToggleButton`, in a `ToggleButtonGroup` for a row | Alone: `pressed` and `onPressedChange`. In a row, each button takes a `value`, and the group takes `selectionMode`: `single` when one is on at a time (it reads as radio buttons), `multiple` when several can be. Show the picked state with `data-[selected]:` classes; focus is an outline the button draws itself, so don't style focus. Where a parent clips (`overflow-hidden`, a scrolling list), pass `insetFocus`. Never `aria-pressed` on a plain button. |
| A date | `DateField` | The person types month, day and year as parts, or picks from the calendar button. It sends `YYYY-MM-DD`, or '' until the date is whole. Never the browser's own date box. |
| A time of day | `TimeField` | Hour and minute parts, plus AM or PM where the viewer's clock uses them. It sends `HH:mm` on a 24-hour clock. Never the browser's own time box. |
| A short "done" or "failed" message | `useToast` | `actions: [{ label, onAction }]` adds a small action, such as Undo. `rawDetails` adds "Copy details". |
| Something is loading | `Loader2` from lucide, spinning | |
| A link to help | `DOCS_BASE_URL` plus the page's path, opening in a new tab | |
| Let someone drop or pick a file | `FileDropArea` | Pass the file types it accepts. A click anywhere in it opens the picker, and so do Tab and Enter. |
| A button that opens the file picker | `FileTrigger` | `onFiles` gets the chosen files; `accept` and `multiple` as on an `<input type="file">`. Style it with `variant` and `size`, as on `Button`, or `className` alone for a link-like one. Never a hidden `<input type="file">` clicked through a ref, or a `<label>` around one: the keyboard can't reach either. |
| An area that takes dropped files | `DropZone` | `onFiles` gets the dropped files, and `aria-label` names it. Dropping needs a mouse, so put a `FileTrigger` inside or beside it for the keyboard. Draw the drag-over look with `data-[drop-target]:` classes. Never hand-made `onDragOver` and `onDrop` handlers. |
| Pick a number on a scale by dragging | `Slider` | `onChange` gets the number. Name it with `label`. The arrow keys, Page Up and Page Down, Home and End move it. Never a bare `<input type="range">`. |
| Rows of data | `Table` (`components/ui/table`) with `TableHeader`, `TableBody`, `TableRow`, `TableHead` and `TableCell` | Built on React Aria's table, so it's a grid the keyboard moves through. Name it with `aria-label`. Never a hand-made `<table>`, and never React Aria's table parts outside `components/ui/table`. **Sorting:** a sortable column is a `TableHead` with `id` and `sortable`; `Table` takes `sort` (the sorted column and its direction) and `onSort(column, { shiftKey })`, which calls the screen's own sort code (a server sort, or `@tanstack/react-table` on top, as `QualityReportTable` does, with Shift adding a column). The head says its direction to a screen reader, Enter, Space or a click sorts it, and its children may be a function of the direction to draw the screen's arrow. Columns are sortable by default; leave one unsortable only where its values don't order (actions, free text), the order is the point (a timeline, steps in order), or there are a handful of fixed rows. **A row's own action** is `onAction` on `TableRow` (a click, or Enter on it); a button or link inside keeps its press. **Details under a row:** a row below, shown while open, holding the details; `useRowDetails({ expanded, onToggle })` gives the Show/Hide `Button` its `triggerProps` (`aria-expanded`, and `aria-controls` while open) and the details' element its `panelProps`. **Hover text** on a cell or head is `title`. A checkbox in a head (select all) stays the screen's own. The print layouts (`print/`) keep their own `<table>`, and so does the Test Data editor's grid of rows (`TestDataSetEditor`): the shared table takes the arrow keys, Home, End and typing from the boxes in its cells. |

`ConfirmDeleteDialog` and `TypedConfirmDialog` overlap: both make the person type to confirm. Merging them into one that names any action is a follow-up. Until then, pick by the rows above.

### Vocabulary

The words this codebase uses for things that are easy to name two ways.

#### *Fixture* vs *fixture plan*

ottotester overloads the word *fixture*; both senses appear in code, prompts, and docs. Pin which one you mean and use the matching identifier.

- **Fixture** — the runtime `.spec.ts` file under `tests/_fixtures/` that Playwright runs in a setup project of its own, before the tests that need it. It fills credentials, writes `.auth/<role>.json`, and is itself a Playwright fixture in the multi-project sense. This is what a sign-in step's project (`Sign in as <role>`) runs, and what every reference to "fixture" in the Playwright docs means.
- **Fixture plan** — the TestCase row with `type='fixture'` and a `role`. It carries the planning identity (name, mcpSteps, status, file path, sourceLibraryId) from which the fixture spec is generated. The fixture plan lives in Mongo; the fixture spec lives on disk. The dedup key for fixture plans is `(variantId, type='fixture', role)` — at most one per role per variant.

Use the right identifier in new code: `findFixturePlanByRole`, `upsertFixturePlanByRole`, `getFixturePlans`. Reserve unprefixed "fixture" for the runtime spec, matching Playwright's vocabulary. The TestCase.type schema value remains the string `'fixture'` (changing it would require a Mongo migration across every variant) — that is the one legacy survivor of the old terminology and is documented here so a future reader doesn't get confused.

#### *Supplier*, *maker*, *model*

AI models are described with exactly three terms, in code, issues, PRs and screens alike:

- **Supplier**: the company the install holds a key with and pays: OpenAI direct, OpenRouter, OttoCloud.
- **Maker**: the company that built the model: Anthropic, OpenAI, Google. For a supplier that sells only its own models, the supplier is the maker.
- **Model**: the model itself, such as `claude-sonnet-4-5`.

A catalog name is supplier and model (`openrouter:anthropic/claude-sonnet-4.5`). The cross-supplier model key from `modelKeyOf` is maker and model (`anthropic:claude-sonnet-4-5`).

**Do not write "provider" in new identifiers or prose.** The industry uses it for at least two different things. OpenRouter, for one, uses it for the company that actually serves a request, a layer we don't track. Legacy names stay until they are touched for another reason: `SupportedProvider`, `parseModelSpec`'s `provider` field. So does the persisted `ModelPricing.provider` field, because renaming a stored field needs a migration.

#### *Weak check*

Say 'weak check' or 'empty check' for a check that proves nothing.

#### Brand name: `OttoTester` on screen, `ottotester` in code

The product's name is **`OttoTester`** in anything a user, prospect or customer reads: screens, emails, help and docs, the public README, page titles and metadata.

The lowercase `ottotester` is only a code identifier. Keep it in package names (`@ottotester/frontend`), URLs and domain names, file and folder names, code identifiers, branch names and commit messages. A page titled "What is OttoTester" at `/what-is-ottotester/` is correct on both counts.

Fix the brand in user-facing strings when you touch a file. Don't mass-rename code identifiers.

### Helpers the generator writes into tests

Helpers the generator puts into test code are plain verb-first imports, never `otto.<anything>`. The generator's prompt says which helpers new tests use, such as `readData`. `ensureHelperImports` also lists retired helpers (`claimRow`, `readInputs`, `readExpectedValues`), kept only so older tests still run; don't copy those. A helper's name shows up in the customer's own test files, so it says what it does and doesn't name the product.

### Observability conventions

#### The tracer is Phoenix

The observability stack is Arize Phoenix, not Langfuse. Code, scripts, conversation, and PR bodies all say Phoenix. Phoenix runs locally at `localhost:6006` in dev. The REST surface is `/v1/projects` and `/v1/projects/<id>/spans`; client-side filter by `trace_id`.

#### Generic terms at the SDK boundary

The general rule is principle 3 under "Architecture & code organization": a vendor's name lives at the SDK boundary and in configuration, nowhere else. It is stated up there rather than here because it governs every supplier, not just the tracer, and living in this section is why it was missed for model providers.

Applied here: the score model is `RunScore`, not `LangfuseScore`. The telemetry collection is `telemetry`, not `langfuseTelemetry`. The trace ID field on a request is `traceId`, not `langfuseTraceId`. The same rule governs model suppliers, where this repo broke it across 33 files: a catalog response type is `ModelCatalogResponse`, not one named for whichever aggregator we currently buy from.

#### Span attributes vs span events

Attach retrieval data as attributes on the consuming LLM-call span, not on a sibling span. Phoenix queries like "show me planner calls where retrieval returned zero matches" are dramatically easier when retrieval data is joined-by-default to the planner call rather than living on a separate span you must correlate via traceId.

Prompt-version metadata goes on span EVENTS, not attributes — so `role=system` and `role=user` prompt versions can coexist on the same span without clobbering each other. The pattern is established in the scanner's prompt-version recording.

#### The run log holds no AI text

The run log is saved with the run and shown to everyone who can open it, Reviewers included. So no line at info, warn or error level holds the AI's own text. That covers its reasoning, its descriptions of what it saw or changed, page text it quotes, and an AI supplier's error text. The AI can repeat or reword a value the run hides, and masking only catches exact matches.

- Build a line a tester reads from what the code knows: fixed reasons and counts, the test's name and its plan step's words. Use `logRunLine` in `application/pipeline/runLogLines.ts`, so the line carries its stage and result words.
- Put the AI's text in the agent's debug file on the server's disk (`AgentRunner.diagnose`), never in a run log line at any level: the log routes return debug lines too. Retries and internal details with none of its text can go at debug level.
- This widens the output checks' rule above, that logs get a check's fixed reason and counts, never its words, to the whole run log.

#### Agent identifier convention

`agent:<name>:<kind>` for agent-scoped traces. Examples: `agent:scanner:call1`, `agent:scanner:call1-retry`, `agent:scanner:call2`. The shared prefix lets dashboards group all calls for an agent in one click.

## Testing instructions

### Test depth

New tests for a schema constraint must exercise real Mongoose, not a mocked model — Mongoose's runtime validators only fire against real schemas. Mocked tests catch the wrong class of bug.

### Test code is code

Mock factories, fixture builders, test data setup, common assertion helpers — same discipline. Three test files independently building the same mock shape is three implicit specifications drifting independently. Extract a helper.

### Pipeline-ordering tests for cross-phase contracts

When a PR makes phase B depend on phase A's side effects, add an ordering test in the same PR. Unit tests of the individual phases will not catch contract regressions. The ordering test asserts the sequence plus the artifacts that survive the handoff.

### Isolate diagnostic from behavior changes

When adding instrumentation to debug a non-reproducible issue, land the diagnostic alone, observe at least one failure with it, then change behavior. Bundling instrumentation and the fix in one PR poisons the observation — you cannot tell whether the diagnostic captured what you needed because the bug stopped happening for unrelated reasons.

### Verification surfaces

Local checks (`pnpm typecheck`, `pnpm test`, host-side `tsx src/index.ts`) confirm the code is internally consistent. They do **not** confirm it works in every environment the code runs in. For changes that affect runtime module resolution, build tooling, environment configuration, file paths, or anything that crosses the host/container boundary, verify in **every** deployment surface — not just the host you're working on.

Specific tripwires (each one has bitten this codebase at least once):

- **Docker dev container** — after a source-only change, `pnpm restart` and confirm `backend` boots cleanly. **If `package.json` or `pnpm-lock.yaml` changed, the dep refresh is a TWO-step discipline: `pnpm install` (host) AND `pnpm run rebuild` (container).** A plain restart loads new source from the mount but doesn't reinstall packages, because `node_modules` is baked into the image at build time. The host install gives Vite the deps it reads from the host's `node_modules` for frontend serving; the container rebuild refreshes the backend's `node_modules` inside the image. **Either alone is insufficient.** Symptoms: missing host install → Vite browser overlay reports `Failed to resolve import "X"`; missing container rebuild → backend container log reports `Cannot find package 'X'` at boot. Volume mounts and Dockerfile COPY rules can also silently exclude files that exist on the host. Two historical examples, each of which has bitten: a `tsconfig.json` was on disk locally but missing in the container, breaking `@server/*` alias resolution; a change added `@ai-sdk/anthropic` + `@ai-sdk/google` and host `pnpm install` updated the host's `node_modules` but the container kept its pre-merge image — every agent failed at module load time with `Cannot find package '@ai-sdk/anthropic'` until `pnpm run rebuild` ran.
- **Production build** — if the change touches the build pipeline, run the build and inspect the output. Path aliases erased at compile time, missing dependencies, source-map gaps, and dead-code-elimination gotchas surface here, not in dev.
- **Cross-platform paths** — Windows-style backslash escaping, case-sensitivity differences, line endings. CI runs on Linux; the dev machine usually doesn't.
- **Tooling agreement** — when a config option (tsconfig `paths`, vitest `resolve.alias`, esbuild `tsconfig` flag, etc.) needs to be honored at multiple stages, verify each stage independently. A passing typecheck doesn't mean tests will run; passing tests don't mean the build will succeed; a passing build doesn't mean the runtime container will boot.

If your change doesn't touch any of these axes, the standard local checks are sufficient. The moment it does, **add the relevant verification before declaring done.** This is the same discipline as the defense-in-depth rule above — applied to verification rather than enforcement.

#### A reproduction proves only the path it exercises

The surfaces above are about *environments*. The same trap exists inside one environment, across *code paths*, and it is more seductive because the evidence looks conclusive.

Reproducing a bug live and watching the fix resolve it is genuinely stronger than a mocked test — but it proves the fix on exactly the branch the repro took, and nothing else. The natural repro is the one that recreates the **reported symptom**, which is rarely the one that **stresses the fix hardest**. Those are different scenarios and it is easy to mistake one for the other while feeling well-verified.

Before treating a live run as proof, ask: *which branches does the fix touch, and which did this run actually take?* Name them. If a touched branch went unexercised, either exercise it or say plainly that it is unverified — do not let a green repro stand in for it.

The cautionary case: a fix made the auditor grade what the generator wrote. Verified live: three scripts written, three graded, where before it was three and two. But the repro used only freshly copied cases, so it never took the **overwrite** branch — where a resume regenerates an existing failing script. On that branch the same defect survived untouched, because the script's owning-run stamp was set only on insert. It was the one path resume exists for, and the live verification had reported success.

Corollary: when a branch only exists against real infrastructure — an upsert's overwrite arm reads a live document and saves it — a mocked test cannot reach it. That is an integration test, not a unit test.

## Security considerations

### Defense in depth

**Defense-in-depth uses layered seams.** When a rule matters (authorization, validation, dedup, structural enforcement), enforce it at every layer that can. Each layer assumes the previous one might fail.

### New collections are workspace-scoped

Any new Mongo collection that holds a workspace's data does three things, all with helpers in `db/scoped.ts`:

- Its schema uses `WORKSPACE_ID_FIELD` for `workspaceId`. That makes the field required and indexed, and makes Mongoose ignore `workspaceId` in ordinary updates. It does not cover a whole-document replacement, so the repository is still where the boundary is held.
- Its model is added to `getWorkspaceScopedModels()`. The startup backfill and the workspace delete walk that list, so a model left off it keeps its rows after its workspace is deleted.
- Its repository filters every read and write by `workspaceId`, and refuses request bodies with Mongo operators or dotted keys (`assertPlainFields`). Nothing adds the filter for you: a query that leaves it out reads every workspace.

Non-scoped collections need explicit justification (the system fixture catalog, billing audit logs — small set, deliberate). The new-collection checklist always includes "is this scoped?"

### A product operation goes through the API, including ours

Anything we ship that performs an operation a user could perform in the product does it through the API, with a credential and a permission, exactly as a customer's own automation would. Installation and data lifecycle are the exception.

The test: **could a customer reasonably want to do this from their own tooling?** Creating an app, yes. Re-encrypting every credential after a key rotation, no. An operation is a product operation when a user would ask for it, not when the code resembles something a user can ask for.

The exceptions are named individually in [ADR 0034](docs/adrs/README.md#0034-a-product-operation-goes-through-the-api-including-ours) — migrations, repair sweeps, install-time setup, and one external mirror. Adding to that list is a deliberate edit to the ADR, not a judgment call at the keyboard.

Read the ADR before writing a script that touches a model. The reason this rule exists is that a script written for one consumer gets named for that consumer, reaches around the permission system because that is easier, and then looks like machinery rather than a capability the product is missing.

### Protected databases

**Mongo database protection is strict allowlist, never denylist.** The canonical `ottotester` (dev) and `ottotester_bi` (BI) databases are protected from drop / rename / accidental backup writes by every cleanup script, scheduled job, or migration. The allowlist is `PROTECTED_DATABASES` in `apps/server/src/scripts/cleanupTestDbs.ts` — anything not in that set is fair game for the cleanup pass, including brand-new legitimate databases. **Adding a new database to the system? Add it to `PROTECTED_DATABASES` in the same PR that creates it, otherwise the next test run will drop it.** Removing an existing entry from the set is destruction of production-shape data and requires an explicit migration plan — never a drive-by simplification.

### No secrets in code

Never commit a real key, token or password, even in a test. A made-up value that looks like one is listed in `.gitleaks.toml` with the reason it is fake, and the secret scan checks every pull request against main's copy of that list.

### No copyleft packages

No npm package under the GPL, AGPL or LGPL, in any version or form, in any workspace, development tools included. OttoTester is under the Business Source License and is also sold under paid licenses, and copyleft code conflicts with both. Programs an image installs outside npm, such as Git and the test browsers, are outside the rule. So is the demo image's sample app, which ships as a separate image.

`scripts/check-licenses.mjs` enforces it on every pull request and fails closed: a license it can't read or doesn't know fails too. A package offered under a choice that includes a copyleft license, or one whose license field is badly written, needs an entry in `scripts/license-overrides.json` naming the license we use and why. Before adding a dependency, check its license and what it pulls in. The same script generates each image's third-party notices from the packages that build installs. See [ADR 0046](docs/adrs/README.md#0046-no-copyleft-packages-and-notices-built-from-what-ships).

## Pull requests

Opening an issue or a pull request, people and agents alike follow CONTRIBUTING.md's "Opening an issue" and "Opening a pull request": which form, how to title it, labels, the branch and title names, the template and `Closes`. The rules below add what applies to this codebase.

### Branch from fresh main

Always pull latest main before creating a new branch. Concretely: `git checkout main && git pull --ff-only`, then create the branch. Avoids branching off a stale local pointer and inheriting merge conflicts you did not cause. Does not apply when continuing work on an existing branch.

### Branch naming

`<type>/<issue-number>-<short-slug>`. Type is one of `feat`, `fix`, `refactor`, `chore`, `docs`, `test`. The issue number anchors the branch to its issue; the slug is for human scanning.

Examples: `feat/<issue>-slice-1-fixture-picker`, `fix/<issue>-fixture-picker-quickfix`, `refactor/3c-candidates-ui-hints-layout`.

### PR title shape

For meta + slice patterns: `feat(#NNN Slice X): description`. For single-slice issues: `feat(#NNN): description` or `fix(#NNN): description`. The parenthesized issue reference makes the connection visible in the PR list without opening the PR.

Slices and meta issues are the maintainers' process. An outside contributor's PR can use a plain title such as `fix: description`, naming the issue in the body if there is one.

### Docs are part of the change

A change that adds a capability or supersedes a flow is not done until the docs describing it are updated in the same PR. Sweep:

- In-app help content
- Top-level READMEs touched by the change
- `.env.example` per the next subsection
- ADRs, for maintainers: status lines and open-questions sections drift hardest. The summary in `docs/adrs/README.md` is public; the ADR files are not, so an outside contributor names the decision in the PR instead.

Documentation rots silently. The only sustainable answer is "the PR that changed the thing also changed the docs."

### `.env.example` is the operator contract

Every env var that controls quality, performance, cost, or feature toggling MUST be documented in `.env.example` with a comment naming what it does, the default, and the unit if relevant.

Naming conventions:

- `MAX_<AGENT>_<METRIC>` for caps
- `<FEATURE>_ENABLED` for toggles
- Model selection vars suffixed `_MODEL`

Undocumented knobs rot — code and env names diverge silently. The dead `MAX_ASSERTION_RATIO` was caught only because someone audited; that audit shouldn't have been necessary.

### Adversarial review of your own change (before it is called done)

A change is not done when CI is green. Before calling it done, review your own work *assuming it fell short*, and look for where. Treat "I think it works" and "I think the tests cover it" as unverified until checked against running behavior. Specifically confirm:

- **No unapproved duplicate code paths.** Were any new code paths, fields, helpers, types, modules, or endpoints created that duplicate something that already existed? Duplication introduced without explicit sign-off is a defect to fix before the change is called done, not a follow-up. This is the single most important check: a second way to do a thing the system already does makes the system worse even when every test passes.
- **Existing domain objects fully leveraged.** The change goes through the existing domain modules and their repositories rather than reaching around them or reimplementing their lifecycle. A new path that re-derives what a domain object already owns is exactly the failure this gate exists to catch — route it through the owner instead.
- **Software best practices honored.** Layering is one-directional, names reflect what a module *is*, reuse beats copy-paste, user-facing strings are plain, and the change matches its file plan (or the plan was updated for the delta).
- **System better, not worse.** Net: is the codebase more coherent after this change than before — or did it accrete sprawl, indirection, a leak across layers, or a near-duplicate? If worse on any axis, fix it before closing.

Where the review finds a duplicate path or an under-leveraged domain object, prefer fixing it in the same change; if that genuinely exceeds scope, surface it explicitly rather than deferring it silently.

## Task-specific instructions

Follow these when doing the matching task; ignore them otherwise. Two review briefs, one for reviewing an issue (is this buildable?) and one for reviewing a pull request (did it do what the issue promised?), exist only in the maintainers' repository, where `CLAUDE.md` names them. Where they are absent, use the working agreements below.

## Working agreements worth stating up front

- **Check before claiming.** Cite `file:line` for any claim about the code, and open the file rather than inferring from a name. Say what you verified versus what you took on trust.
- **A prior decision is evidence.** Code that looks duplicated or oddly placed is often a documented choice — the rationale is usually in a comment beside it. Proposing to undo one is fine; doing it without citing what you are overturning is not.
- **Comment, do not edit, when reviewing.** Reviews go on the issue or PR as comments. A separate pass folds accepted items into the body; two writers on one body conflict.
