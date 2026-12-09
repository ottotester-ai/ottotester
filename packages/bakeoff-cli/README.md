# otto-bakeoff

A standalone command-line tool that runs the same OttoTester tests under
different LLM models and writes a CSV of every result — so you can pick the
best model for each agent with evidence instead of a hunch.

It is an **operator tool**, not part of the customer product. It talks to an
OttoTester instance over HTTP and imports none of its code. Enterprise
customers who want it run it themselves, **bring-your-own-model**, against
their own instance.

## Requirements

- **Node ≥ 18** (for global `fetch`).
- A **personal access token** (`OTTO_TOKEN`) made by a **global admin** on
  the instance you're targeting (Account Settings → API tokens). The token
  only works on the instance that issued it. A bake-off compares each run's
  cost in cents, and OttoTester sends that only to a global admin's token, so
  both runners refuse to start with any other token, before launching
  anything.

## Install / build

The shipped artifact is a single self-contained file — `dist/cli.js` —
with no runtime dependencies. From this package:

```sh
pnpm build        # bundles src/ → dist/cli.js (esbuild)
node dist/cli.js --help
```

During development you can run the TypeScript directly (the script is
`dev:cli`, not `dev`, so the monorepo's `turbo run dev` — which only runs
long-lived app dev servers — skips this one-shot CLI):

```sh
pnpm dev:cli -- run --config bakeoff.config.json --dry-run
```

## Usage

```sh
# the token for the TARGET instance — never committed to the config file
export OTTO_TOKEN=otto_pat_…

# preview the plan (no runs launched)
otto-bakeoff run --config bakeoff.config.json --dry-run

# run the sweep
otto-bakeoff run --config bakeoff.config.json --yes
```

### Targeting localhost / dev / prod

The instance is the config's `otto.baseUrl` (or `--base-url`). Point the same
binary at any instance by changing the URL and the token:

```sh
otto-bakeoff run --base-url http://localhost:3001       # local
otto-bakeoff run --base-url https://app.ottotester.ai   # prod
```

## Config (`bakeoff.config.json`)

See `bakeoff.config.example.json`. Fields:

- `otto.baseUrl` — the instance URL.
- `tests[]` — one entry per test: `{ templateId, label?, targetUrlOverride? }`.
  `templateId` is an OttoTester run template.
- `sweep.agents` — the worker agents to sweep, any of `planner`,
  `generator`, `healer`. Each one's model is varied in turn while the others
  stay at the instance default (so the effect stays attributable). The
  **auditor is never swept** — it produces the scores, so it's held fixed;
  a varying scorer would make quality numbers incomparable across runs.
- `sweep.models[]` — candidate models as `provider:model` strings.
- `sweep.repeats` — runs per (test × agent × model). One run is noise; default 3.
- `run.concurrency` — runs in flight at once (default 2).
- `run.maxTotalRuns` — hard cap on runs launched per invocation.
- `run.maxSpendCents` — stop launching once cumulative spend reaches this.
  A run's cost isn't known until it finishes, so this is a **soft cap**:
  with `concurrency > 1`, the up-to-`concurrency − 1` runs already in flight
  when the limit is hit still complete and can push the total slightly over.
- `run.perRunTimeoutMin` — give up polling a run after this long (default 20).
- `output.dir` — where `results.csv` is written.

## Output: `results.csv`

One row per run, written as each completes. It is also the **resume
journal**: re-running skips any `(task, agent, model, repeat)` already recorded,
so a crash or Ctrl-C never loses finished work. Columns: `task, agent,
templateId, model, repeat, outcome, testsPassed, testsFailed, testsSkipped,
passRate, tqi, pqi, hqi, costCents, totalTokens, durationMs, runId, startedAt`.

## Output: `report-<date>-<time>.html`

```sh
otto-bakeoff report --config bakeoff.config.json
```

Reads `results.csv` and writes a self-contained, date-stamped report —
`report-2026-10-13-142305.html` (inline CSS/JS, opens offline). Each build
lands in its own file (date and time of build in the name), so running the
report again never overwrites an earlier one. `results.csv` itself keeps its
fixed name — it's the resume journal a re-run reads back. It recommends a model
**per swept agent** on a quality↔cost
trade-off: each agent (planner → PQI, generator → TQI, healer → HQI) has its
own slider, a quality-vs-cost scatter, a leaderboard, and a sensitivity note;
the headline is the assembled `agentModels` config you would apply. Models
whose quality spreads overlap at the repeats you ran are flagged
"inconclusive". (The auditor never appears — it's the fixed scorer.)

## Resetting the target app between runs (`run-isolated.mjs`)

When the baked-off tests **mutate** the target app (create an employee, change
a record), later runs no longer start from the same state and the quality
numbers stop being comparable. For a fair sweep against a stateful app, reset
the app to a clean baseline **before every run**.

`otto-bakeoff run` sweeps the whole matrix in one process (with
`run.concurrency` runs in flight) and has no per-run hook, so a reset can't be
injected mid-sweep. The thin `run-isolated.mjs` wrapper handles it: it reads
the same config, runs each `(test × agent × model × repeat)` combo through
`otto-bakeoff` **one at a time**, runs a reset command **before each**, and
collates every result into one `results.csv` (identical format, so `report`
works unchanged). It delegates the run launch / polling / scoring to
`otto-bakeoff` — it only adds the enumeration, the reset, and the collation.

```sh
pnpm build   # the wrapper shells out to dist/cli.js
export OTTO_TOKEN=otto_pat_…

# preview the plan (which combos, and the reset command)
pnpm run-isolated -- --config bakeoff.config.json --dry-run

# run the isolated sweep (serial by construction — one shared app, reset per run)
pnpm run-isolated -- --config bakeoff.config.json

# report as usual (reads the collated results.csv)
node dist/cli.js report --config bakeoff.config.json
```

The reset command defaults to `docker exec ottotester-demo ohrm-reset` — the
demo application this repository builds (`tools/demo-app`, started with
`COMPOSE_PROFILES=demo pnpm stack:restart`), restoring its baseline in ~2-3s. It
once pointed at `orangehrm`, a container that existed only on the
maintainer's machine, built from a directory in no repository. Override it with
`--reset-cmd "<cmd>"`, or set `reset.command` in the config. Re-running is
resume-safe: a `(task, agent, model, repeat)` already in `results.csv` is
skipped. **Read-only** test workflows don't need any of this — run them with
plain `otto-bakeoff run` at full concurrency.

## Resetting BOTH systems between runs (`run-matrix.mjs`)

`run-isolated.mjs` above resets the target app, but every run still shares one
OttoTester variant — and **everything a run produces is variant-scoped**: test
cases, generated scripts, the hints later runs retrieve, the saved sign-in, the
git mirror. So the first model's output helps or suppresses every model after
it, which is exactly the contamination a cross-model comparison must not have.

`run-matrix.mjs` closes that: per run it re-seeds a **fresh OttoTester
app/variant** (new variantId — a guaranteed clean slate) *and* resets the target
app, then launches one explicit `{ planner, generator, healer }` combination.
The auditor is deliberately left at the instance default — it is the fixed
scorer, and varying it would move the ruler along with the thing being measured.

```sh
export OTTO_TOKEN=otto_pat_…
cp bakeoff-matrix-plan.example.json bakeoff-matrix-plan.json   # then edit

# preview which combos will run (no token needed, writes nothing)
node run-matrix.mjs --plan bakeoff-matrix-plan.json --dry-run

# planner-only sweep — skips generate/execute/heal, so it scores PQI cheaply
node run-matrix.mjs --plan bakeoff-matrix-plan.json --seed-phases plan

# the full pipeline (TQI + PQI + HQI)
node run-matrix.mjs --plan bakeoff-matrix-plan.json
```

A plan entry is `{ label, planner?, generator?, healer? }`; omitted agents keep
the instance default. Re-running is resume-safe on `label` — delete a row from
the CSV to retry that combo. Each run is serial by construction (one shared app,
one variant reset at a time) and can take tens of minutes, so expect a matrix to
run for hours.

### Measuring speed, first-try passes, and a hard spend cap

A generator sweep that compares models on speed and cost as well as quality
uses four more options. All are off unless given, so an older sweep's command
does what it did.

```sh
node run-matrix.mjs --plan generator-speed.json --out generator-speed-results.csv \
  --workspace <id> --same-plan --plan-variant <reviewed plan's variant id> \
  --resume-phases generate,execute --reset \
  --max-spend-cents 2500 --phoenix http://localhost:6006 --answer-limit-seconds 600
```

- `--resume-phases generate,execute` runs each model's scripts once after
  writing them, with no healing, so `testsPassed` and `testsFailed` are the
  first-try result. The default, `generate`, writes and stops.
- `--reset` restores the target app's baseline right before each run.
- `--max-spend-cents` is a hard ceiling, not a target. Each plan entry then
  needs `reserveCents`: the run's worst case, from the model's prices times the
  sweep's step and token limits. Before each launch the sweep adds the
  reservation to what it has spent, and stops instead of launching when that
  would pass the ceiling. Once a model has a finished run in the results file,
  its reservation drops to 1.5 times its dearest one, if that is lower. A run
  whose poll gave up counts at its reservation until its real cost can be read.
  `"reserveCents": "rest"` is for a model whose worst case is above the whole
  cap: put it late in the plan, and its run holds whatever is left.
  With the cap on:
  - `--same-plan` needs `--plan-variant`, because planning a new shared plan
    is a paid run the cap cannot reserve for.
  - Each run writes a `PENDING` row with its reservation before it launches,
    and another with its run id once it has one. A sweep killed while it waits
    still counts that run when it starts again, and does not launch it a
    second time. To retry it, check the run in the workspace, then delete its
    rows.
  - A restart refuses to go on while the results file holds a run with no cost
    and no reservation, as a sweep without the cap leaves when its poll gives
    up. Wait for that run to finish, then start again.
- `--phoenix` reads each run's generator answers from the traces Phoenix
  already keeps: how many, the median and slowest, how many took over 120 and
  over 240 seconds, and how many timed out. `--answer-limit-seconds` is the
  backend's `MAX_AGENT_LLM_CALL_SECONDS`, so an answer that ran the whole limit
  counts as timed out.

A planner sweep plans in every run instead of copying one plan, so it leaves
out `--same-plan` and gives every fresh variant the same Agent Prompt:

```sh
node run-matrix.mjs --plan planner-speed.json --out planner-speed-results.csv \
  --workspace <id> --agent-prompt-file four-flows.txt --max-tests 4 \
  --seed-phases plan,generate,execute --reset \
  --max-spend-cents 5000 --spent-before-cents 38 \
  --phoenix http://localhost:6006 --answer-limit-seconds 600 --answer-agent planner
```

- `--agent-prompt-file` is the Agent Prompt each run's template gets, and
  `--max-tests` the most tests it plans.
- `--answer-agent planner` reads the planner's answers from Phoenix instead of
  the generator's.
- `--spent-before-cents` counts spend from outside this results file toward
  the cap, such as an earlier sweep on the same budget.
- Each row records the plan score, the tests planned (read back from the
  variant, sign-in step left out), and the planner's and generator's own cost
  and steps.

A run that wrote no scripts gets no quality score, but its row keeps its cost,
since it was charged for. The results file has more columns than before, so
point `--out` at a new file rather than an older sweep's.

### Pointing the seeder at a different target

Each run re-seeds a fresh variant by running `seedWorkspace.ts` against the API.
It is an ordinary API client now, not a script inside the backend
container, so it needs a credential rather than a container.

**One credential.** `OTTO_TOKEN`, a personal access token minted under
Account Settings → API tokens. It carries your own workspace authority, which
covers everything a sweep does: creating the app, variant, credential and run
templates, copying a plan between variants, launching runs, and reading their
results. Make it while signed in as a global admin: everyone else reads a run's
cost as AI credits, which can't be compared across agents and are absent where
credits are off.

There used to be a second one. `OTTO_BAKEOFF_TOKEN` held an operator token,
because a run's scores and cost lived behind a superadmin-only surface and
nothing else could read them. That read is now workspace-scoped, and the
token is gone. If you have one, it is no longer used by anything
here and can be revoked.

`otto.workspaceId` is now required in the config file, beside `otto.baseUrl`.
Every route this tool reaches is workspace-scoped, results included.

Every other environment-specific value is an env var that defaults to the local
demo setup, so a local sweep sets none of them. They are never set in a deployed
environment, which is why they are documented here rather than in `.env.example`
(that file is the deploy contract, which the hosted servers' settings follow).

| Variable | Purpose |
|---|---|
| `SEED_WORKSPACE_ID` | Workspace to seed into. Omit it and the seeder resolves the one workspace your token can reach; it refuses to guess between several |
| `SEED_APP_BASE_URL` | Target app URL, as reachable from wherever the seeder runs |
| `SEED_APP_USERNAME` / `SEED_APP_PASSWORD` | The target app's sign-in |
| `SEED_PHASES` | Comma-separated phases for the seeded template (`plan` for a PQI-only sweep) |

None of these has to transfer between machines any more. The seeder used to
need a workspace id and a superadmin id that had to already exist, which is why
it only ran where it was written; it now resolves the workspace from your token
and never touches a user id. `SEED_PHASES` is set by the harness itself (from
`--seed-phases`), so you only set it by hand when invoking the seeder directly.

**The CSV is a convenience export, not the record.** Every run's scores land in
the BI database — `runPlanScore` (PQI), `runScore` (TQI), `runHealScore` (HQI),
`runMetrics` (cost) in the `ottotester_bi` database, joinable to
`agentExecution.agentModel` — and the Analytics screens read from there. If a
sweep is interrupted, or was launched some other way, the results are still in
BI even when no CSV exists. Query BI before concluding a sweep produced nothing.
