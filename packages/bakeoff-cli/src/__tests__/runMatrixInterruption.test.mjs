/**
 * The spend cap survives a sweep that is killed while a run is going.
 *
 * Runs the real `run-matrix.mjs` as a child process against a small fake of
 * the OttoTester routes it calls, kills it once a run has launched, and
 * starts it again. The ledger tests cover the arithmetic; this covers what
 * the driver writes down, and when, which only shows up across a restart.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parseResults, latestByLabel } from '../../sweepLedger.mjs'

const DRIVER = path.resolve(import.meta.dirname, '../../run-matrix.mjs')
const WS = 'ws-1'
const PLAN_VARIANT = 'plan-src'

/** A fake of the routes the driver calls. `finished` holds the runs whose
 * results are ready, keyed by run id, with their cost in cents. */
function fakeOttoTester() {
  const state = { launches: 0, finished: new Map(), seeded: 0, templates: [], superadmin: true, costHidden: false }
  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      const url = req.url ?? ''
      const m = req.method
      // The token check the driver makes before anything else.
      if (m === 'GET' && url === '/api/me') return json(res, 200, { user: { id: 'u-1', isSuperadmin: state.superadmin } })
      if (m === 'GET' && url === `/api/workspaces/${WS}/variants/${PLAN_VARIANT}`) return json(res, 200, { applicationId: 'app-src' })
      if (m === 'GET' && url === `/api/workspaces/${WS}/test-plans/app-src/${PLAN_VARIANT}/test-cases`) return json(res, 200, [{}, {}, {}])
      if (m === 'POST' && url === `/api/workspaces/${WS}/applications`) return json(res, 200, { _id: `app-${++state.seeded}` })
      if (m === 'POST' && url === `/api/workspaces/${WS}/variants`) return json(res, 200, { _id: `var-${state.seeded}` })
      if (m === 'PUT' && url.startsWith(`/api/workspaces/${WS}/test-data/`)) return json(res, 200, {})
      if (m === 'POST' && url === `/api/workspaces/${WS}/run-templates`) {
        state.templates.push(JSON.parse(body))
        return json(res, 200, { _id: `tpl-${state.seeded}-${Math.random()}` })
      }
      // A run that planned: the sign-in step and the two tests the generator
      // kept. It planned a third test and could not write it.
      if (m === 'GET' && /\/test-plans\/app-\d+\/var-\d+\/test-cases$/.test(url)) {
        return json(res, 200, [{ type: 'fixture', name: 'Login' }, { type: 'test', name: 't1' }, { type: 'test', name: 't2' }])
      }
      if (m === 'GET' && /^\/api\/workspaces\/[^/]+\/variants\/var-\d+$/.test(url)) {
        return json(res, 200, { applicationId: url.replace(/.*\/var-/, 'app-') })
      }
      if (m === 'GET' && /^\/api\/runs\/run-\d+$/.test(url)) {
        return json(res, 200, {
          plannedCount: 4,
          results: [{ name: 'Login', status: 'passed' }, { name: 't1', status: 'passed' }, { name: 't2', status: 'failed' }, { name: 'seed', status: 'passed' }],
        })
      }
      if (m === 'POST' && url.includes('/copy-from/')) return json(res, 200, { copiedRows: 3 })
      if (m === 'POST' && url === '/api/runs') return json(res, 200, { runId: `run-${++state.launches}` })
      const bi = url.match(new RegExp(`^/api/workspaces/${WS}/bi/runs/(.+)$`))
      if (m === 'GET' && bi) {
        const cost = state.finished.get(bi[1])
        if (cost === undefined) return json(res, 404, { error: 'Run not found' })
        // What a token without global-admin authority is sent: no cent fields.
        if (state.costHidden) {
          return json(res, 200, {
            generatedCount: 3, scoreSummary: { tqi: 70 }, planRadar: { pqi: 80 },
            runMetrics: { testsPassed: 1, testsFailed: 1, testsErrored: 0, pipelineWallMs: 60_000, byAgent: {} },
          })
        }
        return json(res, 200, {
          generatedCount: 3,
          scoreSummary: { tqi: 70 },
          planRadar: { pqi: 80 },
          runMetrics: {
            totalCostCents: cost, testsPassed: 1, testsFailed: 1, testsErrored: 0, pipelineWallMs: 60_000,
            byAgent: { generator: { costCents: cost - 15, iters: 20 }, planner: { costCents: 5, iters: 12 } },
            startedAt: new Date().toISOString(), completedAt: new Date().toISOString(),
          },
        })
      }
      json(res, 500, { error: `fake has no route for ${m} ${url}` })
    })
  })
  return { server, state }
}

let dir
let fake
let base

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'run-matrix-'))
  fake = fakeOttoTester()
  await new Promise(resolve => fake.server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${fake.server.address().port}`
  // Two runs that each reserve 600c, under a 1000c cap: only one fits
  // while the first one's cost is unknown.
  writeFileSync(path.join(dir, 'plan.json'), JSON.stringify([
    { label: 'gen-a-r1', generator: 'ottocloud:maker/a', reserveCents: 600 },
    { label: 'gen-b-r1', generator: 'ottocloud:maker/b', reserveCents: 600 },
  ]))
})

afterEach(async () => {
  await new Promise(resolve => fake.server.close(resolve))
  rmSync(dir, { recursive: true, force: true })
})

/** The generator sweep's shape: one shared, already written plan. */
const SAME_PLAN = ['--same-plan', '--plan-variant', PLAN_VARIANT]

/** Start the driver. Resolves with its output and exit code; `killWhen`,
 * if given, is checked every 50ms and kills the driver once it is true.
 * `mode` is the arguments that pick the sweep's shape. */
function runDriver(killWhen, mode = SAME_PLAN) {
  const out = path.join(dir, 'results.csv')
  const child = spawn(process.execPath, [
    DRIVER, '--plan', path.join(dir, 'plan.json'), '--out', out, '--base-url', base,
    '--workspace', WS, ...mode,
    '--max-spend-cents', '1000', '--poll-seconds', '0.05', '--poll-cap', '100000',
  ], { env: { ...process.env, OTTO_TOKEN: 'otto_pat_test' } })
  let output = ''
  child.stdout.on('data', d => { output += d })
  child.stderr.on('data', d => { output += d })
  const watch = killWhen && setInterval(() => { if (killWhen()) child.kill() }, 50)
  return new Promise(resolve => child.on('exit', (code) => {
    if (watch) clearInterval(watch)
    resolve({ code, output, rows: existsSync(out) ? parseResults(readFileSync(out, 'utf8')).rows : [] })
  }))
}

const csvHasRun = (runId) => () => {
  const out = path.join(dir, 'results.csv')
  return existsSync(out) && readFileSync(out, 'utf8').includes(runId)
}

describe('run-matrix.mjs, killed while a run is going', () => {
  it('writes the run down before waiting on it, and a restart neither forgets it nor launches it again', async () => {
    const first = await runDriver(csvHasRun('run-1'))
    expect(fake.state.launches).toBe(1)
    const pending = latestByLabel(first.rows).find(r => r.label === 'gen-a-r1')
    expect(pending).toMatchObject({ runId: 'run-1', reservedCents: '600', costCents: '' })

    // run-1 is still going, so a restart waits on it rather than launching
    // anything that would reset the app under it, and gives up at its poll
    // allowance without launching.
    const waiting = await runDriver(undefined, [...SAME_PLAN, '--poll-cap', '3'])
    expect(waiting.code).toBe(1)
    expect(waiting.output).toContain('[adopt] ABORTING: run run-1 is still running')
    expect(fake.state.launches).toBe(1)

    // Once it finishes, its row is written, and its 700c leaves no room for
    // the second run's 600c under the 1000c cap.
    fake.state.finished.set('run-1', 700)
    const after = await runDriver()
    expect(after.code).toBe(0)
    expect(latestByLabel(after.rows).find(r => r.label === 'gen-a-r1')).toMatchObject({ runId: 'run-1', costCents: '700' })
    expect(after.output).toContain('STOPPING before gen-b-r1: 700c spent + 600c reserved')
    expect(fake.state.launches).toBe(1)
  }, 30_000)

  it('counts a pending run at its real cost once it has finished, and carries on', async () => {
    await runDriver(csvHasRun('run-1'))
    fake.state.finished.set('run-1', 100)
    fake.state.finished.set('run-2', 120)

    const restart = await runDriver()
    expect(restart.code).toBe(0)
    expect(restart.output).toContain('[adopt] gen-a-r1: run run-1 was left running')
    expect(latestByLabel(restart.rows).find(r => r.label === 'gen-a-r1')).toMatchObject({ costCents: '100' })
    expect(restart.output).toContain('reserving 600c (100c spent of 1000c)')
    expect(fake.state.launches).toBe(2)
    const done = latestByLabel(restart.rows).find(r => r.label === 'gen-b-r1')
    expect(done).toMatchObject({ runId: 'run-2', costCents: '120' })
  }, 30_000)

  it('holds what is left of the cap for an entry that reserves "rest"', async () => {
    writeFileSync(path.join(dir, 'plan.json'), JSON.stringify([
      { label: 'gen-a-r1', generator: 'ottocloud:maker/a', reserveCents: 600 },
      { label: 'gen-dear-r1', generator: 'ottocloud:maker/dear', reserveCents: 'rest' },
    ]))
    fake.state.finished.set('run-1', 100)
    fake.state.finished.set('run-2', 300)

    const run = await runDriver()
    expect(run.code).toBe(0)
    expect(run.output).toContain('reserving 900c (100c spent of 1000c)')
    expect(fake.state.launches).toBe(2)
  }, 30_000)

  it('refuses a capped restart over a run that has neither a cost nor a reservation', async () => {
    const out = path.join(dir, 'results.csv')
    // The header the driver writes, and one row an uncapped sweep leaves
    // when its poll gives up: a run id and nothing else.
    const header = 'label,planner,generator,healer,runId,variantId,tqi,hqi,pqi,scriptCount,' +
      'testsPlanned,testsWritten,testsPassedFirstRun,testsPassed,testsFailed,testsErrored,' +
      'costCents,plannerCostCents,plannerSteps,' +
      'generatorCostCents,generatorSteps,answersAgent,answers,answerMedianMs,answerMaxMs,' +
      'answersOver120s,answersOver240s,answersTimedOut,reservedCents,wallMin,note'
    const cells = header.split(',').map(c => ({ label: 'gen-a-r1', generator: 'ottocloud:maker/a', runId: 'run-9', note: 'ERROR: poll timed out' })[c] ?? '')
    writeFileSync(out, `${header}\n${cells.join(',')}\n`)

    const restart = await runDriver()
    expect(restart.code).toBe(2)
    expect(restart.output).toContain('have no cost and no reservation')
    expect(fake.state.launches).toBe(0)
  }, 30_000)
})

describe('run-matrix.mjs, planning in every run', () => {
  it('gives each run the Agent Prompt, counts spend from before, and records the plan', async () => {
    const promptFile = path.join(dir, 'prompt.txt')
    writeFileSync(promptFile, 'Plan one test for each of these four flows.\n')
    writeFileSync(path.join(dir, 'plan.json'), JSON.stringify([
      { label: 'plan-p-r1', planner: 'ottocloud:maker/p', reserveCents: 600 },
    ]))
    fake.state.finished.set('run-1', 100)

    const run = await runDriver(undefined, [
      '--agent-prompt-file', promptFile, '--seed-phases', 'plan,generate,execute', '--max-tests', '4',
      '--spent-before-cents', '300',
    ])
    expect(run.code).toBe(0)
    expect(run.output).toContain('reserving 600c (300c spent of 1000c)')
    const generation = fake.state.templates.find(t => t.kind === 'generation')
    expect(generation).toMatchObject({
      aiInstructions: 'Plan one test for each of these four flows.',
      maxTestCases: 4,
      phases: ['plan', 'generate', 'execute'],
    })
    expect(latestByLabel(run.rows)[0]).toMatchObject({
      // 4 rows planned less the 1 setup step; t1 and t2 written; t1 passed.
      planner: 'ottocloud:maker/p', pqi: '80', testsPlanned: '3', testsWritten: '2', testsPassedFirstRun: '1',
      scriptCount: '3',
      plannerCostCents: '5', plannerSteps: '12', costCents: '100',
    })
  }, 30_000)

  it('stops, keeping the run and its reservation, when a result comes back without its cost', async () => {
    const promptFile = path.join(dir, 'prompt.txt')
    writeFileSync(promptFile, 'Plan one test for each of these four flows.\n')
    writeFileSync(path.join(dir, 'plan.json'), JSON.stringify([
      { label: 'plan-p-r1', planner: 'ottocloud:maker/p', reserveCents: 300 },
      { label: 'plan-p-r2', planner: 'ottocloud:maker/p', reserveCents: 300 },
    ]))
    fake.state.finished.set('run-1', 100)
    fake.state.costHidden = true

    const run = await runDriver(undefined, ['--agent-prompt-file', promptFile, '--seed-phases', 'plan,generate,execute'])
    expect(run.output).toContain('ABORTING: plan-p-r1 (run run-1) came back without its cost')
    expect(fake.state.launches).toBe(1)
    expect(latestByLabel(run.rows)).toHaveLength(1)
    expect(latestByLabel(run.rows)[0]).toMatchObject({ label: 'plan-p-r1', runId: 'run-1', reservedCents: '300', costCents: '' })
    expect(latestByLabel(run.rows)[0].note).toMatch(/^ERROR: run run-1 came back without its cost/)
  }, 30_000)

  it('stops before the first launch when spend from before leaves no room', async () => {
    writeFileSync(path.join(dir, 'plan.json'), JSON.stringify([
      { label: 'plan-p-r1', planner: 'ottocloud:maker/p', reserveCents: 600 },
    ]))
    const run = await runDriver(undefined, ['--spent-before-cents', '500'])
    expect(run.output).toContain('STOPPING before plan-p-r1: 500c spent + 600c reserved')
    expect(fake.state.launches).toBe(0)
  }, 30_000)

  it('refuses a token that cannot read run costs, before seeding or launching anything', async () => {
    writeFileSync(path.join(dir, 'plan.json'), JSON.stringify([
      { label: 'plan-p-r1', planner: 'ottocloud:maker/p', reserveCents: 100 },
    ]))
    fake.state.superadmin = false
    const run = await runDriver(undefined, [])
    expect(run.code).toBe(2)
    expect(run.output).toContain("This token can't read run costs")
    expect(run.output).toContain('Nothing was launched')
    expect(fake.state.seeded).toBe(0)
    expect(fake.state.launches).toBe(0)
  }, 30_000)
})
