# CI/CD integration guide

How to trigger ottotester runs from a CI/CD pipeline (GitHub Actions, GitLab CI, CircleCI, Jenkins, anything that can `curl`) and read back a pass/fail signal for your build.

The surface is intentionally narrow and versioned at `/api/v1` so future internal pipeline changes don't break your CI configs.

---

## Quick start

```bash
# 1. Trigger a run. -f makes curl exit non-zero on 4xx/5xx instead
# of silently returning the error body — without it, RUN_ID would
# become "null" and the loop below would 404-spin against a fake id.
set -e
RUN_ID=$(curl -fsS -X POST https://your-instance/api/v1/runs \
  -H "Authorization: Bearer $OTTOTESTER_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"variantId":"<your-variant-id>","suiteId":"<your-suite-id>"}' \
  | jq -r .runId)

# 2. Poll until terminal
while :; do
  STATUS=$(curl -fsS https://your-instance/api/v1/runs/$RUN_ID \
    -H "Authorization: Bearer $OTTOTESTER_API_KEY" | jq -r .status)
  case "$STATUS" in
    passed)            exit 0 ;;
    failed)            exit 1 ;;
    errored|cancelled) exit 2 ;;
    running)           sleep 10 ;;
    *) echo "unexpected status: $STATUS" >&2; exit 2 ;;
  esac
done
```

That's the whole integration. The rest of this guide is reference for when you want more than pass/fail.

---

## Authentication

Use a **personal access token**, made in **Settings → Account → Access tokens**. It acts as you, with your current permissions. Tokens authenticate via standard `Authorization: Bearer <token>` or `x-api-key: <token>` headers. The same workspace permissions that gate the in-app Runner page apply.

A token's workspace scope is enforced on every request — if the `variantId` you pass on POST doesn't belong to a workspace the token can access, the call returns 403.

---

## Endpoints

All three are mounted under `/api/v1/runs`.

### `POST /api/v1/runs`

Trigger a run.

**Body:**

| field | type | required | description |
|---|---|---|---|
| `variantId` | string | yes | The variant to run against. Determines workspace + target URL. |
| `testCaseIds` | string[] | one of | Run exactly these test cases. |
| `suiteId` | string | one of | Run the current contents of this suite (latest mode — see below). |

Exactly one of `testCaseIds` or `suiteId` must be supplied. Both = 400; neither = 400.

**Response (202):**

```json
{ "runId": "8f3a0f0c-...-...-...-...", "status": "running" }
```

The run is already executing in the background. Poll the GET endpoint for terminal state.

**Error responses:**

- `400` — bad input (missing variantId, invalid testCaseIds, etc.)
- `403` — API token isn't scoped to the variant's workspace
- `404` — variant or suite not found
- `429` — per-org concurrency cap reached. Includes `Retry-After: <seconds>` header. See "Per-org limits" below.

### `GET /api/v1/runs/:id`

Read the current state.

**Response (200):**

```json
{
  "runId": "8f3a0f0c-...",
  "runUrl": "https://app.example.com/workspaces/<workspace-id>/variants/<variant-id>/runs/8f3a0f0c-...",
  "status": "passed",
  "startedAt": "2026-05-17T16:00:00.000Z",
  "completedAt": "2026-05-17T16:03:42.000Z",
  "durationMs": 222000,
  "summary": { "passed": 12, "failed": 0, "skipped": 1, "total": 13 },
  "failingTests": [],
  "artifacts": {
    "htmlReportUrl": "/api/runs/8f3a0f0c-.../report/index.html"
  }
}
```

On `failed`, `failingTests` contains an entry per failed test with name + category + error message + per-test duration so you can surface them in your CI build summary without parsing the HTML report.

When the run stopped or couldn't run its tests, `errorReason` says why, as the run's page does. For a test file that won't compile, it ends with the file, the line and the compiler's message. It is absent for a run that ran normally.

Artifact URLs are relative; resolve against the host you hit. They require the same workspace scope as everything else.

### `GET /api/v1/runs/:id/logs`

Paginated activity log for the run.

```bash
curl -sS "https://your-instance/api/v1/runs/$RUN_ID/logs?offset=0&limit=500" \
  -H "Authorization: Bearer $OTTOTESTER_API_KEY"
```

Query params: `offset`, `limit` (max 5000), `level` (filter to one severity). Response shape: `{ logs: [...], total, offset, limit }`.

---

## Status reference

| status | meaning | typical exit code |
|---|---|---|
| `running` | Tests are executing. POST returns this immediately; the run row is created in `running` state before the orchestrator dispatches. | (keep polling) |
| `passed` | Terminal. All tests passed. | `0` |
| `failed` | Terminal. At least one test failed. | `1` |
| `errored` | Terminal. The run itself couldn't complete (orchestrator crashed, infra failure, etc.). | `2` |
| `cancelled` | Terminal. Someone canceled the run. | `2` |
| `queued` | **Reserved — not currently emitted.** Will appear if/when a real run queue lands. For v1 the in-tree concurrency gate rejects with 429 rather than queueing, so triggers always observe `running` first. CI code that already handles `queued` is fine; just don't write logic that depends on seeing it. |

`failed` vs `errored` is the distinction CI engineers care about: a `failed` is a real test result you should pipe to your build report; an `errored` means the run never produced a verdict, retry it.

## Recommended exit-code convention

A thin wrapper script (or a GitHub Action — see below) translates these statuses to standard CI exit codes:

| exit | meaning |
|---|---|
| `0` | All tests passed. |
| `1` | At least one test failed. |
| `2` | Run errored or was canceled — no verdict produced. CI should usually retry. |
| `124` | Wall-clock timeout hit while polling. |

---

## Per-org limits

A superadmin can set two per-org limits on `/admin/orgs`:

- **Maximum concurrent runs.** Unset = no enforcement. When set, the `(N+1)th` POST against the org returns `429` with a `Retry-After: <seconds>` header. Honor it — back off and retry.
- **Artifact retention (days).** Unset = `OTTOTESTER_WORKTREE_RETENTION_DAYS` env default. Controls how long the worktrees + traces stick around on disk after a run completes. Doesn't affect CI behavior directly, but if you depend on artifact URLs from older runs being valid, this is the knob.

A `429` reject is intentional (not a queue). Standard pattern:

```bash
while :; do
  RES=$(curl -sS -w '\n%{http_code}' -X POST .../api/v1/runs ...)
  CODE=$(echo "$RES" | tail -1)
  # Body is everything except the trailing status line. `sed '$d'` is
  # the portable way to strip the last line (BSD/macOS `head` doesn't
  # support negative line counts; CI runners on macOS would trip on
  # `head -n -1`).
  BODY=$(echo "$RES" | sed '$d')
  if [ "$CODE" = "429" ]; then
    SLEEP=$(echo "$BODY" | jq -r .retryAfterSeconds)
    sleep "${SLEEP:-30}"
    continue
  fi
  break
done
```

The cap is best-effort, not strict — a burst of simultaneous CI builds may overshoot the cap by a small number. See `application/runs/concurrencyGate.ts` for why. If your use case needs strict enforcement, file an issue.

---

## What's not in v1

These are deliberate omissions:

- **Idempotency keys.** Retrying the same POST creates a new run. If your CI retries on transient network errors, you may get duplicate runs — and the original workaround we considered ("check GET on the first runId before retrying") only helps when the response was lost in transit AFTER the server accepted the request. If the POST never reached the server, the caller has no runId to check. For v1, accept the possibility of duplicate runs (the cost is bounded — see "Per-org limits" below) or arrange to send only one POST per CI job (your CI's built-in dedupe / single-shot job semantics are usually enough).
- **Webhooks.** No "ping me when the run finishes" — use polling. The recommended interval is 5–15 seconds; sub-second polling has no benefit (the orchestrator's state transitions aren't that granular).
- **`?wait=true` long-polling.** Same reason as webhooks.
- **Pinned test selection.** When you trigger by `suiteId`, you get whatever's in the suite at trigger time (latest mode). If you need reproducible builds against a frozen test set, file an issue.
- **Plan-tier defaults.** All limits are per-org today.

If any of these blocks your integration, file an issue — the v1 surface was deliberately narrow to ship something working; widening it is a one-PR conversation.

---

## GitHub Actions wrapper

**Vendored composite action** at [`.github/actions/run-tests`](../.github/actions/run-tests/) handles the trigger + poll + exit-code translation for you. From any workflow in this repo:

```yaml
- name: Run smoke suite
  uses: ./.github/actions/run-tests
  with:
    host: ${{ secrets.OTTOTESTER_HOST }}
    api-key: ${{ secrets.OTTOTESTER_API_KEY }}
    variant-id: <your-variant-id>
    suite-id: <your-suite-id>
```

Outputs: `run-id`, `status`, `passed`, `failed`, `skipped`, `total`, `report-url`. Per-job build summary (visible at the top of the workflow's run page) lists pass/fail/skipped counts, and on `failed` a per-test breakdown with error messages — no extra wiring. See the action's own [README](../.github/actions/run-tests/README.md) for input reference + caveats.

To consume from another repo, either copy `action.yml` into your own `.github/actions/<name>/` or use the raw curl snippet below until the Marketplace-published version lands.

### Raw curl (no action wrapper)

```yaml
- name: Run ottotester smoke suite
  env:
    OTTOTESTER_API_KEY: ${{ secrets.OTTOTESTER_API_KEY }}
    OTTOTESTER_HOST:    ${{ secrets.OTTOTESTER_HOST }}
    VARIANT_ID:         <your-variant-id>
    SUITE_ID:           <your-suite-id>
  run: |
    RUN_ID=$(curl -fsS -X POST "$OTTOTESTER_HOST/api/v1/runs" \
      -H "Authorization: Bearer $OTTOTESTER_API_KEY" \
      -H "Content-Type: application/json" \
      -d "{\"variantId\":\"$VARIANT_ID\",\"suiteId\":\"$SUITE_ID\"}" \
      | jq -r .runId)
    echo "Started ottotester run: $OTTOTESTER_HOST/runs/$RUN_ID"
    DEADLINE=$(( $(date +%s) + 1800 ))   # 30 minute cap
    while [ "$(date +%s)" -lt "$DEADLINE" ]; do
      sleep 10
      RES=$(curl -fsS "$OTTOTESTER_HOST/api/v1/runs/$RUN_ID" \
        -H "Authorization: Bearer $OTTOTESTER_API_KEY")
      STATUS=$(echo "$RES" | jq -r .status)
      case "$STATUS" in
        passed)            echo "$RES" | jq .summary; exit 0 ;;
        failed)            echo "$RES" | jq '{summary, failingTests}'; exit 1 ;;
        errored|cancelled) echo "$RES" | jq '{status}'; exit 2 ;;
        running)           : ;;
      esac
    done
    echo "Timed out waiting for run $RUN_ID" >&2; exit 124
```

Publishing the vendored action to the GitHub Marketplace is a future step. Until then, copying `action.yml` into your own repo's `.github/actions/` is the path for external consumers.
