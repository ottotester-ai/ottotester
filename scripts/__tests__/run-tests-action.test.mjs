/**
 * The `run-tests` GitHub action's run link.
 *
 * The action used to print `<API host>/runs/<run id>`, a page the web app
 * doesn't have, so every link it gave led to a redirect. It now prints the
 * link the server sends: `run_url` on the async trigger reply, `runUrl` on
 * a run summary. These tests run the action's own script, read out of
 * `action.yml`, against a fake OttoTester, and read what it prints and what
 * it writes to the build summary. The fake serves its link on a different
 * host from the API, as a real install may, so a link built from the API
 * host would show up as wrong.
 *
 * The script needs bash, curl and jq, which every GitHub-hosted runner has.
 * Where any is missing (a Windows machine without jq), the tests skip.
 */
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ACTION = join(HERE, '..', '..', '.github', 'actions', 'run-tests', 'action.yml')
const RUN_ID = 'run-1'
const RUN_URL = 'https://app.example.test/workspaces/ws-1/variants/v-1/runs/run-1'

const hasTools = spawnSync('bash', ['-c', 'command -v jq && command -v curl'], { encoding: 'utf8' }).status === 0

/** The `run:` script of the step with `id: ottotester`, unindented. */
function actionScript() {
  const lines = readFileSync(ACTION, 'utf8').split(/\r?\n/)
  const step = lines.findIndex(l => /^\s+- id: ottotester\s*$/.test(l))
  assert.ok(step >= 0, 'the action has a step with id: ottotester')
  const start = lines.findIndex((l, i) => i > step && /^\s+run: \|\s*$/.test(l))
  assert.ok(start > step, 'that step has a run: | block')
  const indent = lines[start + 1].match(/^\s*/)[0].length
  const body = []
  for (const line of lines.slice(start + 1)) {
    if (line.trim() !== '' && line.match(/^\s*/)[0].length < indent) break
    body.push(line.slice(indent))
  }
  return body.join('\n')
}

/** A summary as the server's `toCiSummary` gives it; `runUrl` only if passed. */
function summary(extra = {}) {
  return {
    runId: RUN_ID,
    status: 'passed',
    startedAt: '2026-11-15T10:00:00.000Z',
    summary: { passed: 1, failed: 0, skipped: 0, total: 1 },
    failingTests: [],
    artifacts: { htmlReportUrl: `/api/runs/${RUN_ID}/report/index.html` },
    ...extra,
  }
}

/** What the fake answers: the trigger reply and the polled summary. */
const reply = { trigger: {}, poll: summary() }
let server
let apiHost = ''
let dir = ''

before(async () => {
  server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      const send = body => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      if (req.method === 'POST' && req.url === '/api/v1/pipelines/runs') return send(reply.trigger)
      if (req.method === 'GET' && req.url === `/api/v1/pipelines/runs/${RUN_ID}`) return send(reply.poll)
      res.writeHead(404).end()
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  apiHost = `http://127.0.0.1:${server.address().port}`
  dir = mkdtempSync(join(tmpdir(), 'run-tests-action-'))
})

after(async () => {
  await new Promise(resolve => server.close(resolve))
  rmSync(dir, { recursive: true, force: true })
})

/** Run the action's script in the given mode. Resolves with what it
 * printed and what it wrote to the build summary. */
function runAction(waitForCompletion) {
  const output = join(dir, 'output')
  const stepSummary = join(dir, 'summary')
  writeFileSync(output, '')
  writeFileSync(stepSummary, '')
  const child = spawn('bash', ['-c', actionScript()], {
    env: {
      ...process.env,
      OTTOTESTER_HOST: apiHost,
      OTTOTESTER_API_KEY: 'otto_pat_test',
      WORKSPACE_ID: 'ws-1',
      TEMPLATE_ID: 'tpl-1',
      TARGET_URL: '',
      WAIT_FOR_COMPLETION: String(waitForCompletion),
      FAIL_ON_TEST_FAILURE: 'true',
      TIMEOUT_SECONDS: '30',
      POLL_INTERVAL_SECONDS: '1',
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: stepSummary,
    },
  })
  let printed = ''
  child.stdout.on('data', d => { printed += d })
  child.stderr.on('data', d => { printed += d })
  return new Promise(resolve =>
    child.on('exit', code => resolve({ code, printed, summary: readFileSync(stepSummary, 'utf8') })),
  )
}

/** Nothing the action shows may link to the old, missing page: a run path
 * that isn't under its variant, or anything on the API host's `/runs/`. */
function assertNoOldLink(run) {
  const shown = `${run.printed}\n${run.summary}`
  assert.doesNotMatch(shown, new RegExp(`(?<!/variants/v-1)/runs/${RUN_ID}\\b`), 'no bare /runs/<id> link')
  assert.ok(!shown.includes(`${apiHost}/runs/`), 'no link is built on the API host')
}

describe('the run-tests action links the run the server names', { skip: !hasTools && 'needs bash, curl and jq' }, () => {
  test('async mode: the start notice and the Run row use run_url from the trigger reply', async () => {
    reply.trigger = { run_id: RUN_ID, status_url: `/api/v1/pipelines/runs/${RUN_ID}`, run_url: RUN_URL }
    reply.poll = summary({ runUrl: RUN_URL })
    const run = await runAction(false)
    assert.equal(run.code, 0, run.printed)
    assert.match(run.printed, new RegExp(`::notice::Started run ${RUN_ID} — ${RUN_URL.replace(/[.]/g, '\\.')}`))
    assert.ok(run.summary.includes(`| **Run** | [\`${RUN_ID}\`](${RUN_URL}) |`), run.summary)
    assertNoOldLink(run)
  })

  test('sync mode: the completed notice and the Run row use runUrl from the summary', async () => {
    reply.trigger = summary({ runUrl: RUN_URL })
    const run = await runAction(true)
    assert.equal(run.code, 0, run.printed)
    assert.match(run.printed, new RegExp(`::notice::Completed run ${RUN_ID} — ${RUN_URL.replace(/[.]/g, '\\.')}`))
    assert.ok(run.summary.includes(`| **Run** | [\`${RUN_ID}\`](${RUN_URL}) |`), run.summary)
    assertNoOldLink(run)
  })

  for (const [name, link] of [['absent', undefined], ['null', null], ['empty', '']]) {
    test(`a ${name} link shows the run id with no link, in both modes`, async () => {
      const withLink = (key, body) => (link === undefined ? body : { ...body, [key]: link })

      reply.trigger = withLink('run_url', { run_id: RUN_ID, status_url: `/api/v1/pipelines/runs/${RUN_ID}` })
      reply.poll = withLink('runUrl', summary())
      const asyncRun = await runAction(false)
      assert.equal(asyncRun.code, 0, asyncRun.printed)
      assert.match(asyncRun.printed, new RegExp(`::notice::Started run ${RUN_ID}\\s*$`, 'm'))
      assert.ok(asyncRun.summary.includes(`| **Run** | \`${RUN_ID}\` |`), asyncRun.summary)
      assertNoOldLink(asyncRun)

      reply.trigger = withLink('runUrl', summary())
      const syncRun = await runAction(true)
      assert.equal(syncRun.code, 0, syncRun.printed)
      assert.match(syncRun.printed, new RegExp(`::notice::Completed run ${RUN_ID}\\s*$`, 'm'))
      assert.ok(syncRun.summary.includes(`| **Run** | \`${RUN_ID}\` |`), syncRun.summary)
      assertNoOldLink(syncRun)
    })
  }
})
