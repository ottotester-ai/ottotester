/**
 * seedWorkspace — create an app, a variant, a sign-in credential and two
 * run templates in a workspace, over the API.
 *
 * **What it is not any more.** This replaced `seedOrangeHrmPilot.ts`, which
 * imported the Mongoose models and wrote all of that directly. No
 * permission was checked, nothing recorded who did it, and it only ran
 * inside the backend container — which is why the model-comparison harness
 * reached in with `docker exec`. Per ADR 0034, an operation a user could
 * perform in the product goes through the API, and creating an app is
 * exactly that.
 *
 * **What it needs.** A personal access token, minted in Account Settings →
 * API tokens. A token carries its owner's own workspace authority, so a
 * workspace owner's token can already make all five writes; there is no
 * separate permission set to configure.
 *
 * **The sequence it assumes.** Configure a model key, start the stack, sign
 * up, mint a token, then run this. Signing up is what provisions the org,
 * the default workspace and the owner grant — this deliberately does not do
 * that, because creating an account is the auth library's job and a second
 * way to do it is the most expensive kind of duplicate.
 *
 * **What it deliberately cannot do.** Mint an operator token. That is
 * superadmin-only by ADR 0028, on purpose, and a personal token cannot
 * reach it. The script it replaced minted one and printed it, which is how
 * the harness got hold of one; that is now a manual step under Global Admin
 * → Operator tokens. Nothing about an operator token appears here, because
 * this never uses one — the harness checks for its own before it starts.
 *
 * Usage:
 *   OTTO_TOKEN=otto_pat_… tsx src/scripts/seedWorkspace.ts \
 *     --app-name "My app" --base-url http://localhost:8080 \
 *     [--workspace <id>] [--variant-name Local] [--json]
 */
import { randomUUID } from 'crypto'

const arg = (n: string): string | undefined => {
  const i = process.argv.indexOf(n)
  const v = i < 0 ? undefined : process.argv[i + 1]
  return v === undefined || v.startsWith('--') ? undefined : v
}

/** Read per call rather than at import, so a test can set them and so a
 * flag and an environment variable behave the same way. */
const apiBase = (): string =>
  (arg('--api') ?? process.env.OTTO_API ?? 'http://localhost:3002').replace(/\/+$/, '')
const token = (): string => arg('--token') ?? process.env.OTTO_TOKEN ?? ''

interface SeedResult {
  workspaceId: string
  applicationId: string
  variantId: string
  generationTemplateId: string
  resumeTemplateId: string
}

/**
 * One API call, with the token and a readable failure.
 *
 * A refusal is surfaced with the server's own message rather than a status
 * code alone: the whole point of going through the API is that a caller
 * without permission is told so by the permission system, and swallowing
 * that would make this harder to diagnose than the direct-write version it
 * replaced.
 */
async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${apiBase()}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token()}`,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await res.text()
  if (!res.ok) {
    throw new Error(`${method} ${path} → ${res.status}: ${text.slice(0, 400)}`)
  }
  return (text ? JSON.parse(text) : undefined) as T
}

/**
 * Which workspace to seed into.
 *
 * Resolved rather than configured. The script this replaced defaulted to a
 * workspace id from one machine and required it to already exist, so it
 * could not run anywhere else without being edited. Seeding into the wrong
 * workspace is silent and only noticed when the results are not where they
 * should be, so several workspaces is a refusal rather than a guess — the
 * same rule `run-matrix.mjs` already enforces for the same reason.
 */
async function resolveWorkspace(explicit: string | undefined): Promise<string> {
  if (explicit) return explicit

  const workspaces = await call<Array<{ _id: string; name?: string }>>('GET', '/api/workspaces')

  if (workspaces.length === 0) {
    throw new Error(
      'This account has no workspace yet. Sign up in the app first — that creates one — then run this again.',
    )
  }
  if (workspaces.length > 1) {
    const names = workspaces.map(w => `  ${w._id}  ${w.name ?? ''}`.trimEnd()).join('\n')
    throw new Error(`This account can reach several workspaces. Pass --workspace <id>:\n${names}`)
  }
  return workspaces[0]!._id
}

async function main(): Promise<void> {
  const appName = arg('--app-name') ?? process.env.SEED_APP_NAME ?? 'Demo app'
  const variantName = arg('--variant-name') ?? process.env.SEED_VARIANT_NAME ?? 'Local'
  const baseUrl = arg('--base-url') ?? process.env.SEED_APP_BASE_URL ?? 'http://localhost:8080'
  const appUser = arg('--username') ?? process.env.SEED_APP_USERNAME ?? 'Admin'
  const appPassword = arg('--password') ?? process.env.SEED_APP_PASSWORD ?? ''
  const loginUrl = arg('--login-url') ?? process.env.SEED_LOGIN_URL ?? `${baseUrl}/web/index.php/auth/login`
  const maxCases = Number(arg('--max-cases') ?? process.env.SEED_MAX_TEST_CASES ?? '4')
  const prompt = process.env.SEED_AGENT_PROMPT ?? ''
  const phases = (process.env.SEED_PHASES ?? 'plan,generate,execute,heal').split(',')
  if (!token()) {
    console.error('No API token. Mint one in the app under Account Settings → API tokens, then')
    console.error('pass it as OTTO_TOKEN=… or --token <token>.')
    process.exit(2)
  }
  if (!appPassword) {
    console.error('No sign-in password for the target app. Pass --password or SEED_APP_PASSWORD.')
    process.exit(2)
  }

  const workspaceId = await resolveWorkspace(arg('--workspace') ?? process.env.SEED_WORKSPACE_ID)
  const ws = `/api/workspaces/${workspaceId}`

  const app = await call<{ _id: string }>('POST', `${ws}/applications`, { name: appName })

  const variant = await call<{ _id: string }>('POST', `${ws}/variants`, {
    applicationId: app._id,
    name: variantName,
    baseUrl,
    status: 'production',
    pages: [],
  })

  await call('PUT', `${ws}/test-data/${variant._id}/credentials`, [
    {
      id: randomUUID(),
      role: 'Admin',
      label: 'Admin',
      steps: [
        {
          name: 'step-1',
          method: 'basic',
          username: appUser,
          password: appPassword,
          loginUrl,
          loginUrlSource: 'operator',
        },
      ],
      loginFixtureBinding: { mode: 'auto' },
    },
  ])

  // Its own templates rather than the three the variant create makes. Those
  // are `isDefault` and are what the Run, Resume and Explore buttons open;
  // rewriting them would change what those buttons do. They are also created
  // best-effort in the background, so they may not exist yet.
  const generation = await call<{ _id: string }>('POST', `${ws}/run-templates`, {
    kind: 'generation',
    applicationId: app._id,
    variantId: variant._id,
    name: `${appName} — seeded generation`,
    ...(prompt ? { aiInstructions: prompt } : {}),
    maxTestCases: maxCases,
    phases,
  })

  const resume = await call<{ _id: string }>('POST', `${ws}/run-templates`, {
    kind: 'resume',
    applicationId: app._id,
    variantId: variant._id,
    name: `${appName} — seeded generate-only`,
    phaseFilter: ['generate'],
    maxTestCases: maxCases,
  })

  const result: SeedResult = {
    workspaceId,
    applicationId: app._id,
    variantId: variant._id,
    generationTemplateId: generation._id,
    resumeTemplateId: resume._id,
  }

  // JSON on stdout, so a caller parses a value rather than scraping text.
  // The old script printed `KEY=value` between markers and the harness read
  // it back with a regular expression, which broke silently whenever a label
  // changed.
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(result))
  } else {
    console.log(`workspace   ${result.workspaceId}`)
    console.log(`application ${result.applicationId}`)
    console.log(`variant     ${result.variantId}`)
    console.log(`generation  ${result.generationTemplateId}`)
    console.log(`resume      ${result.resumeTemplateId}`)
  }
}

const invokedDirectly = process.argv[1]?.includes('seedWorkspace')
if (invokedDirectly) {
  main().catch(e => {
    console.error('[seed] FAILED', e instanceof Error ? e.message : e)
    process.exit(1)
  })
}

export { resolveWorkspace, call }
