# Architecture

Index of OttoTester subsystems. This page is just the map, and is kept thin on purpose.

---

## Top-level shape

OttoTester is a monorepo (pnpm + turborepo) with two deployable apps and two helper packages:

```
apps/
├── frontend/   @ottotester/frontend  — Vite + React + react-router + Tailwind/shadcn
└── server/     @ottotester/server    — Express + Mongoose; MongoDB, Playwright runner
packages/
├── shared-types/   @ottotester/shared-types   — types shared between frontend + server
└── shared-config/  @ottotester/shared-config  — tsconfig.base.json + lint config
```

The frontend is a single-page app talking to the backend over REST + WebSocket. The backend persists everything in MongoDB. Test runs spawn Playwright via `@playwright/mcp` (Model Context Protocol) so the agent can drive a real browser.

## Subsystems

### Tenancy & access control

- **Workspace tenancy** — every user-data collection carries a `workspaceId`; routes scoped under `/api/workspaces/:workspaceId/...`. One workspace exists today (`"Demos and Tests"`); multi-workspace lands with auth.
- **Auth + multi-user + RBAC** — Better Auth with the Organization plugin; `Workspace.id === Organization.id`.
- **Credential encryption at rest** — `password`, `token`, `totpSecret`, `clientSecret` encrypted with AES-256-GCM under a single `MASTER_KEY` env var, stored as `enc:v1:<base64>` envelopes.

### Test data

- **Test data model + credentials** — credentials, shared sets, per-test-case rows; all variant-scoped.
- **Pre-canned login library** — curated Login.gov / Okta / etc. fixture templates.

### Test cases, plans, scripts

- **Fixtures as first-class test cases** — login is a TestCase tagged `type='fixture'`; dependent tests declare a `dependencies` reference. Playwright's setup-project pattern sequences them.
- **MCP script persistence** — generated Playwright scripts are stored in their own `TestScript` collection, joined to TestCase by id.
- **Variant scan** — first-run automatic crawl of a variant URL to populate baseline metadata.

### Learning loop

- **Hints model** — each Hint is an extracted insight from a healer fix or analyzer pass; lives in its own `hints` collection (renamed from `lessons`).
- **Per-variant scoping** — hints are scoped to a variant, not global.
- **Retrieval** — see [ADR 0006](adrs/README.md#0006-hand-roll-hint-search-without-llamaindex-or-a-vector-database) for why hint retrieval is hand-rolled (in-Mongo cosine via `MongoHintRetriever`) rather than backed by LlamaIndex.TS or a dedicated vector DB.

### Execution & operations

- **Scheduled runs** — cron-driven replay of saved templates.
- **Agent token cost accounting** — observability for OpenAI spend per run / per phase.

### Reporting & analytics

Two distinct surfaces, deliberately separate — different data planes, audiences, and trust tiers:

- **Test reporting** (customer) — everything about how well an application or variant is tested: the "Reports" menu (pass-rate trends, triage buckets, flaky tests, per-run drill-down) and coverage (`application/testReporting/coverage/`). Read-only queries live in `application/testReporting/` over the `TestExecution` / `RunExecutionSummary` collections; the HTTP surface for run reports and the coverage trend is `routes/testReporting.ts` (mounted under `/api/runs`, workspace-scoped), and current coverage is served from the application routes in `routes/applications.ts`; the UI is `apps/frontend/src/pages/dashboard/`. Customer-facing.
- **BI / analytics** (operator) — the Global Admin → Analytics surface: a cross-org intelligence platform spanning granular run metrics through highly summarized rollups. `application/bi/` shapes the charts; `infrastructure/bi/` owns the `RunMetrics` / `RunScore` repositories; `routes/bi.ts` mounts it at `/api/admin/bi/*` behind `requireSuperadmin`. Operator-only.

The trust boundary is the route mount, not the service. `application/bi/` answers questions about the agents and runs (cost, model usage, quality scores), never about how well an application is tested. Coverage and other test reporting belong in `application/testReporting/`, even when their data is stored in the analytics database. Exposing a workspace-scoped subset of BI to customers would be a second mount, not a move.

### Build & developer environment

- **Monorepo (pnpm + turborepo)** — the layout above, with Docker for the local stack.
- **Pre-start `MASTER_KEY` check** — `predev` hook that fails fast with a friendly error if the env var is missing. See `scripts/check-master-key.mjs` and `.env.example`.

## Server module layering

`apps/server/src/` is structured as three layers — `domain/`, `application/`, `infrastructure/`. The decision rationale is in [ADR 0008](adrs/README.md#0008-layered-architecture-for-the-server); this section documents what's where and why.

### The three layers

**`domain/`** — entities and their persistence. Each entity owns the rules about its own lifecycle: how it's stored, how cascades fire when it's deleted, how its invariants are validated.

**`application/`** — orchestration, agent runners, pipeline phases, use cases. This layer composes domain modules to do work.

**`infrastructure/`** — cross-cutting services that the rest of the codebase consumes but doesn't own.

The folders themselves are the list of modules; this page does not keep a copy.

### Module pattern

Each domain module aims for the same shape: a public `index.ts` re-exporting only what callers need, a repository file that's the single import site for the entity's Mongoose model, helpers split by concern, and an `__tests__/` subdirectory holding unit tests. `domain/hints/` is the precedent — every other domain module being cut from the same cloth in Phase 2 should mirror its structure (repository → matchers → upsert → retrieval → public index).

The mental shorthand: **a domain module hides its model**. Routes, agents, and other call sites import from the module's public surface, not directly from `db/models/`.

### Import discipline

Imports are one-directional:

- `domain/` imports from nothing inside the layered tree (only `db/`, `types/`, and external packages).
- `application/` imports from `domain/` and `infrastructure/`.
- `infrastructure/` imports from nothing inside the layered tree.

This direction matters: when you find yourself wanting to import an `application/` module from `domain/`, that's the signal to stop and ask whether the dependency is actually shaped as you think — usually the answer is to lift the shared piece into a smaller `domain/` or `infrastructure/` module rather than invert the direction.

##### Pragmatic exception: materialized-projection infrastructure

A small set of infrastructure modules legitimately need to read domain state. They aren't pure primitives (file system, database driver, network client) — they're **derived views** of the source of truth: an audit log, a search index, a cache mirror, or in our case the per-app git mirror under `infrastructure/git/` that materializes test artifacts as canonical files for versioning and devtools. By definition, a "keep this view in sync with the source of truth" module has to read the source of truth.

For these modules only, an `infrastructure/X` → `domain/Y` import is acceptable. The criterion isn't "the import is convenient" — it's "this module's whole purpose is to mirror domain state, and reading domain repositories is intrinsic to that purpose." Pure-primitive infrastructure (`infrastructure/llm/`, `infrastructure/email/`, `infrastructure/auth/`, etc.) is still bound by the strict one-directional rule.

A second instance — `infrastructure/testdata/substituter.ts`, which read from `domain/testData/` to rewrite Playwright spec files at execution time — was resolved by relocating the substituter to `domain/testScripts/substituter.ts`. Substitution is fundamentally a script-side concern that consumes test data, so its natural home is in domain/testScripts/, where the read of `domain/testData/` becomes a normal intra-domain import.

The current git mirror is now the only known instance of this pattern in the codebase, and it's transient. Two planned changes would dissolve it:

- Export test artifacts to customer-owned external git providers (GitHub/GitLab/Bitbucket). Customers' own repos become the artifact mirror; the orchestration moves to `application/repoSync/`. Domain emits events; application translates to provider API calls.
- Replace the bespoke per-app git mirror with a Gitea-backed implementation. Same orchestration shape under the hood; `infrastructure/git/` shrinks to thin git-client primitives.

Once both land, the runtime workspace (Playwright tmp dir hydrated from Mongo) and the artifact mirror (external customer repo or default Gitea) become independent mechanisms appropriate to each role. The `infrastructure → domain` exception goes away naturally — not because we papered over it, but because the underlying conflation that drove it has been split.

Until then: this is a documented exception in the layering rule, not a violation. New `infrastructure/X` → `domain/Y` imports outside the existing git-mirror surface should be paused for design review — they're a strong signal you're either creating a new materialized projection (legitimate) or papering over a missed dependency inversion (not).

#### Path aliases

Every import in `apps/server/src/` uses the `@server/*` alias rather than relative `../../` paths. The alias maps to `apps/server/src/*` and is resolved at every stage:

- **Typecheck** (`tsc`) — via `compilerOptions.paths` in `apps/server/tsconfig.json`
- **Dev** (`tsx watch`) — `tsx` reads tsconfig paths natively
- **Tests** (`vitest`) — via `resolve.alias` in `apps/server/vitest.config.ts`
- **Build** (`esbuild`) — via the `tsconfig` option in `apps/server/scripts/build.mjs`

Examples:

```ts
// allowed — alias, depth-independent
import { extractor } from '@server/domain/hints/extractor.js'
import { getAuth } from '@server/infrastructure/auth/betterAuth.js'

// allowed — same-directory relative
import { compose } from './compose.js'

// disallowed — relative parent traversal (re-rewriting `../../foo` whenever
// the file moves a level is exactly what aliases prevent)
import { extractor } from '../../domain/hints/extractor.js'
```

The keep-it-relative carve-out is **strict same-directory imports** (`./foo.js`) — these are depth-independent and idiomatic for intra-module helpers. Anything that traverses upward must use the alias.

### What stays at top level

Three directories live above the three layers:

- **`routes/`** — Express HTTP route handlers. They compose application + domain + infrastructure to handle a request. Routes are not a layer; they're the *entry surface* into the rest of the code, and they cluster naturally by HTTP path rather than by domain. Phase 1 deliberately leaves them flat.
- **`db/`** — Mongoose models and the repositories that aren't yet attached to a domain module. Long-term, every model wants to live behind a domain module's public surface — but that migration is per-entity, not bulk.
- **`types/`** — TypeScript types shared across multiple files in the server, none of which feel like they own a domain.

`index.ts` (the server entry point) and a handful of top-level files (Dockerfile, vitest config, etc.) also stay flat.

### What's not yet enforced

This restructure is mechanical: it moves files and rewrites imports, nothing more. The architectural principle in CLAUDE.md ("domain objects belong to one module") is fully realized for `Hint`, `TestScript`, `TestSuite`, `TestRun` + `TestRunLog`, `SystemFixture`, and `Variant` today — their models are imported only by `domain/hints/hintRepository.ts`, `domain/testScripts/scriptRepository.ts`, `domain/testSuites/suiteRepository.ts`, `domain/testRuns/{runRepository,runLogRepository}.ts`, `domain/systemFixtures/fixtureRepository.ts`, and `domain/variants/variantRepository.ts` respectively, and every other call site goes through the module's public surface.

Other entities are mid-migration:

- **`TestCase` / `TestPlan`** — partially scoped. `db/models/` still holds the Mongoose model, and several call sites import the model directly. An earlier pass split `domain/planning/` into per-entity `domain/testCases/` and `domain/testPlans/` modules; the remaining tightening is to push the last direct-model call sites through the repos.
- **`Org` / `Workspace`** — repositories live in `domain/orgs/orgRepository.ts` and `domain/workspaces/workspaceRepository.ts` (relocated from `db/`). The remaining tightening is the surface-widening sweep — several call sites still import the `Org` and `Workspace` models directly rather than going through the repos.
- **`Application` / `OrganizationSettings`** — repositories live in `domain/applications/applicationRepository.ts` and `domain/orgs/settings/orgSettingsRepository.ts` (moved under the `orgs/` umbrella by the folder-consolidation refactor). Adding them moved the three direct-import call sites for each (route + dispatcher + issueTracking type-import for `Application`; route + budgets resolver + resolver test for `OrganizationSettings`). The remaining tightening is the surface-widening sweep for `Application` — the pipeline orchestrator, the issue reporter, the app-context promoter, the per-app git repo, the test-case cascade, and root `index.ts` still pull `Application` through the `db/models/index.js` barrel.

The intent is **to converge**, not to enforce instantly. Adding a new entity? Build it as a `domain/` module from day one. Touching an existing model with sprawl? Extract the lifecycle logic into a repository in the same change.

## Cross-cutting principles

A few patterns run across the codebase:

- **No half-wired features**: every feature is traced end-to-end before being declared shipped.
- **YAGNI**: features build for current needs, not speculative future ones (e.g., monorepo at 2 apps, not 5; shared-types empty until a real shared shape lands).
- **Boot migrations are idempotent and additive**: the server runs four migrations on every startup (system fixtures, default workspace, credential encryption, auth-binding); each is a no-op when its work is already done.
- **A product operation goes through the API**: anything shipped here that does something a user could do in the product does it through the API with a credential and a permission, the same way a customer's automation would. Installation and data lifecycle are the exception, named one by one in [ADR 0034](adrs/README.md#0034-a-product-operation-goes-through-the-api-including-ours).
- **Server-side decryption boundary**: encrypted credential fields are decrypted at exactly one place (`normalizeStep` in `apps/server/src/db/models/TestData.ts`); every read path goes through it.

## What's NOT here

This page deliberately doesn't:
- Show data model diagrams.
- Track in-flight work (use the GitHub issue tracker for that).
- Document the Playwright/MCP integration in detail (see the `application/mcp/` and `infrastructure/playwright/` folders + tool definitions).

For the development environment setup and daily workflow, see the root `README.md`.
