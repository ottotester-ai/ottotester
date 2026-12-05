# `ottotester/run-tests` GitHub Action

Composite action that triggers an OttoTester run via `/api/v1/pipelines/runs`, polls until terminal (or holds for sync-mode), surfaces a per-step build summary (with failing-test details on `failed`), and exits with the CI-standard convention (`0` pass / `1` fail / `2` errored / `124` timeout).

Vendored — accessible from any workflow in this repo via `uses: ./.github/actions/run-tests`. To consume from another repo, copy the `action.yml` into your own `.github/actions/<name>/` and tweak as needed (or wait for the Marketplace-published version).

The Pipeline Integration drawer's GitHub Actions mode tab will eventually output a YAML snippet referencing this action by full subpath (`uses: ottotester-ai/ottotester/.github/actions/run-tests@<ref>`). Until that toggle lands, the drawer emits the equivalent raw-curl snippet against the same endpoint.

## Breaking change vs the earlier shape

The inputs `variant-id`, `suite-id`, and `test-case-ids` from the original shape have retired. The new inputs are `workspace-id` + `template-id`, matching the Pipeline Integration contract — the RunTemplate replaces ad-hoc variant + suite/test-case selection. Anyone with a workflow on the old shape needs to update before the next pull. The action's outputs and exit codes are unchanged.

## Usage

```yaml
- name: Run smoke suite (async mode — poll until terminal)
  uses: ./.github/actions/run-tests
  with:
    host: ${{ secrets.OTTOTESTER_HOST }}     # e.g. https://ottotester.example.com
    api-key: ${{ secrets.OTTOTESTER_API_KEY }}
    workspace-id: <your-workspace-id>
    template-id: <your-template-id>
```

Or in sync mode — the OttoTester API holds the connection until the run finishes and returns the summary directly (no polling needed):

```yaml
- name: Run smoke suite (sync mode)
  uses: ./.github/actions/run-tests
  with:
    host: ${{ secrets.OTTOTESTER_HOST }}
    api-key: ${{ secrets.OTTOTESTER_API_KEY }}
    workspace-id: <your-workspace-id>
    template-id: <your-template-id>
    wait-for-completion: 'true'
```

To run against a one-off URL (e.g. a per-PR preview deploy) instead of the variant's configured `baseUrl`, supply `target-url`:

```yaml
- name: Run smoke suite against PR preview
  uses: ./.github/actions/run-tests
  with:
    host: ${{ secrets.OTTOTESTER_HOST }}
    api-key: ${{ secrets.OTTOTESTER_API_KEY }}
    workspace-id: <your-workspace-id>
    template-id: <your-template-id>
    target-url: ${{ steps.deploy.outputs.preview-url }}
```

## Inputs

| input | required | default | notes |
|---|---|---|---|
| `host` | yes | — | Base URL, no trailing slash. |
| `api-key` | yes | — | Personal access token (PAT). Store as a secret. Cookie sessions are not accepted on this endpoint. |
| `workspace-id` | yes | — | Workspace to spawn the run in. Must be inside the token's scope. |
| `template-id` | yes | — | RunTemplate (suite) to execute. |
| `target-url` | no | — | URL to test against; becomes `targetUrlOverride` on the run. If omitted, falls back to the variant's configured `baseUrl`. |
| `wait-for-completion` | no | `'false'` | When `'true'`, the server holds the connection until the run finishes and returns the summary directly. When `'false'`, the action polls until terminal. |
| `fail-on-test-failure` | no | `'true'` | When `'true'` and tests fail, the action exits non-zero. Only meaningful with `wait-for-completion='true'`; in async mode the polled terminal status drives the exit code. |
| `timeout-seconds` | no | `1800` | Wall-clock cap on polling (async mode) or on the trigger call (sync mode). Hits exit 124 if exceeded. |
| `poll-interval-seconds` | no | `10` | Seconds between GET polls (async mode only). Going below 5 is wasted I/O. |

## Outputs

Available to downstream steps via `${{ steps.<id>.outputs.<name> }}`:

| output | example |
|---|---|
| `run-id` | `8f3a0f0c-...` |
| `status` | `passed` / `failed` / `errored` / `cancelled` / `timeout` |
| `passed` | `12` |
| `failed` | `0` |
| `skipped` | `1` |
| `total` | `13` |
| `report-url` | `/api/runs/8f3a0f0c-.../report/index.html` (relative to `host`) |

## Exit codes

| code | meaning |
|---|---|
| `0` | All tests passed. (Or sync-mode + `fail-on-test-failure='false'` regardless of test outcome.) |
| `1` | At least one test failed. |
| `2` | Run errored, was canceled, hit the per-token rate limit (`429`), or invalid inputs. |
| `124` | Wall-clock timeout reached before terminal status (async-mode poll deadline OR sync-mode server hold timeout). |

These match the convention documented in `docs/ci-cd-integration.md` so the rest of your workflow can `continue-on-error: false` and trust the exit code.

## Per-job build summary

The action writes a markdown summary to `$GITHUB_STEP_SUMMARY` on every run: status, a link to the run's page in OttoTester, pass/fail/skipped/total counts, and a per-test breakdown with error messages on `failed`. The link is the one OttoTester sends with the run. Visible at the top of the workflow's run page — no extra wiring on your side.

## 429 handling

The action does NOT automatically retry on `429`. The Pipeline Integration endpoint enforces a per-token RPM rate limit (default 30 req/min/token, operator-tunable via `MAX_PIPELINE_API_RPM`); on trip the action exits `2` (errored) and surfaces the response. Wrap the step with `retry-on-failure` logic if your CI scheduling can produce bursts (see `docs/ci-cd-integration.md` for the recommended pattern).

## Runner support

Tested on `ubuntu-latest`, `macos-latest`, and `windows-latest` (composite actions run bash explicitly via `shell: bash`). `jq` is pre-installed on every GitHub-hosted runner image — no setup step required.

## Sync vs async — which to pick

Default to **async** (`wait-for-completion='false'`). The action polls every `poll-interval-seconds`; long runs don't hold an open HTTP connection through your CI provider's idle-timeout. This is the right answer for everything but the simplest pipelines.

Reach for **sync** (`wait-for-completion='true'`) when you want the lowest-latency feedback loop and your run is reliably short (< ~15 minutes by default — the server's hold timeout is operator-tunable via `MAX_PIPELINE_API_SYNC_HOLD_MS`). Sync skips the polling loop entirely; the trigger call returns the full summary directly. If the server's hold timeout fires before the run reaches a terminal state, the action exits `124` with the `run-id` set so downstream steps can surface the in-progress run.

## Limitations

Same v1 deliberate omissions as the underlying `/api/v1/pipelines/runs` surface: no idempotency keys, no webhooks. File an issue if either blocks your use case.
