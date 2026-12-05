# @ottotester/eval-harness

CSV-driven A/B/N harness for ottotester pipeline runs, plus a
matrix-sweep mode for scenario × config sweeps. Two CLI
subcommands today:

- (default, no subcommand) — the CSV-driven A/B/N runner (this README's
  main body).
- `list-cells` — lists the cells of a scenario × config matrix without
  executing them. See [`list-cells` mode](#list-cells-mode) below.

For each row in an input CSV, the harness:

1. POSTs `/api/runs` with the constructed `TestRunRequest`
2. Polls `GET /api/runs/:id` until the run reaches a terminal state
3. Calls `GET /api/runs/:id/scores` to read the auditor's per-dimension quality scores
4. Appends one row to the output CSV with the original knob columns + run id + status + composite score + per-dimension averages + wall-clock seconds
5. After all rows finish, prints a pairwise comparison report and appends it as comment lines to the output CSV.

Runs are executed **sequentially** (resource contention would skew comparison).

## Usage

```bash
pnpm --filter @ottotester/eval-harness eval \
  --input examples/knobs.example.csv \
  --output results.csv \
  --base-url http://localhost:3001 \
  --api-token "$OTTO_API_TOKEN"
```

### CLI args

| Arg               | Default                  | Description                                                                       |
| ----------------- | ------------------------ | --------------------------------------------------------------------------------- |
| `--input`         | (required)               | Path to knob CSV                                                                  |
| `--output`        | (required)               | Path to results CSV                                                               |
| `--base-url`      | `http://localhost:3001`  | ottotester API base URL                                                           |
| `--api-token`     | (required)               | A personal access token — see [Auth](#auth) below                                  |
| `--poll-interval` | `10` (seconds)           | Seconds between run-status polls                                                  |
| `--timeout`       | `1800` (= 30 min)        | Max wait per run; over the timeout the row is marked `status=timeout` and skipped |

## Auth

`--api-token` is a personal access token. Create one in the OttoTester UI under Account → API tokens, and pass it as `--api-token` (for example from an environment variable). The harness sends it as `Authorization: Bearer <token>`, and it carries your own workspace permissions.

A raw `Cookie` value (`name=value`, such as `better-auth.session_token=...` copied from the browser) still works, so older scripts keep running, but it is deprecated. The harness prints one warning when it sees that shape.

## Input CSV columns

Required:

- `knob_id` — a stable label for this configuration (used in the comparison report and the output CSV).
- `applicationId` — the Application the run targets.
- `variantId` — the Variant under that Application. The server's auth middleware reads this to resolve workspace tenancy, so it's load-bearing.

Optional knobs (empty cell ⇒ server default):

- `model` — `provider:model` spec (e.g. `anthropic:claude-sonnet-4-6`)
- `maxTestCases` — integer; the server hard-caps this.
- `aiInstructions` — free-text additional instructions for the planner.
- `phases` — plus-delimited list of pipeline phases (e.g. `plan+generate+execute+heal`).
- `categories.crud`, `categories.search`, `categories.accessibility`, `categories.readability`, `categories.performance` — booleans (`true`/`false` or `1`/`0`).

See `examples/knobs.example.csv` for a template.

## Output CSV

The output CSV contains every column from the input CSV plus:

- `run_id` — the runId the server assigned (also useful for Langfuse trace lookup)
- `status` — `completed`, `failed`, `cancelled`, or `timeout`
- `composite_score` — unweighted mean of normalized dimension values in `[0, 1]`
- `robustness`, `assertionMateriality`, `oracleAlignment`, `flakinessRisk` — raw per-dimension averages across all tests
- `test_count` — number of distinct tests the auditor scored
- `wall_clock_seconds` — total time from POST to scores-fetched

Below the data rows, the harness appends the pairwise comparison report as `# `-prefixed comment lines.

## Composite score formula

Per the auditor rubric (see `apps/server/src/application/agents/auditor/stages/generator.ts`), each dimension is normalized to `[0, 1]`:

| Dimension              | Raw range | Normalization                |
| ---------------------- | --------- | ---------------------------- |
| `robustness`           | 0–4       | `raw / 4`                    |
| `assertionMateriality` | 1–5       | `(raw - 1) / 4`              |
| `oracleAlignment`      | 0–2       | `raw / 2`                    |
| `flakinessRisk`        | 0–3       | `1 - raw / 3` **(inverted)** |

The composite is the unweighted mean of all (test, dimension) normalized values. Anti-pattern booleans (`emptyAssertion`, `urlRegexOr`, `silentSkipGuard`) are NOT folded into the composite — they're orthogonal pass/fail flags, not graded quality dimensions.

## Verdict thresholds

| Composite delta range  | Verdict             |
| ---------------------- | ------------------- |
| `> +0.15`              | clear win           |
| `> +0.05` to `+0.15`   | small win           |
| `[-0.05, +0.05]`       | tie (in noise band) |
| `-0.15` to `< -0.05`   | small regression    |
| `< -0.15`              | clear regression    |

Tie band is intentionally generous — single-run auditor scores carry meaningful variance.

## `list-cells` mode

There is also a separate matrix-sweep mode. Where the
default CSV mode runs a hand-curated list of knob configurations
sequentially, the matrix mode takes two **axes** — scenarios and
configs — and expands their Cartesian product into cells. Phase 1 only
**lists** cells; future phases will execute them, capture metrics, and
aggregate.

The corpus lives at `research/eval-corpus/`:

```
research/eval-corpus/
  scenarios/
    01-search.json
    02-checkout.json
    ...
  configs/
    chromium-sonnet-haiku.json
    chromium-opus-haiku.json
    ...
```

Scenario schema:

```json
{
  "id": "search",
  "intent": "Build a corpus of test scripts ...",
  "variantName": "eval-search-v1",
  "siteUrl": "https://demo.example.com",
  "maxTestCases": 3
}
```

Required: `id`, `intent`, `variantName`, `siteUrl`. Optional:
`maxTestCases` (positive integer; defaults to 3).

Config schema:

```json
{
  "id": "sonnet-haiku",
  "models": {
    "planner": "claude-sonnet-4-6",
    "generator": "claude-haiku-4-5",
    "healer": "claude-sonnet-4-6",
    "auditor": "claude-haiku-4-5"
  }
}
```

All four model roles are required. Model strings are NOT validated for
existence here — the run-time phase will reject unknown ids.

### Usage

```bash
# Default: reads from <repo-root>/research/eval-corpus (resolved
# from this package's location, so pnpm's CWD doesn't matter).
pnpm --filter @ottotester/eval-harness eval list-cells

pnpm --filter @ottotester/eval-harness eval list-cells \
  --corpus-dir /absolute/path/to/some-other-corpus \
  --scenarios search,checkout \
  --configs sonnet-haiku
```

### CLI flags

| Flag           | Default                                         | Description                                  |
| -------------- | ----------------------------------------------- | -------------------------------------------- |
| `--corpus-dir` | `<repo-root>/research/eval-corpus` (anchored)   | Directory with `scenarios/` and `configs/`. Absolute paths recommended; relative paths resolved against the current working directory. |
| `--scenarios`  | (no filter — all)                               | Comma-separated scenario ids to include.     |
| `--configs`    | (no filter — all)                               | Comma-separated config ids to include.       |

Output is an ASCII table with one row per cell plus a `Total: N cells`
footer.
