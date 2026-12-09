# Design decisions

This page sums up each of OttoTester's architecture decision records (ADRs): the choices that shape how the engine is built, and why. The full records are the team's working notes and are not published.

Each entry gives the record's number and title, whether the decision stands or what replaced it, and the decision with its main reason, as it holds today. Entries cover the engine. A record only about the hosted service's pricing or plans gets one line saying so.

Code comments cite these as "ADR 0034". The entry with that number is the one meant.

## 0001 No per-resource ACLs

**Partly replaced by ADR 0010.** The engine keeps no list of who may touch each single item (a per-resource access list). Access comes from two checks: is the user a member, and does their role allow the action in a fixed table. That keeps access simple to check and to audit. What changed is that a role no longer covers a whole organization. ADR 0010 gives each person a role per workspace. Rights on single items inside a workspace are still ruled out.

## 0002 No numeric or hierarchical role ordering

**Stands.** Roles are a fixed list of names with no built-in order. A permission table spells out what each role may do, action by action, and no role inherits another's rights. The roles are not a ladder: a reviewer is not simply a smaller tester, so an order would build in a false rule. ADR 0010 splits roles into an organization list and a workspace list. Workspace roles carry a rank only to pick the strongest when a person holds several grants.

## 0003 No permissions cached in JWT claims

**Stands.** The engine never reads a user's rights from a token. Browsers sign in with a session cookie that holds only a random id. On every request the server looks up the user, their memberships and their role in the database. Personal access tokens work the same way. A JWT (a signed token) that copied someone's rights would keep them after removal or demotion, until it expired. Looking rights up each time makes a change apply on the next request.

## 0004 Don't adopt LangChain or LangGraph yet

**Stands.** The agent pipeline is plain TypeScript we wrote, not LangChain or LangGraph. The main reason is control. A framework runs the loop and calls our code, so explaining why something happened means reasoning about its choices too. Also, most of the pipeline's work is setup like git, secrets and running Playwright, which a framework would not remove. Revisit if a run must survive a restart mid-step, or many different agent shapes appear.

## 0005 Adopt self-hosted Langfuse for agent observability

**Replaced by ADR 0009.** It had chosen a self-hosted Langfuse, with its own SDK, to record agent traces (each model call and tool call), token use and cost. ADR 0009 made Phoenix the default instead: one container rather than six, behind a tracing layer not tied to one tool. Langfuse can still be picked by a setting, over the same OpenTelemetry path, without its SDK.

## 0006 Hand-roll hint search, without LlamaIndex or a vector database

**Stands.** Agents get the saved hints most like their current task, through a search we build ourselves. Each hint stores an embedding (a list of numbers that captures its meaning) on its MongoDB record. The server compares those numbers directly, with no LlamaIndex and no vector database. The TypeScript LlamaIndex is no longer maintained, and each search covers only one variant's capped set of hints. One interface wraps the search, so a vector database can be swapped in later.

## 0007 HintExtractor scope is to generalize, not evaluate or measure

**Stands, amended.** Three jobs stay separate. A critic judges one artifact and passes or flags it. An auditor scores runs with numbers. The hint extractor turns finished test scripts into lasting rules (hints): failures, verified fixes, and scripts driven to a pass. It never learns from plans or unrun scripts. The amendment added passed scripts and made the analyzer the only part that saves a hint. Others only propose, and one final step applies a cap and a quality check.

## 0008 Layered architecture for the server

**Stands.** Server code lives in three layers, sorted by what each module is. Domain holds each kind of saved thing, with one module that stores it. Application holds this system's own work: agents, the pipeline and orchestration. Infrastructure holds plain building blocks any project would have, such as the database driver, email and tracing. Imports go one way: domain uses neither other layer, and infrastructure uses nothing above it. A flat folder had stopped showing where new code goes.

## 0009 Replace Langfuse with Arize Phoenix for agent observability

**Stands.** Agent traces go out over OpenTelemetry, the open standard for traces, behind a layer not tied to one tool. Phoenix is the default choice. It runs as one container, where Langfuse needed six, and lets you filter by agent and tool name. Cost and charts live in our own database, not the tracing tool. Sensitive values are masked before a trace leaves the server. A setting can send traces to Langfuse instead, or turn tracing off.

## 0010 Workspace-tier access model

**Stands.** Access has two levels. Organization roles (owner, admin, billing, member) run the organization. Workspace roles (admin, tester, reviewer) cover the work, so one person can hold different roles in different workspaces. Workspace access comes only from a grant, to a person or a team. The organization owner alone can act as admin in any workspace, and that is logged. With several grants the strongest wins, so adding one never removes access. Each logged action records which grant allowed it.

## 0011 Password policy

**Stands.** Passwords follow the US standard NIST SP 800-63B. They must be 8 to 64 characters, and any printable character is allowed. There are no rules forcing capitals, digits or symbols, and passwords never expire. Research shows those rules push people toward predictable patterns and reuse, while length matters most. Each new password is checked against Have I Been Pwned's leaked list, sending only the first five characters of its fingerprint (a hash). If that check cannot be reached, the password is accepted.

## 0012 Notification system

**Stands, amended.** Engine code tells users about something with one function call. The call saves a row to a queue in the database, and a background loop delivers it, for example by email or to the in-app bell. A crash loses nothing, and a slow mail server never slows the product. Each user picks which channels each event uses. The amendment made every event name its audience by role, checked on the settings screen, on save, and when sending. Account emails, such as password reset, skip this system and always send.

## 0013 Online help docs system

**Partly replaced by ADR 0023 and ADR 0038.** Help is written once, in Markdown, and appears in two places: a public docs site built with Starlight, and a help panel in the app. Starlight was chosen because it is free and keeps content in plain files. ADR 0023 moved where the content lives. In the hosted service, the help panel still fetches each topic from the live docs site, so a typo fix needs no app release. Under ADR 0038, a self-hosted install reads its own built-in copy of the docs instead.

## 0014 Auditor output scoring rubric

**Stands.** The auditor, an AI judge, grades each agent's output, one shape per stage. One question asks if the output aims at the right thing; the rest ask if it is built well. The judge notes what it saw before scoring; code checks known bad patterns first. Code findings count as fact and can cap a score. The plan-check cap hits a repair only for checks it removed. Plans and scripts are scored per test, and the overall score is a weighted average computed in code. The weak-check count is saved as `weakExpect`; telemetry keeps its older name until the receiver takes the new one. The auditor never stops a run.

## 0015 Build pipeline integration

**Stands.** A build pipeline (CI) starts a run through the API, then checks back for the result or gives a web address to call. The engine then posts a signed message there on each status change, retrying failed sends. The same event drives a reporter per provider that posts results on the pull request; only GitHub's exists. Suites and variants used by CI can be protected, deletes can be undone for a while, and a run against a deleted one gets a clear "gone" error. Detailed run settings stay in the app, not in the pipeline's files.

## 0016 Billing plan enforcement core

**Partly moved to the hosted service.** The engine keeps one rule from it. Every way a run can start, by hand, on a schedule, from CI or as a replay, passes one shared admission gate. That gate checks plan limits before the run is created, so no path can skip the check and a refused run leaves nothing behind. The limits come from one entitlement port. On a self-hosted install it allows everything. On the hosted service it asks the hosted account. Plans and their pricing belong to the hosted service.

## 0017 Superadmin grants live in the database

**Stands, amended.** A superadmin runs the whole install. Superadmin grants live in the database, and each admin request checks them fresh, so a removed grant stops working on the next request. The `INITIAL_SUPERADMINS` setting only seeds the first grants, and is ignored once any grant exists. The amendment made that seed also run after each new account is created, and, when the setting is blank, grant the earliest account. Every grant and removal goes in the audit log.

## 0018 CI trigger rules shared by every code host

**Stands, amended.** A trigger rule ties an event from a code host to a saved replay run, so tests start on their own. Every host's rules share one store with a field naming the host, so adding GitLab later means new parts, not a rewrite. Hosts send events to us; we never check for them on a timer. The amendment: GitHub rules fire when a deployment finishes and test the address just deployed, not the app's fixed address. Only GitHub is built.

## 0019 Integrations are owned at three levels

**Stands.** Each integration control lives at the level where people use it. The workspace owns the connection to GitHub and to Slack, exactly one of each; a team with two GitHub organizations uses two workspaces, so no code ever picks between connections. The app picks the repository it tracks and its default Slack channel. The variant, one environment of an app, owns its trigger rules and any notification overrides. Notifications fall back from variant to app to none.

## 0020 Deterministic system sign-in helper resolution

**Stands, amended.** A curated sign-in helper is a hand-written Playwright script for a known sign-in service such as Login.gov. Choosing it never waits on the AI planner, which often missed it. Before planning, fixed code matches known sign-in addresses to the catalog and installs the helper. While exploring, a check on each page load does the same, and blocks typing into a matched sign-in page. The amendments made matching stricter, skipping pages like help or logout, and remember a found address only after a sign-in succeeds.

## 0021 Login as a reusable auth capability

**Partly replaced by ADR 0022.** It had agents get past a sign-in wall by re-running the sign-in script, and had the planner label each test by where sign-in falls in its flow. Both are gone; ADR 0022 runs the curated script on the page the agent is already on. What stands is the replay path: a setup step signs in once per run, saves the browser session, and each signed-in test loads it.

## 0022 A curated sign-in recipe, run in place

**Stands, amended.** Each known sign-in service, such as Login.gov, has one curated script that admins can read in full. Replay runs it once as a setup step. When an agent hits the wall, the `sign_in_resolver` tool runs the same steps on the page it is on. Typing a sign-in by hand is refused when a curated script exists. The planner must not invent steps past a wall it could not cross. The amendment: steps all services share now come from one shared source.

## 0023 Relocate help content into the docs app

**Stands.** The help pages live inside the docs site's own app, and Starlight reads them in its normal way. That brings back features a workaround had lost, such as last-updated dates, and lets pages use Starlight components. Page addresses did not change. The repository's own docs folder holds the team's internal notes, not help pages. This replaces where ADR 0013 put the content.

## 0024 Retire the old embedded test data

**Stands.** The unified Test Data Set, one flat set per test read at run time with `readData`, is the only test data model. The older data stored inside each variant's record, and a loop where the generator fed itself values, were removed from the code. Their saved values were left in the database unread, not moved, because nothing relied on them. Uploaded files now go only through the Test Data Set. Saved sign-in credentials were never test data and stay.

## 0025 The plan catalog is the canonical pricing source

**Moved to the hosted service.** It covers the hosted service's plan catalog and pricing, and sets no rule for the engine.

## 0026 A plan change reassigns the plan in place

**Moved to the hosted service.** It covers how the hosted service changes a customer's plan, and sets no rule for the engine.

## 0027 No free plan, a trial of a paid plan instead

**Moved to the hosted service.** It covers the hosted service's trial and signup offer, and sets no rule for the engine.

## 0028 Operator-scoped tokens

**Stands.** Superadmin powers need a signed-in person who turns them on per request. An operator token is the one exception, for automation. Only a superadmin can make one. It reaches two routes, to launch a run with chosen models and read its results, and nothing else. Its power comes from its owner still being a superadmin, checked every request, never from a flag on the token, which anyone could set.

## 0029 Credit packs are a managed catalog

**Moved to the hosted service.** It covers how the hosted service sold AI credit, and sets no rule for the engine.

## 0030 Per-customer single sign-on

**Stands.** Each customer connects its own identity provider, the service that signs its people in. The customer's own owner or admin sets it up, not the people running the install, so the secret stays with the customer. Before the connection takes effect, the customer must prove it owns the email domain by adding a DNS record. Otherwise one customer could send another's people to a sign-in page it controls. A person's first sign-in makes them a reviewer, with read access to the workspaces their admin chose.

## 0031 What crosses the line from an install we do not run

**Stands.** An install we do not run never sends us its app content. It may send run measurements, times, model names, version numbers and random ids made only for telemetry. They are anonymous only for an install that doesn't use OttoCloud for models. It never sends prompts, page content, app names, target addresses or file paths. One outbound port in the engine sends everything, so a reader checks one module instead of trusting the whole codebase. The one exception is AI calls an install chooses to buy from the hosted service, since carrying prompts is that service. Analytics about a customer's own runs stay in the engine.

## 0032 One semantic-dedup component across generation and proposal

**Stands, amended.** One check removes near-duplicate tests, both when the planner writes tests and when tests are proposed from documents or issues. It compares meaning-based fingerprints and sends close pairs to an AI judge. Only a "same" verdict drops one. Both stages share one switch and threshold, so they never disagree. A failure keeps everything, since an extra test beats a lost one. The amendment: re-reading a source keeps a proposed test that a test was built from, and drops the new match.

## 0033 What a customer is in the hosted service, and how an install proves who it is

**Partly moved to the hosted service.** The engine keeps its rules. An install's identity, its account and its key are three separate values, and none does another's job. The install id is public and needs no account. The account id is public and says who pays. The key is secret, proves the install may spend, and can be replaced, so it is never used as an identifier or written to a log. The engine stores and sends only the key. Organizations and workspaces stay in the engine.

## 0034 A product operation goes through the API, including ours

**Stands.** Anything we ship that does something a user could do in the product does it through the API, with a credential and a permission, like a customer's own automation. The test is whether a customer could reasonably want to do it from their own tools. A script that goes around permissions for one job becomes hidden machinery the product never offers. Named exceptions: stored-data updates, repair jobs, install setup, account recovery when no one can sign in, one outside mirror, and a read-only check of our token counts, which moves behind the API if users ever need it.

## 0035 A local embedding model is the default

**Stands, amended.** Embeddings, number fingerprints used to find similar text, come from a small local model, all-MiniLM-L6-v2, needing no key or network. So an install works with one AI key, and an on-premises install keeps its text inside. A hosted model is one setting away. Each model gets its own duplicate threshold, since one model's number is wrong for another. The amendment changed only the serving program. It runs on more machines, ships with the model, and uses a cautious threshold until re-measured.

## 0036 Issue trackers plug in through the registry

**Stands.** Everything that differs between issue trackers lives in the tracker's entry in one list, the registry: how it signs in, the language of the filter picking issues to import, what its errors mean, and its words on screen. The shared import, stored data and screens never name a tracker, so adding one means no edits there. A tracker without a secret stores none. A failed sync saves a fixed reason, never the raw error text, which can carry private details.

## 0037 The hosted service serves everyone from one address

**Stands.** It covers where the hosted service is served from. For the engine it sets one rule: an install talks to the hosted service's production address unless a single setting points it elsewhere, such as at a test copy.

## 0038 The self-hosted app image carries its own copy of the docs

**Stands.** The self-hosted app image includes the docs site, built from the same commit as the app, and serves it at /docs/ on the install's own address. Its help panel reads that copy. So the docs match the installed version, work on a closed network, and contact no outside site. A docs fix reaches self-hosters with their next release. This replaces ADR 0013's live-site rule for the self-hosted image only. The hosted service still reads the live site.

## 0039 A run's cost has one owner, its RunMetrics record

**Stands.** A finished run's cost is worked out once, by one calculation, computeRunCostCents, and saved once, on the run's RunMetrics record. Every reader takes it from there. Work outside a run uses the same calculation. Two calculations had disagreed on cached prompt tokens, so a run could show one cost and be charged another. A charge reported after the run ends, for a call the engine gave up on, is added once to that record and the organization's spend.

## 0040 Tests link to a saved login by its id and fixed key

**Stands.** Each saved login has a fixed key: its role name when first saved. Tests and setup steps store that key and the login's id, and the sign-in file and setting names come from the key. The role name is a label a person can edit. Matching on the name meant fixing a role's typo cut loose every test using it. One lookup tries the key, then the current name, so every path finds the same login.

## 0041 A test that needs data first requires a prerequisite test

**Stands.** A test that needs data first lists a state under Requires, such as employee:active. An ordinary test that makes it lists it under Provides. There is no separate kind of setup. The planner does all the linking and refuses broken links. The run orders tests by these links, so a failed prerequisite skips only the tests needing it. Sign-in works the same way: a run signs in only as its tests need, and a failed sign-in skips only those tests. The generator runs a test's prerequisites before exploring it. Unlinked setup tests ran in no set order, so tests needing data rarely passed.

## 0042 Coding agents connect by signing in through the browser

**Stands.** Making a token and pasting it into an agent's settings is the step people get wrong, and coding agents expect OAuth, a standard way to let an app sign in for you. So an agent connects with only the install's address. It registers itself, and the person approves it on one screen every time, picking its workspaces. It gets an ordinary personal access token, marked as an agent's. The mark only removes power: no install-wide admin rights, and it lapses after 90 days unused. Pasted tokens still work.

## 0043 Migrating a team's Playwright suite into native OttoTester tests

**Partly replaced by ADR 0044.** A suite can be a source of proposed tests, read and never run. An AI reader turns each test block or file into one proposed test keeping every check, two where it runs signed in and signed out, or says why not. Picked ones become native tests checking what the team's do, signed in as they are, held by one comparison. The writer and healer see the team's code, secrets replaced where recognized. Not held: a check in a helper may be put under a condition, which the run's log counts; an action's condition; the text looked for; each item of a list.

## 0044 Migrating a team's Playwright tests as they are, on a landing format

**Stands.** Suites keep checks in shared helpers, which a rewritten test loses, so a team's tests can also come in as they are. A migration made per customer puts a suite in a landing format: its tests, helpers, settings, secrets, packages and run profile. OttoTester checks it on the way in, including a scan for vulnerable packages and risky code, then runs it as the team does, limited to the app. Every install offers it. A skipped test counts as not run, a retry pass as flaky. No secret reaches a log or report, and the healer never edits helpers. On a trial, 29 tests passed.
## 0045 Poor input is stopped where it enters, by one set of checks per kind of thing

**Stands.** Plans, proposed tests and scripts each have one set of checks, written once, each marked stop or record. Agents run it at their finish step and are sent back to fix what it stops; when tries run out, the failing work is left out. A weak check a person types in a run's request is kept as written and scored, unless the template allows replacing it. Anything else a person saves is saved, scored low and shown on the Tests page. The auditor uses the same checks. Logs never copy the failing text. A fuzzy match may record, never refuse.

## 0046 No copyleft packages, and notices built from what ships

**Stands.** No GPL, AGPL or LGPL npm package in any workspace, development tools included. A fail-closed check passes only listed licenses; anything else needs a reviewed override, which lapses if the package's license changes. Each image and docs build generates its notices from the packages it installs, never a committed copy. Programs installed outside npm, such as Git and the test browsers, are outside the rule and listed. Framework detection uses our own signatures.

## 0047 Supplier differences live in the supplier's adapter

**Stands.** When one AI supplier treats a request differently from the others, the fix goes in that supplier's adapter in the shared model-call code, as one small, named fix with its own tests. Agent code never names a supplier. The hosted gateway stays a plain router: its adapter carries the same fixes as the supplier its requests end up at. A fix reacts to what the supplier refuses rather than keeping a list of models, changes and resends a request at most once, and says in the run log when it does.

## 0048 What the run log records

**Stands.** The run log says what happened to each test in fixed words a tester can filter on. Every line a tester reads has a stage word and a result word. Lines also give the test's name and step, a fixed reason and what to do next, and usernames, since a result can depend on who signed in. Its words never hold secrets, Test Data marked secret, the AI's own text, supplier error text, server paths or internal ids. Anything raw needed for debugging goes to the server's own debug files: the agent's, or the run's `run-debug.log`. Secrets are masked by exact match before a line is saved or sent live, except a secret one character long, which would match almost every line.
