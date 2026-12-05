#!/usr/bin/env node
/**
 * Bake-off matrix driver — the "reset BOTH systems per run" harness.
 *
 * The sibling `run-isolated.mjs` wraps `otto-bakeoff`'s one-agent sweep and
 * resets only the target app. A rigorous cross-model comparison needs more:
 * EVERYTHING an OttoTester run produces is variant-scoped (test cases, generated
 * scripts, learned hints that later runs RAG-retrieve, saved sign-in, the git
 * mirror), so a shared variant lets the first model's output suppress/help every
 * later model. This driver eliminates that by giving each run a FRESH OttoTester
 * app/variant (new variantId = guaranteed clean slate) AND resetting the app.
 *
 * Per run, in order:
 *   1. Fresh OttoTester variant  — run seedWorkspace.ts against the API with a
 *      personal access token; read the new template id from its JSON.
 *   2. Reset the target app      — `docker exec <app> ohrm-reset`, with --reset.
 *   3. Launch the explicit combo — POST /api/runs { templateId,
 *      modelOverrides: { planner, generator, healer } }.  Auditor stays the
 *      instance default (the FIXED scorer); extractor/scanner default too.
 *   4. Poll to terminal, collect the auditor scores (TQI/PQI/HQI) + cost + counts,
 *      and, with --phoenix, the generator's answer times from the traces.
 *
 * With --max-spend-cents the sweep holds a hard spend ceiling: before each
 * launch it reserves the run's worst case and stops rather than launch past
 * the ceiling. See `sweepLedger.mjs` for the arithmetic.
 *
 * Serial by construction (one shared app, one variant reset at a time). Resume-safe
 * on the `label` column — a completed or failed run is skipped on re-run (delete its
 * row in the CSV to retry). A run that errors is recorded and the matrix continues,
 * with ONE exception: a poll timeout aborts the sweep, because the run is still
 * executing server-side and starting the next one would reset the app underneath it.
 *
 * Only ever run ONE copy of this script at a time. Two concurrent sweeps share the
 * target app and silently corrupt each other's results.
 *
 * Run (from packages/bakeoff-cli, host):
 *   OTTO_TOKEN=otto_pat_… node run-matrix.mjs --plan <plan.json> \\
 *     --workspace <id> [--dry-run]
 */
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync, appendFileSync, statSync } from 'node:fs'
import {
  parseResults, latestByLabel, spentCents, unaccountedRuns, reservationFor, fitsUnderCap, answerStats,
} from './sweepLedger.mjs'

// Falls back to the default when a flag is last on the line or is immediately
// followed by another flag, so `--seed-phases --dry-run` doesn't silently set
// the phase list to the literal string "--dry-run".
const arg = (n, d) => {
  const i = process.argv.indexOf(n)
  if (i < 0) return d
  const v = process.argv[i + 1]
  return v === undefined || v.startsWith('--') ? d : v
}
const PLAN = arg('--plan', 'bakeoff-matrix-plan.json')
const OUT = arg('--out', 'bakeoff-matrix-results.csv')
const BASE = (arg('--base-url', process.env.OTTO_BASE || 'http://localhost:3002')).replace(/\/+$/, '')
// One credential for everything. The operator token is gone: now
// a run's results are readable workspace-scoped, which was the only
// thing it was still doing.
const SEED_TOKEN = arg('--seed-token', process.env.OTTO_TOKEN || '')
// The demo application the repository now builds. It used to be
// `orangehrm`, a container that existed only on one machine. Override with
// --app-container if yours is named something else.
const APP = arg('--app-container', 'ottotester-demo')
const RESET_CMD = arg('--reset-cmd', 'ohrm-reset')
const SEED_PHASES = arg('--seed-phases', '') // e.g. "plan" for a cheap PQI-only planner sweep
// --same-plan: plan ONCE, then give every generator its OWN app + variant with
// that identical plan copied in, and run a generate-only resume against it.
// Without it each entry re-plans, so every generator is judged on a different
// plan and the scores blend generator quality with plan quality. Nothing is
// reset between runs - each model starts from a variant that never held
// another model's scripts or hints.
const samePlan = process.argv.includes('--same-plan')
// Which planner produces the single shared plan. Defaults to the first entry's
// planner so an existing plan file works unchanged.
const PLANNER = arg('--planner')
// Variant name for every per-model variant - encodes which plan produced the
// results, so a plan v2 sweep is distinguishable at a glance.
const PLAN_VERSION = arg('--plan-version', 'plan-v1')
// How many ROWS the reviewed plan must contain — the tests PLUS the sign-in
// fixture that travels with them. The copy asserts it and the harness
// re-checks, because a partial copy is a silently smaller comparison.
const EXPECT_CASES = Number(arg('--expect-cases', '3'))
// How many TESTS the planner may emit. Distinct from the row count above:
// `maxTestCases` caps tests only, and the planner adds a sign-in fixture on
// top of them. Conflating the two caps the plan one test short.
const MAX_TESTS = Number(arg('--max-tests', '2'))
// The app that holds the ONE authored plan every model copies from.
const PLAN_APP_NAME = arg('--plan-app', 'bakeoff-control-plan')
// --plan-variant <id>: use an ALREADY-AUTHORED, already-reviewed plan as the
// source instead of planning a new one. This is the normal path — the plan is
// meant to be read and hand-corrected before eight models are scored on it, and
// a re-plan per sweep throws that review away. --plan-run <id> is the planning
// run it came from, recorded in the CSV note so a row can be traced to its plan.
const PLAN_VARIANT = arg('--plan-variant')
const PLAN_RUN_ID = arg('--plan-run')
// The workspace every per-model app is created under. Without this the seed
// falls back to its own default — the ORIGINAL pilot workspace — and the sweep
// scatters its apps outside the one place the results are meant to collect.
const WORKSPACE = arg('--workspace')
// Env shared by every seed invocation. The workspace is passed separately
// now, so this carries only the target-app settings a seed needs.
const seedBase = () => ({})
// The control plan itself. Two read-only searches on Admin > System Users -
// the surface this variant has produced the most hard-won selector knowledge
// about. One fails if the generator cannot drive the custom role dropdown; the
// other if it cannot write a sound negative assertion. Read-only by design, so
// no run needs to reset the target app.
const CONTROL_PROMPT = [
  'Sign in as the admin account provided, then plan exactly two tests against',
  'the Admin > System Users screen - nothing else.',
  '',
  '1. Filter the system users list by the ESS user role and check that at least',
  'one matching user row appears in the results table.',
  '',
  '2. Search the system users list for a username that does not exist and check',
  'that the "No Records Found" message appears.',
  '',
  'Both tests only read - do not create, edit or delete any user. For each test,',
  'check something that would actually break if the feature stopped working (a',
  'matching row being listed, the "No Records Found" text appearing), not just',
  'that a page loaded.',
].join('\n')
// × 30s ≈ 2 h max per run. Generous on purpose: hitting this cap aborts the
// whole sweep (the run can't be canceled — see the catch below), so the cap
// is a deadlock backstop, not a per-model budget. The old 45 min tripped on a
// merely-slow generator and cost two corrupted runs.
const POLL_CAP = Number(arg('--poll-cap', '240'))
// --poll-seconds: the wait between polls. The driver's own tests shorten it.
const POLL_SECONDS_ARG = arg('--poll-seconds', '30')
const POLL_SECONDS = Number(POLL_SECONDS_ARG)
if (!(Number.isFinite(POLL_SECONDS) && POLL_SECONDS > 0)) {
  console.error(`--poll-seconds needs a positive number. Got "${POLL_SECONDS_ARG}".`)
  process.exit(2)
}
const dryRun = process.argv.includes('--dry-run')
// --resume-phases: what each model's run does with the copied plan. The
// default, `generate`, writes the scripts and stops, as every earlier sweep
// did. `generate,execute` also runs them once, with no healing, so a row can
// say how many passed on the first try.
const RESUME_PHASES = arg('--resume-phases', 'generate').split(',').map(s => s.trim()).filter(Boolean)
if (RESUME_PHASES.length === 0 || RESUME_PHASES.some(ph => !['generate', 'execute', 'heal'].includes(ph))) {
  console.error(`--resume-phases takes generate, execute and heal, comma-separated. Got "${RESUME_PHASES.join(',')}".`)
  process.exit(2)
}
// --reset: restore the target app's baseline right before each run, so no
// run meets what an earlier one left in the app. The fresh variant per model
// already keeps OttoTester's side clean.
const RESET_EACH = process.argv.includes('--reset')
// --max-spend-cents: a hard ceiling on the sweep's spend, counting the runs
// already in the results file. Runs are serial, so only one reservation is
// ever outstanding.
const MAX_SPEND_ARG = arg('--max-spend-cents')
const MAX_SPEND = MAX_SPEND_ARG === undefined ? undefined : Number(MAX_SPEND_ARG)
if (MAX_SPEND !== undefined && !(Number.isFinite(MAX_SPEND) && MAX_SPEND > 0)) {
  console.error(`--max-spend-cents needs a positive number of cents. Got "${MAX_SPEND_ARG}".`)
  process.exit(2)
}
// --phoenix <url>: read each run's generator answer times from the traces
// Phoenix already keeps. The project is the backend's PHOENIX_PROJECT.
const PHOENIX = arg('--phoenix')?.replace(/\/+$/, '')
const PHOENIX_PROJECT = arg('--phoenix-project', 'ottotester')
// --answer-limit-seconds: the backend's MAX_AGENT_LLM_CALL_SECONDS, so an
// answer that ran for the whole limit counts as timed out. 0 turns that
// check off.
const ANSWER_LIMIT_ARG = arg('--answer-limit-seconds', '0')
const ANSWER_LIMIT_SECONDS = Number(ANSWER_LIMIT_ARG)
if (!(Number.isFinite(ANSWER_LIMIT_SECONDS) && ANSWER_LIMIT_SECONDS >= 0)) {
  console.error(`--answer-limit-seconds needs 0 (off) or a positive number of seconds. Got "${ANSWER_LIMIT_ARG}".`)
  process.exit(2)
}
const ANSWER_LIMIT_MS = ANSWER_LIMIT_SECONDS > 0 ? ANSWER_LIMIT_SECONDS * 1000 : undefined
// --answer-agent: whose answers --phoenix summarizes. The generator by
// default; the planner for a planner sweep.
const ANSWER_AGENT = arg('--answer-agent', 'generator')
if (!['planner', 'generator', 'healer'].includes(ANSWER_AGENT)) {
  console.error(`--answer-agent takes planner, generator or healer. Got "${ANSWER_AGENT}".`)
  process.exit(2)
}
// --agent-prompt-file: the Agent Prompt every fresh variant's run is given,
// read from a file, so in a planner sweep every planner plans from the same
// instructions. Used when the sweep plans in each run, not with --same-plan.
const AGENT_PROMPT_FILE = arg('--agent-prompt-file')
const AGENT_PROMPT = AGENT_PROMPT_FILE ? readFileSync(AGENT_PROMPT_FILE, 'utf8').trim() : undefined
if (AGENT_PROMPT_FILE && !AGENT_PROMPT) {
  console.error(`--agent-prompt-file ${AGENT_PROMPT_FILE} is empty.`)
  process.exit(2)
}
// --spent-before-cents: spend outside this results file that counts toward
// the cap, such as an earlier sweep's runs on the same budget.
const SPENT_BEFORE_ARG = arg('--spent-before-cents', '0')
const SPENT_BEFORE = Number(SPENT_BEFORE_ARG)
if (!(Number.isFinite(SPENT_BEFORE) && SPENT_BEFORE >= 0)) {
  console.error(`--spent-before-cents needs 0 or a positive number of cents. Got "${SPENT_BEFORE_ARG}".`)
  process.exit(2)
}

// Checked here rather than at first use, so a sweep missing either fails in a
// second instead of after seeding an app. `--workspace` is required
// now, not just for `--same-plan`: every call this script makes is
// workspace-scoped, including reading a run's results.
if (!SEED_TOKEN && !dryRun) { console.error('Set OTTO_TOKEN (personal access token) or pass --seed-token.'); process.exit(2) }
if (!WORKSPACE && !dryRun) { console.error('Pass --workspace <id>: every call is workspace-scoped.'); process.exit(2) }

// A run's cost in cents reaches only a request with global-admin authority;
// everyone else gets AI credits, which can't be compared across agents and
// are absent where credits are off. The budget below runs on those cents, so
// refuse now, before seeding or launching anything. `/api/me` reports the
// same flag the results route reads. The same check, with the same words,
// is `BakeoffClient.checkAuth` in src/client.ts; this script can't import it.
if (!dryRun) {
  const me = await fetch(`${BASE}/api/me`, { headers: { authorization: `Bearer ${SEED_TOKEN}` } }).catch((err) => {
    console.error(`Can't reach ${BASE}: ${err.message}`)
    process.exit(2)
  })
  if (!me.ok) { console.error(`Unexpected ${me.status} from ${BASE}/api/me while checking the token.`); process.exit(2) }
  if ((await me.json()).user?.isSuperadmin !== true) {
    console.error("This token can't read run costs. OttoTester sends a run's cost only to a global admin's personal access token. " +
      'Make OTTO_TOKEN while signed in as a global admin, then start the bake-off again. Nothing was launched.')
    process.exit(2)
  }
}
const planFile = JSON.parse(readFileSync(PLAN, 'utf8'))
// --only <label>: run a single entry from the plan file. The protocol calls for
// confirming a model actually emitted scripts before spending the next run, and
// that is a judgment made between runs — so the sweep is driven one model at a
// time off ONE plan file, rather than by maintaining a scratch file per model.
// Results accumulate in the same CSV, which is already resume-safe on `label`.
const ONLY = arg('--only')
const plan = ONLY ? planFile.filter((r) => r?.label === ONLY) : planFile
if (ONLY && plan.length === 0) {
  console.error(`--only "${ONLY}" matched no entry in ${PLAN}. Labels: ${planFile.map((r) => r?.label).join(', ')}`)
  process.exit(2)
}

// `label` is the resume key. A label carrying a comma, quote, or newline is
// quoted on write, and older copies of this script read it back with a naive
// `split(',')[0]`, so the run would repeat forever instead of being skipped.
// Reject those up front rather than corrupt a resume.
for (const [i, r] of plan.entries()) {
  if (typeof r?.label !== 'string' || !r.label.trim()) {
    console.error(`Plan entry ${i} is missing a non-empty "label".`)
    process.exit(2)
  }
  if (/[",\n]/.test(r.label)) {
    console.error(`Plan entry ${i} label ${JSON.stringify(r.label)} contains a comma, quote, or newline — not allowed (it is the resume key).`)
    process.exit(2)
  }
}

// With the cap on, every entry carries its worst case: the model's prices
// times the sweep's step and token limits, in cents. Or "rest": a model whose
// worst case is above the whole cap runs late in the sweep and holds what is
// left of it. Checked up front, so a missing one stops the sweep before it
// spends anything.
if (MAX_SPEND !== undefined) {
  for (const [i, r] of plan.entries()) {
    if (!(r.reserveCents === 'rest' || (Number.isFinite(r.reserveCents) && r.reserveCents > 0))) {
      console.error(`Plan entry ${i} (${r.label}) needs "reserveCents", its worst-case cost or "rest", because --max-spend-cents is set.`)
      process.exit(2)
    }
  }
  // A shared plan made inside the sweep is a paid planning run of its own,
  // launched before any reservation is taken. With the cap on, the plan must
  // be one already written and reviewed, named with --plan-variant.
  if (samePlan && !PLAN_VARIANT) {
    console.error('--max-spend-cents with --same-plan needs --plan-variant <id>: planning a new shared plan is a run the cap cannot reserve for.')
    process.exit(2)
  }
}

// An omitted agent is an EMPTY cell, not the string "undefined". The console
// prints "(instance default)" for the same case; writing `String(undefined)`
// into the CSV put the literal text `undefined` in the model columns, which
// then reads as a model name in any downstream analysis.
const csv = (v) => {
  const s = v === undefined || v === null ? '' : String(v)
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

// The plan score, the tests planned, written and passing (setup steps left
// out), tests failed, the planner's and generator's own cost and steps, one
// agent's answer times and the run's reservation were added for the
// generator and planner speed sweeps. A file with the
// older columns is refused below rather than appended to, because its rows
// would no longer line up with the header.
const HEADER = 'label,planner,generator,healer,runId,variantId,tqi,hqi,pqi,scriptCount,' +
  'testsPlanned,testsWritten,testsPassedFirstRun,testsPassed,testsFailed,testsErrored,' +
  'costCents,plannerCostCents,plannerSteps,' +
  'generatorCostCents,generatorSteps,answersAgent,answers,answerMedianMs,answerMaxMs,' +
  'answersOver120s,answersOver240s,answersTimedOut,reservedCents,wallMin,note'
const COLUMNS = HEADER.split(',')

// Read prior results for the resume check WITHOUT creating the file. Creating
// it up front meant a `--dry-run` (the natural first invocation — it is the
// only mode that needs no token) left behind a header-only CSV that is
// indistinguishable from "a sweep ran and produced nothing". That artifact
// cost a real investigation later, when the scores were sitting in the BI
// database the whole time. The file is now created lazily, on the first row
// actually written, so an empty CSV always means what it looks like.
const prior = existsSync(OUT) ? parseResults(readFileSync(OUT, 'utf8')) : { header: '', rows: [] }
if (prior.header && prior.header !== HEADER) {
  console.error(`${OUT} has an older column layout. Pass a new --out for this sweep.`)
  process.exit(2)
}
const done = new Set(prior.rows.map(r => r.label).filter(Boolean))

/** Append one result row, writing the header if the file is missing OR empty.
 * The empty case is not hypothetical: earlier versions of this script created a
 * header-only file up front, and a zero-byte leftover from that (or a stray
 * `touch`) would otherwise swallow the header and yield a columnless CSV.
 * `fields` is keyed by column name; a column it leaves out is written empty. */
const appendRow = (fields) => {
  if (!existsSync(OUT) || statSync(OUT).size === 0) writeFileSync(OUT, HEADER + '\n')
  appendFileSync(OUT, COLUMNS.map(c => csv(fields[c])).join(',') + '\n')
  // Keep the resume set and the spend history current within this process
  // too, so a plan that repeats a label doesn't run it a second time and the
  // next reservation sees this run's cost.
  done.add(String(fields.label))
  prior.rows.push(Object.fromEntries(COLUMNS.map(c => [c, fields[c] === undefined || fields[c] === null ? '' : String(fields[c])])))
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms))
/**
 * Seed an app, a variant, a credential and two run templates.
 *
 * The calls, made here, rather than shelling into the engine's own copy of
 * this sequence. That copy still exists as `seedWorkspace.ts` and still
 * serves the first-run demo, but running it needed a relative path into the
 * engine's own directory — the last thing tying this package to the
 * repository's shape rather than to the API. Five requests is a cheaper
 * duplicate than that coupling.
 */
const seed = async (env, workspaceId) => {
  const ws = `/api/workspaces/${workspaceId}`
  const name = env.SEED_APP_NAME || 'Bake-off app'
  const baseUrl = env.SEED_APP_BASE_URL || process.env.SEED_APP_BASE_URL || 'http://host.docker.internal:8080'
  const maxCases = Number(env.SEED_MAX_TEST_CASES || 4)
  const phases = (env.SEED_PHASES || 'plan,generate,execute,heal').split(',')

  const app = await api('POST', `${ws}/applications`, { name })
  const variant = await api('POST', `${ws}/variants`, {
    applicationId: app._id,
    name: env.SEED_VARIANT_NAME || 'Local',
    baseUrl,
    status: 'production',
    pages: [],
  })
  await api('PUT', `${ws}/test-data/${variant._id}/credentials`, [{
    id: randomUUID(),
    role: 'Admin',
    label: 'Admin',
    steps: [{
      name: 'step-1',
      method: 'basic',
      username: env.SEED_APP_USERNAME || process.env.SEED_APP_USERNAME || 'Admin',
      password: env.SEED_APP_PASSWORD || process.env.SEED_APP_PASSWORD || '',
      loginUrl: `${baseUrl}/web/index.php/auth/login`,
      loginUrlSource: 'operator',
    }],
    loginFixtureBinding: { mode: 'auto' },
  }])

  // Its own templates rather than the three the variant create makes in the
  // background: those are `isDefault` and are what the Run and Resume buttons
  // open, and they may not exist yet.
  const generation = await api('POST', `${ws}/run-templates`, {
    kind: 'generation',
    applicationId: app._id,
    variantId: variant._id,
    name: `${name} — seeded generation`,
    ...(env.SEED_AGENT_PROMPT ? { aiInstructions: env.SEED_AGENT_PROMPT } : {}),
    maxTestCases: maxCases,
    phases,
  })
  const resume = await api('POST', `${ws}/run-templates`, {
    kind: 'resume',
    applicationId: app._id,
    variantId: variant._id,
    name: `${name} — seeded resume (${RESUME_PHASES.join(', ')})`,
    phaseFilter: RESUME_PHASES,
    maxTestCases: maxCases,
  })

  return {
    workspaceId,
    applicationId: app._id,
    variantId: variant._id,
    generationTemplateId: generation._id,
    resumeTemplateId: resume._id,
  }
}

/**
 * A workspace API call with the seeding token.
 *
 * The plan copy and the run launch both go through here now. They used to
 * reach the engine directly — the copy by running a script inside the backend
 * container, the launch through the operator route — and neither needed to.
 */
const api = async (method, path, body) => {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { authorization: `Bearer ${SEED_TOKEN}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`)
  return text ? JSON.parse(text) : undefined
}

/**
 * Copy the reviewed plan into a freshly seeded variant.
 *
 * `expectedRows` is required by the route and is the same safety check the
 * script took as `--expect`: a copy landing a different number of rows is a
 * failed copy, not a smaller one, and a model scored on a short plan is worse
 * than a model not scored at all.
 */
const copyPlan = async (ws, appId, toVariant, fromVariant, expected) =>
  api('POST', `/api/workspaces/${ws}/test-plans/${appId}/${toVariant}/copy-from/${fromVariant}`,
      { expectedRows: expected })

/**
 * Check the source plan before seeding anything.
 *
 * Weaker than the `--check` mode it replaces, deliberately. That ran the
 * server's own `assertCopyable` — dependencies inside the set, no state
 * fixture, inline data values — and there is no endpoint for it. This counts
 * the rows, which is the failure that actually happened (a source with the
 * wrong number of cases), and leaves the structural checks to the first real
 * copy. So an unusable source now costs one seeded app instead of none, rather
 * than the eight it cost before any of this existed.
 */
const checkSourcePlan = async (ws, variantId, expected) => {
  const variant = await api('GET', `/api/workspaces/${ws}/variants/${variantId}`)
  const appId = variant.applicationId
  const cases = await api('GET', `/api/workspaces/${ws}/test-plans/${appId}/${variantId}/test-cases`)
  if (cases.length !== expected) {
    throw new Error(`source plan has ${cases.length} row(s), expected ${expected} — fix it before sweeping`)
  }
  return cases.length
}

/**
 * Launch a run with per-agent model overrides.
 *
 * The workspace route, with the seeding token — not the operator one. This
 * used to go through `/api/admin/runs` back when the results read needed an
 * operator token and one credential was simpler than two. Launching never
 * needed it: `POST /api/runs` takes the same `templateId` and
 * `modelOverrides`, reaches the same `launchRun`, and accepts an override
 * from any api-key request.
 *
 * Unscoped on purpose, and the only path here that is: it resolves the
 * workspace from the template rather than the URL.
 */
async function launch(templateId, mo) {
  const r = await fetch(`${BASE}/api/runs`, {
    method: 'POST',
    headers: { authorization: `Bearer ${SEED_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ templateId, modelOverrides: mo }),
  })
  if (!r.ok) throw new Error(`launch ${r.status}: ${(await r.text()).slice(0, 200)}`)
  return (await r.json()).runId
}
/** Thrown when a run outlives POLL_CAP. Distinct from an ordinary failure
 * because the run is still EXECUTING server-side — see the abort below.
 * Carries the runId: it is the one thing the operator needs to check on (or
 * wait out) the straggler, and it is not otherwise in scope at the catch. */
class PollTimeout extends Error {
  constructor(message, runId) {
    super(message)
    this.runId = runId
  }
}

/** A finished run whose results came back without its cost. The start-up
 * check refuses a token that can't read costs, so this means the token lost
 * global-admin authority mid-sweep. Every later run would be paid for and go
 * unrecorded too, so the sweep stops, like on a poll timeout. */
class CostUnreadable extends Error {
  constructor(runId) {
    super(`run ${runId} came back without its cost. The token may have lost global-admin authority.`)
    this.runId = runId
  }
}

async function poll(runId) {
  for (let i = 0; i < POLL_CAP; i++) {
    // Workspace-scoped now, so this is the same credential as
    // everything else here. It used to be the one call needing an operator
    // token, because a run's scores and cost had no other route.
    const r = await fetch(`${BASE}/api/workspaces/${WORKSPACE}/bi/runs/${runId}`, {
      headers: { authorization: `Bearer ${SEED_TOKEN}` },
    })
    if (r.status === 200) return await r.json()
    if (r.status !== 404) throw new Error(`poll ${r.status}`)
    await sleep(POLL_SECONDS * 1000)
  }
  throw new PollTimeout(`poll timed out after ${POLL_CAP} ticks (${Math.round(POLL_CAP * POLL_SECONDS / 60)} min)`, runId)
}

/**
 * Summarize a finished run's generator answers from Phoenix.
 *
 * The query is narrowed to the run's own start and end, so it reads that
 * run's spans rather than the whole trace history. Returns undefined, and
 * the row leaves those cells empty, when Phoenix cannot be read: the times
 * are worth having, not worth losing a finished run over.
 */
async function readAnswerTimes(runId, m) {
  try {
    const window = `start_time=${new Date(m.startedAt).toISOString()}&end_time=${new Date(m.completedAt).toISOString()}`
    const spans = []
    let cursor
    for (let page = 0; page < 100; page++) {
      const url = `${PHOENIX}/v1/projects/${encodeURIComponent(PHOENIX_PROJECT)}/spans?limit=500&${window}` +
        (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '')
      const r = await fetch(url)
      if (!r.ok) throw new Error(`Phoenix answered ${r.status}`)
      const body = await r.json()
      spans.push(...(body.data ?? []))
      cursor = body.next_cursor
      if (!cursor) break
    }
    return answerStats(spans, runId, ANSWER_LIMIT_MS, ANSWER_AGENT)
  } catch (e) {
    console.error(`      answer times not read: ${e instanceof Error ? e.message : String(e)}`)
    return undefined
  }
}

/**
 * A run's tests, setup steps left out: how many it planned, how many it
 * wrote, and how many of those passed on their first run.
 *
 * The run's own record counts every row it planned and has a result for
 * each script it ran, by name. The variant says which rows are setup steps.
 * A test the generator could not write is removed from the variant, while a
 * setup step is kept and marked blocked, so the rows planned less today's
 * setup steps is the tests planned. Empty when either cannot be read.
 */
async function readTestCounts(runId, appId, variantId) {
  try {
    const run = await api('GET', `/api/runs/${runId}`)
    const cases = await api('GET', `/api/workspaces/${WORKSPACE}/test-plans/${appId}/${variantId}/test-cases`)
    const setupSteps = cases.filter(c => c.type === 'fixture').length
    const tests = new Set(cases.filter(c => c.type !== 'fixture').map(c => c.name))
    const results = (run.results ?? []).filter(r => tests.has(r.name))
    return {
      testsPlanned: typeof run.plannedCount === 'number' ? run.plannedCount - setupSteps : undefined,
      testsWritten: results.length,
      testsPassedFirstRun: results.filter(r => r.status === 'passed').length,
    }
  } catch {
    return {}
  }
}

/**
 * Write a finished run's result row, and return the line the console shows.
 *
 * One place for it, used both when this invocation launched the run and
 * when it finds one an earlier invocation left running.
 */
async function recordResult({ label, planner, generator, healer, runId, variantId, appId, reservation }, j) {
  const m = j.runMetrics
  // Without this a blank cost would go into a normal row, which the cap
  // can't count. Thrown, it becomes an ERROR row that keeps the run id and
  // its reservation.
  if (typeof m?.totalCostCents !== 'number' || !Number.isFinite(m.totalCostCents)) throw new CostUnreadable(runId)
  // A generate-only resume never plans, so it has no plan score of its own.
  // The gate the previous sweep lacked: nine rows recorded quality numbers
  // for runs that generated nothing. A score without a script is not a
  // measurement, so none is written. The row still carries the run's cost:
  // it was charged for, and the cap and the cost per attempted test need it.
  const scriptCount = j.generatedCount ?? 0
  const empty = Boolean(shared) && scriptCount === 0
  const gen = m.byAgent?.generator
  const pl = m.byAgent?.planner
  const times = PHOENIX ? await readAnswerTimes(runId, m) : undefined
  // A same-plan run was handed a fixed plan, so it has nothing of its own
  // to count.
  const counts = shared || !appId ? {} : await readTestCounts(runId, appId, variantId)
  // PQI is not reported with --same-plan: one fixed plan makes it constant
  // across the sweep, and reporting it invites reading it as a result.
  appendRow({
    label, planner: shared ? '' : planner, generator, healer, runId, variantId: variantId || '',
    tqi: empty ? '' : j.scoreSummary?.tqi, hqi: empty ? '' : j.healRadar?.hqi,
    pqi: shared ? '' : j.planRadar?.pqi, scriptCount, ...counts,
    testsPassed: m.testsPassed, testsFailed: m.testsFailed, testsErrored: m.testsErrored,
    costCents: m.totalCostCents, plannerCostCents: pl?.costCents, plannerSteps: pl?.iters,
    generatorCostCents: gen?.costCents, generatorSteps: gen?.iters,
    answersAgent: times ? ANSWER_AGENT : '',
    answers: times?.answers, answerMedianMs: times?.medianMs, answerMaxMs: times?.maxMs,
    answersOver120s: times?.over120s, answersOver240s: times?.over240s, answersTimedOut: times?.timedOut,
    reservedCents: reservation || '',
    wallMin: Math.round(m.pipelineWallMs / 60000),
    note: (empty ? 'ERROR: generated 0 scripts - no quality score recorded. ' : '') + (shared ? 'plan ' + shared.planRunId : ''),
  })
  return 'DONE: ' + (empty ? 'NO SCRIPTS' : 'TQI ' + j.scoreSummary?.tqi) + ' | ' + scriptCount + ' script(s) | ' +
    m.totalCostCents + 'c' + (times ? ` | ${times.answers} ${ANSWER_AGENT} answer(s), median ${times.medianMs}ms, slowest ${times.maxMs}ms` : '')
}

/** A finished run's real cost, or undefined while it has no results yet. */
async function readRunCost(runId) {
  const r = await fetch(`${BASE}/api/workspaces/${WORKSPACE}/bi/runs/${runId}`, {
    headers: { authorization: `Bearer ${SEED_TOKEN}` },
  })
  if (r.status !== 200) return undefined
  return (await r.json()).runMetrics?.totalCostCents
}

console.log(`[matrix] ${plan.length} run(s) | base ${BASE} | out ${OUT}${samePlan ? ' | SAME-PLAN' : ''}`)

/** Same-plan setup: seed one variant, plan once, and keep the ids every
 * generator run will reuse. Returns { variantId, resumeTemplateId, pqi }. */
async function planOnce() {
  // Derive from the UNFILTERED plan file. `plan` may have been narrowed by
  // --only, and the plan every model is scored on must not depend on which
  // model happens to be running: picking the planner out of the filtered list
  // would silently author a different plan for a resumed sweep than for the
  // first one.
  const plannerSpec = PLANNER || planFile.find(r => r.planner)?.planner
  console.log(`\n[same-plan] seeding one variant and planning once with ${plannerSpec || '(instance default)'}…`)
  const seedOut = await seed({
    ...seedBase(),
    SEED_PHASES: 'plan',
    SEED_MAX_TEST_CASES: String(MAX_TESTS),
    SEED_APP_NAME: PLAN_APP_NAME,
    SEED_VARIANT_NAME: PLAN_VERSION + '-source',
    SEED_AGENT_PROMPT: CONTROL_PROMPT,
  }, WORKSPACE)
  const variantId = seedOut.variantId
  const templateId = seedOut.generationTemplateId
  const resumeTemplateId = seedOut.resumeTemplateId
  if (!variantId || !templateId || !resumeTemplateId) {
    throw new Error('seed returned no variant / generation / resume id: ' + JSON.stringify(seedOut))
  }
  // No AUT reset: the control plan is read-only, so there is no state to
  // restore, and this run only plans (SEED_PHASES=plan) so it writes nothing
  // either way.
  const runId = await launch(templateId, plannerSpec ? { planner: plannerSpec } : {})
  console.log(`[same-plan] planning run ${runId} — polling…`)
  const j = await poll(runId)
  const pqi = j.planRadar?.pqi ?? ''
  const cases = j.runMetrics?.testCaseCount
  console.log(`[same-plan] plan ready: PQI ${pqi} | variant ${variantId}`)
  console.log(`[same-plan] every generator below is scored on THIS plan (run ${runId}${cases ? `, ${cases} cases` : ''}).`)
  return { variantId, resumeTemplateId, pqi, planRunId: runId }
}

/** Adopt a plan that was already authored and REVIEWED, instead of planning a
 * fresh one. The protocol is "author once, review it, copy it to every model";
 * `planOnce()` re-plans on every sweep, which silently discards that review and
 * hands the generators a plan nobody read. Re-running a sweep (a straggler, an
 * added model, a second pass) must reuse the SAME plan or the new rows are not
 * comparable with the old ones — so the reviewed variant is an input. */
async function adoptPlan(variantId) {
  console.log(`\n[same-plan] adopting the reviewed plan in variant ${variantId} (no re-planning).`)
  // Fail loudly here rather than after seeding N apps: the copy asserts the
  // same thing per model, but discovering an unusable source on model 1 wastes
  // a seed, and on model 8 wastes the sweep.
  const rows = await checkSourcePlan(WORKSPACE, variantId, EXPECT_CASES)
  console.log('[same-plan] source plan checks out: ' + rows + ' row(s)')
  return { variantId, resumeTemplateId: null, pqi: '', planRunId: PLAN_RUN_ID || '(pre-authored)' }
}

// Seeding into the wrong workspace is silent and only discovered once the runs
// are done and the results are not where they should be. The seed's own default
// is the ORIGINAL pilot workspace, so an omitted --workspace does not fail — it
// quietly scatters a whole sweep. Refuse rather than warn.
if (samePlan && !dryRun && !WORKSPACE) {
  console.error('--same-plan needs --workspace <id>: without it every per-model app is seeded into the')
  console.error('seed script\'s default workspace instead of the one collecting this sweep\'s results.')
  process.exit(2)
}

const shared = samePlan && !dryRun ? (PLAN_VARIANT ? await adoptPlan(PLAN_VARIANT) : await planOnce()) : null

// The spend so far, for the cap, over the latest row of each label. A run
// left pending, or whose poll gave up, in an earlier invocation may have
// finished since: its real cost is read and filled into its row here, in
// memory only, so the spend and the next reservation both use it. Until
// then its reservation stands in.
if (MAX_SPEND !== undefined && !dryRun) {
  // A run an earlier invocation launched and was killed while waiting on is
  // waited for here, before anything else launches, and its full row is
  // written. Runs stay one at a time, so no new run resets the app under it.
  for (const row of latestByLabel(prior.rows)) {
    if (!row.runId || !String(row.note).startsWith('PENDING')) continue
    console.log(`[adopt] ${row.label}: run ${row.runId} was left running by an earlier invocation; waiting for it`)
    let j
    try {
      j = await poll(row.runId)
    } catch (e) {
      // Still going after the whole poll allowance: launching another run now
      // would reset the app under it, so stop and let the operator wait.
      console.error(`[adopt] ABORTING: run ${row.runId} is still running. Wait for it to finish, then run again.`)
      console.error(`[adopt] ${e instanceof Error ? e.message : String(e)}`)
      process.exit(1)
    }
    const variant = row.variantId ? await api('GET', `/api/workspaces/${WORKSPACE}/variants/${row.variantId}`) : undefined
    console.log('[adopt]   ' + await recordResult({
      label: row.label, planner: row.planner, generator: row.generator, healer: row.healer, runId: row.runId,
      variantId: row.variantId, appId: variant?.applicationId, reservation: Number(row.reservedCents) || 0,
    }, j))
  }
  for (const row of latestByLabel(prior.rows)) {
    if (!row.runId || String(row.costCents).trim()) continue
    const cost = await readRunCost(row.runId)
    if (cost === undefined) continue
    row.costCents = String(cost)
    console.log(`[budget] ${row.label}: run ${row.runId} has finished since, at ${cost}c`)
  }
  const unaccounted = unaccountedRuns(latestByLabel(prior.rows))
  if (unaccounted.length > 0) {
    console.error(`[budget] ${unaccounted.length} run(s) in ${OUT} have no cost and no reservation, so the cap cannot count them:`)
    for (const r of unaccounted) console.error(`[budget]   ${r.label}: run ${r.runId}`)
    console.error('[budget] Wait for them to finish, so their cost can be read, then run again.')
    process.exit(2)
  }
  console.log(`[budget] spent so far ${SPENT_BEFORE + spentCents(latestByLabel(prior.rows))}c of ${MAX_SPEND}c` +
    (SPENT_BEFORE ? ` (${SPENT_BEFORE}c of it before this results file)` : ''))
}

for (const run of plan) {
  const { label, planner, generator, healer } = run
  if (done.has(label)) { console.log(`[skip] ${label} (already in results)`); continue }
  const mo = {}
  if (planner) mo.planner = planner
  if (generator) mo.generator = generator
  if (healer) mo.healer = healer
  // An omitted agent keeps the instance default — say so, rather than
  // printing "undefined" in the mode people use to check their plan.
  const shown = (v) => v || '(instance default)'
  console.log(`\n[run] ${label}\n      planner=${shown(planner)}\n      generator=${shown(generator)}\n      healer=${shown(healer)}`)
  if (dryRun) continue
  // Checked before anything is seeded, so a sweep the cap stops leaves no
  // empty app behind.
  let reservation = 0
  if (MAX_SPEND !== undefined) {
    const ledger = latestByLabel(prior.rows)
    const spent = SPENT_BEFORE + spentCents(ledger)
    const worst = run.reserveCents === 'rest' ? MAX_SPEND - spent : run.reserveCents
    reservation = reservationFor(worst, { planner: shared ? '' : planner, generator, healer }, ledger)
    // Nothing left to hold is a stop too: a run launched on a reservation of
    // nothing would be spending past the cap from its first answer.
    if (reservation <= 0 || !fitsUnderCap(spent, reservation, MAX_SPEND)) {
      console.error(`\n[budget] STOPPING before ${label}: ${spent}c spent + ${reservation}c reserved would pass the ${MAX_SPEND}c cap.`)
      console.error('[budget] Raise --max-spend-cents only with the go-ahead of whoever set it. The results file is resume-safe.')
      break
    }
    console.log(`      reserving ${reservation}c (${spent}c spent of ${MAX_SPEND}c)`)
  }
  let launchedRunId = ''
  try {
    let templateId
    let variantId
    let appId
    let launchOverrides = mo
    if (shared) {
      // Every model gets its OWN app + variant, named for the model.
      // Hints are variant-scoped and are retrieved into agent prompts, so a
      // shared variant lets the Nth model work from lessons the 1st model's
      // failures paid for. A fresh variant has nothing to reset and therefore
      // nothing to forget; the sweep this replaced reset a shared variant and
      // produced nine unusable rows.
      const seedOut = await seed(
        { ...seedBase(), SEED_PHASES: 'plan', SEED_APP_NAME: label,
          SEED_VARIANT_NAME: PLAN_VERSION, SEED_MAX_TEST_CASES: String(MAX_TESTS) },
        WORKSPACE)
      variantId = seedOut.variantId
      appId = seedOut.applicationId
      templateId = seedOut.resumeTemplateId
      if (!variantId || !appId || !templateId) {
        throw new Error('seed returned no variant / application / resume id: ' + JSON.stringify(seedOut))
      }
      console.log('      own app "' + label + '" -> variant ' + variantId.slice(0, 8))

      // Copy the ONE reviewed plan in. The script asserts the plan is copyable
      // and reads the result back - a silent no-copy would give this model an
      // empty variant and a meaningless score.
      const { copiedRows: copied } = await copyPlan(
        WORKSPACE, appId, variantId, shared.variantId, EXPECT_CASES)
      if (copied !== EXPECT_CASES) {
        throw new Error('plan copy landed ' + (copied || '0') + ' case(s), expected ' + EXPECT_CASES)
      }
      console.log('      plan copied: ' + copied + ' case(s)')

      // Only the generator varies - planning already happened, and a resume
      // run does not plan, so passing a planner override here would be a lie.
      launchOverrides = generator ? { generator } : {}
    } else {
      // Named for the entry, like the same-plan apps, so each run's app can
      // be found in the workspace.
      const seedEnv = { ...seedBase(), SEED_APP_NAME: label }
      if (SEED_PHASES) seedEnv.SEED_PHASES = SEED_PHASES
      if (AGENT_PROMPT) seedEnv.SEED_AGENT_PROMPT = AGENT_PROMPT
      if (process.argv.includes('--max-tests')) seedEnv.SEED_MAX_TEST_CASES = String(MAX_TESTS)
      const seedOut = await seed(seedEnv, WORKSPACE)
      templateId = seedOut.generationTemplateId
      variantId = seedOut.variantId
      appId = seedOut.applicationId
      if (!templateId) throw new Error('seed returned no generation template id: ' + JSON.stringify(seedOut))
      console.log('      fresh variant -> template ' + templateId)
    }
    // The target app is reset only with --reset. The control plan is
    // read-only and leaves nothing to restore, but a sweep that must show
    // every attempt starting from the same app asks for it anyway.
    if (RESET_EACH) execFileSync('docker', ['exec', APP, RESET_CMD], { stdio: 'inherit' })
    // With the cap on, the reservation is written down before the launch and
    // again with the run id after it, so a sweep killed while it waits still
    // counts the run on restart, and does not launch it a second time.
    const pending = (runId, note) => appendRow({
      label, planner: shared ? '' : planner, generator, healer, runId, variantId: variantId || '',
      reservedCents: reservation, note,
    })
    if (MAX_SPEND !== undefined) pending('', 'PENDING: launching. If this stays the last row, check the workspace for the run before deleting it.')
    const runId = await launch(templateId, launchOverrides)
    launchedRunId = runId
    if (MAX_SPEND !== undefined) pending(runId, 'PENDING: running')
    console.log(`      launched ${runId} — polling…`)
    // 4. poll + collect the auditor scores
    const j = await poll(runId)
    console.log('      ' + await recordResult({ label, planner, generator, healer, runId, variantId, appId, reservation }, j))
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.error(`      FAIL ${label}: ${msg}`)
    // Keep the runId on any failure after launch. On a timeout the run is
    // still going, so this is the handle for checking on it; either way it is
    // charged for, so the cap counts it at its reservation until its real
    // cost can be read.
    const runIdForRow = e instanceof PollTimeout ? e.runId : launchedRunId
    appendRow({
      label, planner, generator, healer, runId: runIdForRow,
      reservedCents: runIdForRow && reservation ? reservation : '',
      note: 'ERROR: ' + msg,
    })
    // A poll timeout is NOT a run that ended — the run is still executing
    // server-side, and there is no cancel endpoint to stop it. Every run in
    // this matrix drives the SAME target app and resets it on start, so
    // continuing to the next combo puts two runs on one app: the newcomer
    // resets the database out from under the straggler, and both results are
    // garbage. (That is exactly what happened to the first hy3 pair.) Stop the
    // sweep and let the operator deal with the straggler; the CSV is
    // resume-safe, so re-running picks up where this left off.
    if (e instanceof PollTimeout) {
      console.error(`\n[matrix] ABORTING: ${label} (run ${e.runId}) is still running server-side and cannot be canceled.`)
      console.error('[matrix] Wait for it to finish (or restart the backend), then re-run to resume.')
      console.error(`[matrix] Raise --poll-cap if this model is simply slow (current: ${POLL_CAP} ticks).`)
      break
    }
    if (e instanceof CostUnreadable) {
      console.error(`\n[matrix] ABORTING: ${label} (run ${e.runId}) came back without its cost, so later runs would go unrecorded.`)
      console.error('[matrix] Check that OTTO_TOKEN still belongs to a global admin, then re-run to resume.')
      break
    }
  }
}
console.log(`\n[matrix] complete → ${OUT}`)
