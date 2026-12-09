# Contributing to OttoTester

This is for changing the code: running OttoTester from a clone, how the code is organized, and common development tasks. To install and use OttoTester, see the [README](README.md); that needs only Docker.

The rules for the code itself, such as how it is layered, the plain words every screen uses and how to make a change without duplicating what exists, are in [AGENTS.md](AGENTS.md), for people and coding agents alike. Read it before your first change.

Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).

> **Out of scope:** deploying to a cloud host.

## Prerequisites

- **Node.js 26.13.1+** (use [nvm](https://github.com/nvm-sh/nvm) or [nvm-windows](https://github.com/coreybutler/nvm-windows) to manage versions; the repo's `.nvmrc` holds the version CI and Cloudflare Pages use, so `nvm use` in the repo root matches them).
- **pnpm 12+** — install with `npm install -g pnpm@12`. The repo's `packageManager` field specifies the exact version. If you have pnpm 10 installed, upgrade it with that same command: pnpm 10 can't switch itself to pnpm 12 on Windows.
- **Docker Desktop** — used for the local MongoDB instance (and the backend dev container, currently). Compose v2 (`docker compose ...`, no hyphen).
- **OpenSSL** (or any base64-capable tool) — for generating the two 32-byte secrets once. Git Bash on Windows ships it; Linux/macOS have it built in.
- **An API key from one of the supported model suppliers** with access to the model you want (default: `gpt-5.4-mini`). One key is enough. Search over your hints and past tests is handled by a small model in the `embeddings` container, which starts with everything else and needs no key and no account. To point a supplier at a different address, for a proxy or a self-hosted stand-in, set `MODEL_BASE_URL_<SUPPLIER>`.

## One-time setup

```bash
git clone https://github.com/ottotester-ai/ottotester.git
cd ottotester
node install-otto.mjs
```

That is the whole thing. It checks Node, Docker, pnpm and the ports, and
lists every problem it finds before it stops, so you can fix them all in
one go. Then it installs dependencies. Once they are in, it asks one
question (where should the AI models come from), writes your two
secrets, takes the key you paste and checks it works by asking that
provider what models it offers, then starts the containers and opens the
browser on the running product.

The first part needs only Node. It runs on a fresh clone before anything
else is installed, because it uses only what Node ships with. Without Node
it cannot start at all, and your shell's "command not found" is all you
will see. If it stops, it says what went wrong and whether anything was
saved. Because dependencies install first, the question comes after a
short wait rather than right away.

The last thing it does is start OttoTester and leave it running, the same
as `pnpm dev`. Press Ctrl-C to stop it.

**If you do not have a key from any AI provider**, pick OttoCloud, the
first option. It tells you where to sign up and what to copy back.

**Nothing is overwritten without asking.** Run it again any time; it
leaves a secret or a key that is already set alone unless you say to
replace it.

<details>
<summary>Setting it up by hand instead</summary>

The installer does nothing you cannot do yourself, and the steps below
are what it runs.

```bash
# 1. Copy the env template
cp .env.example .env

# 2. Set a key for whichever supplier you use, as MODEL_API_KEY_<SUPPLIER>,
#    and set DEFAULT_MODEL to a model that supplier serves, such as
#    anthropic:claude-3-5-haiku-20241022. The key says you may call them;
#    DEFAULT_MODEL says who to call. The server will not start without it.
#
#    One supplier key is all you need. Embeddings, which power search over
#    your hints and past tests, are produced locally and cost nothing.

# 3. Generate the two secrets (32 bytes base64 each). PICK ONE tool, run
#    it TWICE, and use a different output for each:
openssl rand -base64 32
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
# Paste one as MASTER_KEY and the other as BETTER_AUTH_SECRET.
# Back both up to your password manager. If MASTER_KEY is lost, every
# encrypted credential is permanently unrecoverable. If
# BETTER_AUTH_SECRET is lost, everyone is signed out.

# 4. Install dependencies, check the config, start the stack
pnpm install
pnpm run check:env
pnpm stack:restart
```

</details>

> Restart the stack with `pnpm stack:restart`. Plain `pnpm restart` is a pnpm built-in that would run `stop` first and take the stack down, so it stops at once and says to use `pnpm stack:restart`.

> When `.env.example` gains new knobs after a pull, run `pnpm env:sync` to append the missing keys to your local `.env` (preserves your existing values; adds a `# TODO: fill in` marker on placeholder values). `pnpm env:sync:dry-run` previews the changes without writing.

> When `package.json` or `pnpm-lock.yaml` change after a pull, run **`pnpm install`** (host) AND **`pnpm run rebuild`** (container). The host install refreshes the workspace `node_modules` that Vite reads for frontend serving; the container rebuild refreshes the backend's `node_modules` baked into the docker image. Either alone is insufficient — the symptom of a missing host install is Vite reporting `Failed to resolve import "X"` in the browser overlay; the symptom of a missing container rebuild is `Cannot find package 'X'` in the backend container log at boot.

## Your first passing test

If you do not already have an application to test, the repository ships one:
OrangeHRM, in a single container, behind a compose profile. It does not start
with the normal stack.

```bash
# 1. Start the stack WITH the demo application. First boot installs it and
#    takes a few minutes; after that it is quick.
COMPOSE_PROFILES=demo pnpm stack:restart

# 2. Sign up at http://localhost:8090. That creates your organization and your
#    first workspace. Then mint a token under Account Settings → API tokens.

# 3. Point a workspace at the demo app.
OTTO_TOKEN=<your token> pnpm demo

# 4. Run it. In OttoTester open the application "OrangeHRM demo", go to its
#    run templates, and start "OrangeHRM demo — seeded generation".
#    `pnpm demo` prints that template id too, if you would rather go
#    straight to it.
```

When the run finishes you have a real Playwright spec on disk and a result you
can open. The tests are yours: you can read and change them, and you can export
them. And hopefully soon, you will be able to run them as well using
`npx playwright test`.

`pnpm demo` creates two run templates. The generation one plans, writes and
runs tests from nothing. The second, "seeded generate-only", rewrites tests for
cases that already exist, which is the faster loop once you have some.

The demo application is at <http://localhost:8080>, and you sign in to it as
`Admin` / `Ohrm@1423`. Those are OrangeHRM's own installer defaults, not ours.

Two addresses, and the difference matters. You open `http://localhost:8080`.
OttoTester reaches the same app at `http://demo`, because the backend runs in a
container where `localhost` means that container itself. `pnpm demo` seeds the
second address, which is why a run can reach it and your browser cannot use it.

Steps 2 and 3 are done in a browser rather than on the command line, on
purpose: creating an account is the app's job, and a command that did it too
would be a second way to make one.

To put the demo app back to a clean state between runs:

```bash
docker exec ottotester-demo ohrm-reset
```

## Seeding your own application

Once the stack is up, sign up in the app — that creates your organization and
your first workspace. Then mint a token under **Account Settings → API tokens**
and seed an app to test against:

```bash
OTTO_TOKEN=<your token> pnpm --filter @ottotester/server exec tsx   src/scripts/seedWorkspace.ts   --app-name "My app" --base-url http://localhost:8080 --password '<app password>'
```

It creates an application, a variant, a sign-in credential and two run
templates, through the same API your own scripts would use. It resolves the
workspace from your token; pass `--workspace <id>` when you can reach more
than one.

Signing up first is deliberate: creating the account is the app's job, and a
seeder that did it too would be a second way to make one.

## Running locally

```bash
pnpm run dev
```

This launches turborepo's TUI with two panes:

- **`@ottotester/frontend`** — Vite on `http://localhost:8090`
- **`@ottotester/server`** — Backend in Docker (Mongo + Express) on `http://localhost:3002`

Use arrow keys (or number keys) to navigate panes. Ctrl-C stops everything.

> **Windows note**: turbo's TUI needs a real terminal. Git Bash's MSYS PTY emulation isn't fully compatible — you'll get streaming output instead of panes. Run from **Windows Terminal**, **PowerShell**, **cmd**, or wrap with **`winpty pnpm run dev`** to get the full TUI.

### First-run boot migrations

On first server start (and every subsequent start, idempotently), the backend runs four migrations:

1. `[systemFixtures]` — seeds the pre-canned login library (Login.gov, etc.)
2. `[workspace]` — creates the `"Demos and Tests"` workspace and stamps `workspaceId` on every existing record
3. `[crypto]` — encrypts plaintext credential bearer fields (`password`, `token`, `totpSecret`, `clientSecret`)
4. `[authBinding]` — folds legacy per-credential auth bindings into the variant-level binding

You'll see the summary in the server pane:

```
[systemFixtures] seed complete: 2 upserted, 0 orphan(s)
[workspace] migration complete: workspaceId=...
[crypto] credential encryption migration complete: ...
[authBinding] migration complete: ...
```

### Tracing: Phoenix or Langfuse

Every test run sends one trace to one tracing tool: the run's top span, its planning, generation and healing phases, each agent inside them, every model call with tokens and latency, and every browser tool call. `TRACING_TOOL` picks the tool: `phoenix` (the dev stack's default), `langfuse`, or `off`. Only the named tool's settings are read. Global Admin → Observability shows which tool is on and links each recent run to its trace. Each tool is an adapter in `infrastructure/observability/`; the one list of them is `tracingTools.ts`.

- **Phoenix (default):** `pnpm run dev` starts a single-container Arize Phoenix beside the backend. UI at `http://localhost:6006`, no login in dev. Settings: `PHOENIX_ENDPOINT` (default `http://phoenix:6006` inside compose), `PHOENIX_API_KEY` (empty in dev), `PHOENIX_PROJECT` (default `ottotester`), `PHOENIX_PUBLIC_URL` (the browser address for links). History lives in the `phoenix-data` volume.
- **Langfuse:** set `TRACING_TOOL=langfuse` in `.env` and run `COMPOSE_PROFILES=langfuse pnpm stack:restart`. That starts Langfuse's web page, worker, Postgres, ClickHouse and Redis, plus SeaweedFS for its files. It opens at `http://localhost:3300`; sign in as `dev@ottotester.local` with `ottotester-local-only`. The project and keys are made on first start and the compose file already points the backend at them, so the `LANGFUSE_*` lines in `.env` can stay empty.
- **Turning tracing off:** set `TRACING_TOOL=off`. Blanking `PHOENIX_ENDPOINT` alone no longer does it: the dev stack names Phoenix, so a blank address only makes the server log that the setting is missing. `pnpm --filter @ottotester/server dev:local` starts no tracing container either.
- **Redaction:** credentials registered at run start are scrubbed by an OTel `SpanProcessor` before any tool sees a span (`piiRedactionProcessor.ts`). Only the agent trace is exported; web and database spans are filtered out.
- **Cost:** Phoenix uses about 200 MB of RAM; the Langfuse profile much more. Stop with `pnpm run stop` when not testing. Token counts go to the tool; dollar cost is computed in-app from Mongo, not by the tool.

See `docs/adrs/README.md#0009-replace-langfuse-with-arize-phoenix-for-agent-observability` for why Phoenix replaced the earlier Langfuse SDK; Langfuse is back as an OpenTelemetry destination, with no SDK.

### Error tracking — Sentry SaaS

The backend + frontend wire `@sentry/node` and `@sentry/react` through the errorReporter adapter so error capture, fingerprint dedup, frequency tracking, and auto-issue creation happen against Sentry SaaS. The tracing tool (Phoenix or Langfuse) continues to own LLM/agent trace context; Sentry owns the orthogonal error-triage job. The two surfaces cross-link via OTel trace IDs — a captured event carries a `trace_id` tag, and with a tracing tool on, `trace_tool` and `trace_url` tags that link to the run's trace.

- **Toggling on:** set `ERROR_REPORTER_ENABLED=true`, `ERROR_REPORTER_PROVIDER=sentry-saas`, and paste DSNs into `SENTRY_DSN_BACKEND` + `VITE_SENTRY_DSN`. Frontend has parallel `VITE_ERROR_REPORTER_*` toggles. Default is OFF — a deploy that forgets the env vars ships safe, with the adapter in no-op mode (`captureException` logs to `console.warn` only).
- **Configuration:** `SENTRY_ENVIRONMENT` is `local` / `dev` / `prod` (short forms — codebase convention); `SENTRY_RELEASE` is computed from `git describe` at build time.
- **GitHub integration:** configure once from Sentry's project settings under Integrations → GitHub; auto-files an issue on each new fingerprint with labels `type:bug`, `env:<dev|prod>`, plus an area label inferred from the `component` tag the backend stamps. Dedup: a repeat fingerprint on an open issue posts a count comment instead of filing a duplicate.
- **Privacy:** the backend SDK runs a `beforeSend` scrub that strips auth headers, credential body fields, and registered runtime bearers (the same registry the trace export uses) before any event leaves the process. Request-body capture is disabled by default.
- **Disabling:** set `ERROR_REPORTER_ENABLED=false` (the default) and restart. The adapter no-ops; no network traffic, no SDK init.
- **Swappability:** the adapter contract test pins the `provider | 'none'` enum surface. A future provider (Highlight, PostHog, Bugsnag) gets a new branch in the adapter; app code stays unchanged.

Smoke test once wired: `curl http://localhost:3002/api/dev/error-smoke` (dev-only route gated on `NODE_ENV !== 'production'`) — a fingerprinted event lands in the configured Sentry project within a second, and the GitHub integration files an issue with the deep-link.

### Other useful scripts

| Command | What it does |
|---|---|
| `pnpm run dev:frontend` | Vite only (no backend). Useful when you want frontend-only iteration and the backend is already up. |
| `pnpm run dev:backend` | Docker compose up (no frontend). |
| `pnpm exec turbo run build` | Build both apps (cached + parallelized). |
| `pnpm exec turbo run typecheck` | Typecheck all packages. |
| `pnpm exec turbo run lint` | Lint all packages. |
| `pnpm install` + `pnpm run rebuild` | Refresh deps after a pull that touches `package.json` or `pnpm-lock.yaml`. Install gives Vite (host) the new deps; rebuild bakes them into the backend docker image. Run both — see the callout under [One-time setup](#one-time-setup). |
| `pnpm run stop` | Stop docker containers. |
| `pnpm run stop && pnpm run dev` | Apply a changed `.env` value. Restarts both Vite (host) and the backend container so both re-read `.env`. **Note:** `pnpm stack:restart` is NOT sufficient — it only recreates the docker containers, leaving the host-side Vite process on the old env values. |
| `pnpm run check:env` | Validate the `MASTER_KEY` and `BETTER_AUTH_SECRET` shapes. Run this if `dev` fails to boot. |

## Project structure

```
ottotester/
├── apps/
│   ├── frontend/        @ottotester/frontend  — React + Vite SPA
│   └── server/          @ottotester/server    — Express + Mongoose + Playwright
├── packages/
│   ├── shared-types/    @ottotester/shared-types
│   └── shared-config/   @ottotester/shared-config (tsconfig.base.json)
├── docs/
│   ├── ARCHITECTURE.md  ← read this for the subsystem map
│   └── adrs/README.md   ← one entry per design decision, and why
├── scripts/
│   └── check-master-key.mjs  ← predev sanity check
├── docker-compose.dev.yml    ← used by `pnpm run dev:backend`
├── docker-compose.yml        ← the self-hosted install; each release image carries a pinned copy
├── turbo.json                ← turborepo task definitions
├── pnpm-workspace.yaml       ← workspace package globs
├── .env.example              ← copy to .env
└── package.json              ← root workspace scripts
```

## Common tasks

**Add a new dependency to the frontend:**
```bash
pnpm --filter @ottotester/frontend add <package>
```

**Add a dependency to the server:**
```bash
pnpm --filter @ottotester/server add <package>
pnpm run rebuild   # required — bakes the new dep into the docker image
```
The host's `node_modules` is updated by `pnpm install`, but the running backend container has its own `/app/node_modules` from when its image was built. Skipping `rebuild` causes `ERR_MODULE_NOT_FOUND` on next boot. Same applies for removals and version bumps.

**Add a workspace dependency** (e.g., frontend wants to import from `@ottotester/shared-types`):
```bash
pnpm --filter @ottotester/frontend add @ottotester/shared-types --workspace
```

**Reset the database** (wipe Mongo, start fresh):
```bash
pnpm run stop
docker volume rm ottotester_mongo-data   # prefix is your checkout's folder name; see `docker volume ls`
pnpm run dev   # boot migrations re-create everything from scratch
```

## Bumping the local version

The version shown in Global Admin → About (and exposed at `/api/build-info`) falls back to the `version` field in `apps/server/package.json` and `apps/frontend/package.json` when running locally. Edit those, restart `pnpm run dev`, and the panel reflects the new value.

## Troubleshooting

**`Cannot reach the backend / Failed to fetch`** in the browser
- Check the server pane in the TUI. If you see `MASTER_KEY env var is missing`, or the same about `BETTER_AUTH_SECRET`, your `.env` is missing or malformed. Run `pnpm run check:env`, which checks both.
- Run `curl http://localhost:3002/api/health` — should return `{"status":"ok"}`. If not, the backend hasn't booted; check the server pane for the error.

**Port 8090 already in use** when starting `dev`
- An earlier vite process didn't shut down cleanly (common on Windows). PowerShell:
  ```powershell
  Get-NetTCPConnection -LocalPort 8090 | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }
  ```
- Or Git Bash:
  ```bash
  netstat -ano | grep ':8090\s' | awk '{print $5}' | xargs -I{} taskkill //F //PID {}
  ```

**Backend container won't start; `Refusing to encrypt without it`**
- Same as a missing secret. Set both `MASTER_KEY` and `BETTER_AUTH_SECRET` in `.env`, to different values. Then `pnpm run rebuild` to recreate the container with the new env.

**`turbo run dev` shows interleaved output instead of panes**
- You're in Git Bash on Windows. Either switch to Windows Terminal / PowerShell, or use `winpty pnpm run dev`.

**Stale TypeScript build cache after big refactor**
- `rm -rf .turbo apps/*/.turbo packages/*/.turbo` and re-run `pnpm exec turbo run build`.

## Where to look in the code

| Looking for | Start here |
|---|---|
| Frontend page routing | `apps/frontend/src/App.tsx` |
| Frontend API client | `apps/frontend/src/lib/api.ts` |
| Frontend auth + workspace state | `apps/frontend/src/hooks/useAppContext.tsx` |
| Server API routes | `apps/server/src/routes/` |
| Mongoose models | `apps/server/src/db/models/` |
| Boot migrations | `apps/server/src/db/migrations/` |
| Test pipeline (planner → generator → executor) | `apps/server/src/application/pipeline/` and `apps/server/src/application/agents/` |
| Healer | `apps/server/src/application/agents/healer.ts` (the healer agent lives with the other agents) |
| Hint feedback loop | `apps/server/src/domain/hints/` |
| MCP / Playwright integration | `apps/server/src/application/mcp/` and `apps/server/src/infrastructure/playwright/` |
| Crypto for credential fields | `apps/server/src/infrastructure/crypto/secretField.ts` |
| Layered architecture (domain / application / infrastructure) | `docs/ARCHITECTURE.md` and `docs/adrs/README.md#0008-layered-architecture-for-the-server` |

## Contributor agreement

Before you start on code, read the [contributor agreement](CONTRIBUTOR-AGREEMENT.md). You keep owning what you write, and you let the company behind OttoTester use it, change it and sell it, in paid licenses too. You sign once, by posting one sentence as a comment on your pull request. You won't be asked again unless the agreement changes in meaning, or you use another GitHub account. The "Contributor agreement" check posts the sentence for you to copy, and a pull request can't merge until everyone whose work is in it has signed. Commit with an email address linked to your GitHub account, so the check can tell who you are. Your GitHub no-reply address works. Work made with an AI tool needs a person as an author of the commit. We keep your GitHub account, the date, your comment and the text you agreed to, only to track signing.

## Making a change

1. Pick an issue from the [issue tracker](https://github.com/ottotester-ai/ottotester/issues) or open one (see below).
2. For anything bigger than a one-file fix, make sure the issue says how to check the change is done and which files it touches before you start. The Feature form asks for both. A maintainer can help fill them in, and agreeing on them first saves rework.
3. Open one pull request per issue, as described below.

For a deeper dive into the architecture, read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) next.

## Opening an issue

- **Use a form.** Pick **Bug** when OttoTester does something it shouldn't, or **Feature** when you want to do something you can't do today. A security problem never goes in an issue: [SECURITY.md](SECURITY.md) says how to tell us privately.
- **Name the thing, not the fix.** A bug's title says what goes wrong ("Run report shows no tests after a healed run"). A feature's title starts with a verb and says what it acts on ("Run a suite on every pull request"). No prefixes like `[BUG]`, and no issue numbers in the title.
- **One problem per issue.** If you find two, open two.
- **Labels.** The form adds `bug` or `enhancement` for you. A maintainer adds the rest: `documentation`, `accessibility`, `question`, `good first issue` or `help wanted`, and `duplicate`, `invalid` or `wontfix` when an issue is closed without a change.

## Opening a pull request

- **Branch:** `<type>/<issue number>-<a few words>`, for example `fix/123-empty-run-report`. The type is one of `feat`, `fix`, `refactor`, `chore`, `docs` or `test`.
- **Title:** the same type, then what changed, in plain words: `fix: show the tests in a healed run's report`. We squash each pull request into one commit, so its title becomes the commit message.
- **Body:** fill in the template: what changed, how you checked it, and what is left for later. When it finishes an issue, end with `Closes #` and the issue's number, so the issue closes when it merges.
- **Size:** keep it to the one issue. A change you notice on the way gets its own issue.

## How a pull request is reviewed

1. **Checks run first.** CI typechecks the code and runs the tests your change can affect, and `CI result` sums them up. A secret scan looks for keys and passwords in the change. The contributor agreement check looks for the signature of everyone whose work is in it. A pull request merges only when all three pass. A fourth check, for names that must not appear in this repository, runs on branches in this repository and skips with a notice on a fork.
2. **Copilot reviews it** and leaves comments on the lines it has questions about. Answer or fix each one.
3. **A maintainer reviews it within a week**, against the issue it closes: does it do what the issue asks, does it follow [AGENTS.md](AGENTS.md), and was it checked. When they are happy, they merge it.

A draft pull request doesn't run CI. Mark it ready for review when you want the tests. The secret scan, the contributor agreement check and the names check run on drafts too.

## Good first issues

Issues labeled [good first issue](https://github.com/ottotester-ai/ottotester/labels/good%20first%20issue) are picked to be a good first change. Each one:

- changes a few files, and no saved data,
- names the files to change and what to change in them,
- says how to tell it is done, so you and the reviewer agree before you start.

Say on the issue that you are taking it, so two people don't do the same work.
