#!/usr/bin/env node
/**
 * Plain `pnpm restart` stops at once, without taking the dev stack down.
 *
 * `pnpm restart` is a pnpm built-in. It runs the "stop" script, then
 * "restart", then "start". Our "stop" is `docker compose down`, so the
 * built-in took the whole stack down before anything else ran. The stack
 * restart is `pnpm stack:restart`.
 *
 * Two routes are refused here:
 *   - `pnpm restart`: pnpm runs "stop" first with `npm_command=restart`,
 *     and "stop" goes through scripts/docker-compose-dev.mjs, which calls
 *     `refusePnpmRestart` before it starts docker.
 *   - `pnpm run restart`: the "restart" script runs this file, which
 *     always refuses.
 */
import { fileURLToPath } from 'node:url'

export const USE_STACK_RESTART = 'Use pnpm stack:restart.'

/** True when pnpm's built-in `restart` is what's running this script. */
export function isPnpmBuiltInRestart(env) {
  return env.npm_command === 'restart'
}

/** Says to use `pnpm stack:restart` and exits 1. */
export function refusePnpmRestart() {
  console.error(USE_STACK_RESTART)
  process.exit(1)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  refusePnpmRestart()
}
