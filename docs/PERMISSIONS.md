# Permissions matrix

> **Generated from `packages/permissions/src/index.ts`, except the part between the hand-written markers. Re-run `pnpm --filter @ottotester/permissions docs` after changing the matrix. CI fails if this file is out of sync.**

The single source of truth for "what can each role do" lives in `packages/permissions/src/index.ts`. The server's route checks and the frontend read the same matrices, so what the screen offers and what the API allows cannot drift.

Roles come in two tiers. An organization role governs the organization: its members, teams, workspaces and billing. A workspace role governs the work inside one workspace: its apps, tests, runs and credentials. A person holds one organization role, and a workspace role in each workspace they are granted into.

## Roles

### Organization roles

- **Owner**: full control of the organization: billing, transferring ownership and deleting it. Also acts as an admin in every workspace of the organization, and each such access is audited.
- **Admin**: manages members, teams and workspaces, but not billing. Has no access inside a workspace until granted a workspace role there.
- **Billing**: payment, invoices and plan changes only. Cannot manage members or workspaces.
- **Member**: the floor. Can be granted into workspaces and teams, and can create workspaces.

### Workspace roles

- **Admin**: workspace settings and members, plus everything a tester can do.
- **Tester**: writes, edits, deletes and runs tests. Cannot change workspace settings or members.
- **Reviewer**: read-only. Credential secrets are hidden from this role.

## Matrices

Legend: `C`=Create, `R`=Read, `U`=Update, `D`=Delete, `–`=no access. Other actions appear by name in parentheses.

### Organization

| Object \ Role | Owner | Admin | Billing | Member |
|---|---|---|---|---|
| **org** | RUD (transferOwnership, readSettings, writeSettings) | RU (readSettings, writeSettings) | R | R |
| **members** | CRUD | CRUD | RD | RD |
| **invitations** | CRD | CRD | – | – |
| **teams** | CRUD | CRUD | R | R |
| **teamMembers** | D (add) | D (add) | – | – |
| **workspaces** | C | C | – | C |
| **recover** | R (recoverOrg, recoverWorkspace) | R (recoverWorkspace) | R | R |
| **billing** | CRUD | R | CRUD | – |
| **audit** | R | R | – | – |

### Workspace

An organization owner acts as a workspace admin in every workspace of the organization.

| Object \ Role | Admin | Tester | Reviewer |
|---|---|---|---|
| **workspaces** | RUD | R | R |
| **workspaceMembers** | CRUD | – | – |
| **applications** | CRUD | CRUD | R |
| **variants** | CRUD | CRUD | R |
| **testCases** | CRUD | CRUD | R |
| **testPlans** | CRUD | CRUD | R |
| **testScripts** | CRUD | CRUD | R |
| **testSuites** | CRUD | CRUD | R |
| **testRuns** | CRUD (reportIntegration) | CRUD | R |
| **hints** | CRUD | CRUD | R |
| **replayTemplates** | CRUD | CRUD | R |
| **scheduledRuns** | CRUD | CRUD | R |
| **ciIntegrations** | CRUD | – | – |
| **chatIntegrations** | CRUD | R | R |
| **issueTrackers** | CRUD | – | – |
| **mailboxes** | CRUD | – | – |
| **credentials** | CRUD (readPlaintext) | CRUD (readPlaintext) | R |
| **testData** | CUD | CUD | – |
| **systemFixtures** | R | R | R |
| **bi** | R | – | – |

<!-- hand-written:start -->
## Identity-aware constraints

These rules layer on top of the matrices and are enforced at the handler level (see comments tagged `// see handler` in the matrix source):

- **`org.transferOwnership`**: only an existing owner can make another member an owner. Admins can change every other organization role (admin, billing, member) but cannot make anyone an owner.
- **`members.changeRole`**: cannot change your own role.
- **`members.remove`**: cannot remove yourself; use `members.leave` instead.
- **`members.leave`**: acts on the caller's own membership only; the last owner cannot leave without first transferring ownership.
- **`recover.recoverOrg`**: only a former owner of the deleted organization can recover it (their membership was `owner` when it was deleted).

## Threat-surface notes

- **Credentials**: secret fields (`password`, `token`, `totpSecret`, `clientSecret`) read as `null` for any workspace role without `credentials.readPlaintext`. Reviewer is the only such role today.
- **Run logs and live-run events**: secret values (passwords, tokens, TOTP secrets, client secrets) and the usernames of saved sign-ins are replaced at write time by `apps/server/src/infrastructure/crypto/sanitizeBearers.ts`, so they never reach the stored run logs or the live stream, and every role sees `***` in their place. The match is exact against the run's known credential values; pattern matching is left out on purpose, since its false positives would cost more than it catches. An AI agent's own text, such as its reasoning, isn't saved in the run log at all, since it can reword a value so an exact match misses it. It goes only to the agent's debug file on the server's disk. Usernames are masked in the run log only: the AI agents still see them, since an app's pages often show who is signed in. A username is masked only where it stands as a whole word, so a username like "admin" leaves "administrator" readable.
- **Trace bundles, run reports and the live-run connection**: the trace artifact and report endpoints (`/api/runs/:runId/artifacts/*`, `/api/runs/:runId/report/*`) and the WebSocket connection each require a signed-in member of the run's workspace with `testRuns.read`.

## See also

- [ADR 0001](adrs/README.md#0001-no-per-resource-acls): why there is no per-resource grants table
- [ADR 0002](adrs/README.md#0002-no-numeric-or-hierarchical-role-ordering): why roles are matrix-shaped, not ordered
- [ADR 0003](adrs/README.md#0003-no-permissions-cached-in-jwt-claims): why session cookies, not permission-laden JWTs
<!-- hand-written:end -->
