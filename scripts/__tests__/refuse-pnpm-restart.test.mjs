/**
 * Plain `pnpm restart` never takes the dev stack down.
 *
 * pnpm's built-in `restart` runs the "stop" script first, then "restart",
 * then "start". Our "stop" is `docker compose down`, so the built-in took
 * the whole stack down. The stack restart is now `pnpm stack:restart`, and
 * `pnpm restart` stops at once with "Use pnpm stack:restart."
 *
 * Each test puts a stand-in `docker` first on PATH that records its
 * arguments, so no real container is touched.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const COMPOSE_DEV = path.join(REPO_ROOT, 'scripts/docker-compose-dev.mjs')
const REFUSE = path.join(REPO_ROOT, 'scripts/refuse-pnpm-restart.mjs')
const scripts = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).scripts

/** A temp folder with a stand-in `docker` that writes its arguments to a file. */
function standInDocker(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'stand-in-docker-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const record = path.join(dir, 'docker-args')
  const docker = path.join(dir, 'docker')
  writeFileSync(docker, `#!/bin/sh\necho "$@" > "${record}"\n`)
  chmodSync(docker, 0o755)
  return {
    dir,
    env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}` },
    dockerArgs: () => (existsSync(record) ? readFileSync(record, 'utf8').trim() : null),
  }
}

const posixOnly = { skip: process.platform === 'win32' ? 'stand-in docker is a shell script' : false }

test('stack:restart recreates the containers, and restart refuses', () => {
  assert.equal(scripts['stack:restart'], 'node scripts/docker-compose-dev.mjs up -d --force-recreate')
  assert.equal(scripts.restart, 'node scripts/refuse-pnpm-restart.mjs')
  assert.equal(scripts.stop, 'node scripts/docker-compose-dev.mjs down')
})

test('pnpm run restart says to use stack:restart and exits 1', () => {
  const run = spawnSync(process.execPath, [REFUSE], { encoding: 'utf8' })
  assert.equal(run.status, 1)
  assert.equal(run.stderr.trim(), 'Use pnpm stack:restart.')
})

test('the stop that pnpm restart runs first never reaches docker', posixOnly, (t) => {
  const docker = standInDocker(t)
  const run = spawnSync(process.execPath, [COMPOSE_DEV, 'down'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...docker.env, npm_command: 'restart' },
  })
  assert.equal(run.status, 1)
  assert.equal(run.stderr.trim(), 'Use pnpm stack:restart.')
  assert.equal(docker.dockerArgs(), null)
})

test('stop and stack:restart still reach docker', posixOnly, (t) => {
  for (const args of [['down'], ['up', '-d', '--force-recreate']]) {
    const docker = standInDocker(t)
    const run = spawnSync(process.execPath, [COMPOSE_DEV, ...args], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: { ...docker.env, npm_command: 'run-script' },
    })
    assert.equal(run.status, 0, run.stderr)
    assert.equal(docker.dockerArgs(), `compose -f docker-compose.dev.yml ${args.join(' ')}`)
  }
})

test('real pnpm restart stops before docker runs', posixOnly, (t) => {
  const hasPnpm = spawnSync('pnpm', ['--version'], { encoding: 'utf8' }).status === 0
  if (!hasPnpm) return t.skip('pnpm is not on PATH')
  const docker = standInDocker(t)
  // A package that runs the root's own stop and restart commands. Its
  // `scripts` links to the repo's, so the commands' relative paths work
  // wherever the checkout is, spaces included.
  const pkg = path.join(docker.dir, 'pkg')
  mkdirSync(pkg)
  symlinkSync(path.join(REPO_ROOT, 'scripts'), path.join(pkg, 'scripts'))
  writeFileSync(
    path.join(pkg, 'package.json'),
    JSON.stringify({
      name: 'stand-in',
      version: '1.0.0',
      scripts: { stop: scripts.stop, restart: scripts.restart },
    }),
  )
  const run = spawnSync('pnpm', ['restart'], { cwd: pkg, encoding: 'utf8', env: docker.env })
  assert.equal(run.status, 1)
  assert.match(run.stderr + run.stdout, /Use pnpm stack:restart\./)
  assert.equal(docker.dockerArgs(), null)
})
