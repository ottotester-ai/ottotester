/**
 * The shipped Compose file turns sign-in on for a database that ran without
 * a password, checked against real Docker and the real mongo image.
 *
 * The helper tests use a stand-in Docker, which can only show what the
 * helper does and in what order. This one shows the part they can't: that
 * the mongo service as `docker-compose.yml` defines it, started again with
 * MONGODB_PASSWORD in .env, keeps its data, refuses a request without the
 * password and lets the same request in with it. That is the step the
 * helper's `update` and `start` rely on for an install from before
 * passwords.
 *
 * Local only: it pulls the mongo image and takes about a minute, and every
 * pull request reruns the scripts tests. Run it with
 *   RUN_DOCKER_UPGRADE_TEST=1 node --test scripts/__tests__/self-host-db-password.docker.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { REPO_ROOT } from './selfHostStandIn.mjs'

const RUN = process.env.RUN_DOCKER_UPGRADE_TEST === '1'

test('the shipped mongo service, started again with a password, keeps its data and requires sign-in', { skip: !RUN && 'set RUN_DOCKER_UPGRADE_TEST=1 to run it against real Docker', timeout: 300_000 }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'otto-db-password-'))
  const project = `otto-db-password-${randomBytes(4).toString('hex')}`
  const compose = (args, opts = {}) =>
    spawnSync('docker', ['compose', '-p', project, ...args], { cwd: dir, encoding: 'utf8', ...opts })
  const healthy = () => {
    for (let i = 0; i < 60; i++) {
      if (compose(['ps', 'mongo', '--format', '{{.Health}}']).stdout.trim() === 'healthy') return
      spawnSync('sleep', ['2'])
    }
    assert.fail(`mongo never became healthy:\n${compose(['logs', 'mongo']).stdout}`)
  }
  const mongosh = (eval_, uri) =>
    compose(['exec', '-T', ...(uri ? ['-e', 'DB_CHECK_URI'] : []), 'mongo', 'sh', '-c', `mongosh ${uri ? '"$DB_CHECK_URI" ' : ''}--quiet --eval '${eval_}'`], {
      env: { ...process.env, ...(uri ? { DB_CHECK_URI: uri } : {}) },
    })

  try {
    copyFileSync(path.join(REPO_ROOT, 'docker-compose.yml'), path.join(dir, 'docker-compose.yml'))
    // Only the mongo service starts; the images the file requires are named
    // so it parses, and never pulled.
    writeFileSync(path.join(dir, '.env'), 'OTTOTESTER_IMAGE=example.invalid/ottotester:v0.0.0\nOTTOTESTER_EMBEDDINGS_IMAGE=example.invalid/ottotester-embeddings:v0.0.0\n')

    // An install from before passwords: open, with data in it.
    let res = compose(['up', '-d', '--no-deps', 'mongo'])
    assert.equal(res.status, 0, res.stderr)
    healthy()
    res = mongosh('db.getSiblingDB("ottotester").runs.insertOne({ name: "kept" }); print("ok")')
    assert.equal(res.stdout.trim(), 'ok', res.stderr)

    // The helper's step: the password in .env, then the database again.
    const password = randomBytes(24).toString('hex')
    appendFileSync(path.join(dir, '.env'), `MONGODB_PASSWORD=${password}\n`)
    res = compose(['up', '-d', '--no-deps', 'mongo'])
    assert.equal(res.status, 0, res.stderr)
    healthy()

    // The same request, without the password and with it.
    const count = 'print(db.getSiblingDB("ottotester").runs.countDocuments({ name: "kept" }))'
    res = mongosh(count)
    assert.notEqual(res.status, 0, `let in without the password: ${res.stdout}`)
    res = mongosh(count, `mongodb://ottotester:${password}@localhost:27017/ottotester?authSource=admin`)
    assert.equal(res.status, 0, res.stderr)
    assert.equal(res.stdout.trim(), '1')
  } finally {
    compose(['down', '-v', '--remove-orphans'])
    rmSync(dir, { recursive: true, force: true })
  }
})
