#!/usr/bin/env node
/**
 * `docker compose` wrapper for the dev stack.
 *
 * Computes the build metadata host-side (where `.git` is available) and
 * sets BUILD_VERSION / BUILD_NUMBER / BUILD_CHANGES into the environment
 * BEFORE spawning `docker compose`. docker-compose.dev.yml's `backend`
 * service reads them via `${BUILD_VERSION:-}` / `${BUILD_NUMBER:-}` /
 * `${BUILD_CHANGES:-}`, so the containerized localhost backend receives
 * the real values instead of the empty defaults — fixing the `build 0`
 * bug (the container has no `.git`, so its own git fallback throws) and
 * surfacing the auto-generated change list.
 *
 * Every dev-stack lifecycle script in the root package.json
 * (`dev` for the backend, `rebuild`, `stack:restart`, `stop`) routes through
 * here, so the metadata is injected no matter how the stack is started
 * or bounced.
 *
 * Note `stack:restart` maps to `up -d --force-recreate`, NOT `docker compose
 * restart`: a plain restart bounces the existing containers without
 * re-reading the compose file, so it would keep stale build metadata.
 * `up --force-recreate` recreates them with the freshly-injected env.
 *
 * Cross-platform by construction: pure Node, no bash-isms in the
 * package.json scripts. `spawn` invokes the `docker` executable
 * directly (`docker.exe` on Windows) with NO shell, so there is no
 * cross-shell quoting to get wrong. Every argument after `node
 * scripts/docker-compose-dev.mjs` is forwarded verbatim to
 * `docker compose -f docker-compose.dev.yml`, e.g.
 *   node scripts/docker-compose-dev.mjs up           -> up
 *   node scripts/docker-compose-dev.mjs up --build -d -> up --build -d
 *   node scripts/docker-compose-dev.mjs down          -> down
 */
import { spawn } from 'node:child_process'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { computeBuildMetadata } from './build-metadata.mjs'
import { isPnpmBuiltInRestart, refusePnpmRestart } from './refuse-pnpm-restart.mjs'

// pnpm's built-in `restart` runs "stop" first, which would take the
// stack down. Refuse before docker starts. See refuse-pnpm-restart.mjs.
if (isPnpmBuiltInRestart(process.env)) refusePnpmRestart()

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const COMPOSE_FILE = 'docker-compose.dev.yml'

// `spawn` with no shell needs the real executable name — Windows does
// no PATHEXT resolution without a shell, so `docker` must be spelled
// `docker.exe` there. No shell means no cross-platform arg-quoting
// hazard and no shell-injection surface from the forwarded argv.
const DOCKER = process.platform === 'win32' ? 'docker.exe' : 'docker'

const meta = computeBuildMetadata()

// Inject so docker compose's `${BUILD_VERSION:-}` / `${BUILD_NUMBER:-}`
// / `${BUILD_CHANGES:-}` substitution resolves. Compose interpolation
// takes a process-env value over a `.env` one, so this freshly-computed
// git metadata is authoritative — which is what we want: a stale
// BUILD_NUMBER in `.env` must not shadow it. (Nobody sets these in
// `.env` anyway — they aren't operator knobs.) BUILD_CHANGES is the
// JSON-stringified change list — a few KB even for a
// big release, well within a process-env value's limits.
const childEnv = {
  ...process.env,
  BUILD_VERSION: meta.version,
  BUILD_NUMBER: meta.buildNumber,
  BUILD_CHANGES: JSON.stringify(meta.changes),
}

const args = ['compose', '-f', COMPOSE_FILE, ...process.argv.slice(2)]

const changeCount =
  meta.changes.groups.new.length +
  meta.changes.groups.fixed.length +
  meta.changes.groups.other.length
console.log(
  `[docker-compose-dev] BUILD_VERSION=${meta.version} BUILD_NUMBER=${meta.buildNumber} ` +
    `BUILD_CHANGES=${changeCount} change(s) since ${meta.changes.since || '(no tag)'}`,
)

const child = spawn(DOCKER, args, {
  cwd: ROOT,
  env: childEnv,
  stdio: 'inherit',
})

child.on('exit', (code, signal) => {
  if (signal) {
    // Re-raise the signal so the parent shell sees the same termination
    // reason (Ctrl-C on `docker compose up`, etc.).
    process.kill(process.pid, signal)
    return
  }
  process.exit(code ?? 0)
})

child.on('error', (err) => {
  console.error(`[docker-compose-dev] failed to spawn docker: ${err.message}`)
  process.exit(1)
})
