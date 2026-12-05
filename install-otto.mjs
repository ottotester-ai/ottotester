#!/usr/bin/env node
/**
 * One command that ends on a working install.
 *
 * **What it is now.** A small, hand-written, dependency-free bootstrap. It runs
 * on a fresh clone with plain `node install-otto.mjs`, before anything is
 * installed, so it imports only Node builtins and the sibling steps file (which
 * is builtin-only for the same reason). It does four things in order: check the
 * machine is ready, install the dependencies, hand off to the wizard, then
 * start the product.
 *
 * **Why it is small again.** An earlier version made the installer a rich Ink wizard, which
 * needs `node_modules`, so it had to ship as a ~1.5 MB esbuild bundle committed
 * as this file — build output nobody could edit, which bloated git history,
 * choked the PR reviewer, and hid a duplicate-React bug. The
 * bundle is gone: this bootstrap installs first, then runs the wizard as ordinary
 * editable source through `tsx`. Running it from `node_modules` also means pnpm
 * gives Ink and the wizard one copy of React, so the duplicate-React hazard cannot recur.
 *
 * **What it deliberately does not do.** It does not create an account anywhere,
 * and it does not take payment. The wizard prints where to sign up and waits for
 * a pasted credential — the same for OttoCloud as for anyone else.
 *
 * The one tradeoff, accepted: the provider question now comes after the
 * install, so the person waits through `pnpm install` before the first prompt.
 * Preflight still runs first, so a machine missing Docker or pnpm fails fast.
 */
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  preflight,
  ask,
  isYes,
  commandWorks,
  pinnedPnpm,
  run,
  waitForHttpReady,
  openBrowser,
  readSetting,
  WEB_PORT,
  stopAsking,
  ottocloudAddressError,
} from './scripts/installer/steps.mjs'

const ROOT = dirname(fileURLToPath(import.meta.url))
const ENV_PATH = join(ROOT, '.env')
const ENV_EXAMPLE_PATH = join(ROOT, '.env.example')
const WIZARD = join(ROOT, 'scripts', 'installer', 'main.mjs')

// No color library, so the codes are inline. Every one is closed by RESET on
// the same line, because a process that dies mid-line would otherwise leave the
// terminal colored.
const RESET = '\x1b[0m'
const DIM = (s) => `\x1b[2m${s}${RESET}`
const BOLD = (s) => `\x1b[1m${s}${RESET}`
const GREEN = (s) => `\x1b[32m${s}${RESET}`
const RED = (s) => `\x1b[31m${s}${RESET}`
const YELLOW = (s) => `\x1b[33m${s}${RESET}`

const ok = (s) => console.log(`${GREEN('✓')} ${s}`)
const warn = (s) => console.log(`${YELLOW('!')} ${s}`)
const say = (s = '') => console.log(s)

/** Say what went wrong and what to do about it, without stopping. */
function fail(headline, lines = []) {
  say()
  say(`${RED('✗')} ${headline}`)
  for (const l of lines) say(`  ${l}`)
}

/** Stop, saying what went wrong. Every failure before the first write answers
 * the same "was anything saved" question. With no headline it only answers
 * that question, for failures `fail` has already shown. */
function stop(headline, lines = [], saved = 'Nothing was saved.') {
  if (headline) fail(headline, lines)
  if (saved) {
    say()
    say(`  ${DIM(saved)}`)
  }
  say()
  process.exit(1)
}

/**
 * Offer to install pnpm with npm, and do it if the person agrees.
 *
 * npm ships with Node, so a missing pnpm can usually be fixed on the spot
 * rather than sending someone away to install it. Corepack can't be used for
 * this, because Node 25 and later don't ship it. The version is the one
 * `package.json` pins, the same one CI and the server images install. It is
 * opt-in: only on a real terminal, and only after a yes — never a silent
 * change to the machine, and never on a pipe (where there is no one to ask). A
 * global npm install that needs admin rights fails here, and the caller then
 * shows how to install pnpm by hand. Returns whether pnpm now works.
 *
 * Consent is an explicit yes only: the default and anything unrecognized mean
 * no, so pressing Enter never installs anything.
 */
async function offerPnpmInstall() {
  if (!process.stdin.isTTY) return false
  const pnpm = pinnedPnpm()
  if (!pnpm) return false
  say()
  const answer = await ask(`pnpm is not installed. Install ${pnpm} now with npm? [y/N] `)
  if (!isYes(answer)) return false
  say(DIM(`Running npm install -g ${pnpm}…`))
  if ((await run('npm', ['install', '-g', pnpm], ROOT)) !== 0) return false
  return commandWorks('pnpm', ['--version'])
}

async function main() {
  say()
  say(BOLD('OttoTester setup'))
  say()

  // A refused OTTOCLOUD_API_URL stops here, before the dependency install,
  // rather than minutes later at the wizard, which checks it again.
  const addressError = ottocloudAddressError()
  if (addressError) stop(addressError, ['Fix it, or leave it out to use the normal OttoCloud, then run this again.'])

  // 1. Preflight. The checks (Node, Docker, pnpm, ports) live in steps.mjs and
  //    return outcomes rather than printing; this renders every one in order,
  //    each failure with its fix, and stops once at the end. Someone missing two
  //    things learns both in one run instead of one per run. The one check that
  //    can heal itself is pnpm: npm can install it, with consent, before
  //    it counts as a failure.
  const checks = await preflight()
  let failed = false
  // A passed line right after a failure gets a blank line first, so the
  // failure's fix lines don't run into it.
  let afterFailure = false
  const pass = (label) => {
    if (afterFailure) say()
    afterFailure = false
    ok(label)
  }
  for (const c of checks) {
    if (c.ok) {
      pass(c.label)
      continue
    }
    if (c.key === 'pnpm' && (await offerPnpmInstall())) {
      pass('pnpm is installed')
      continue
    }
    fail(c.stop.headline, c.stop.lines)
    failed = afterFailure = true
  }
  if (failed) stop()

  // 2. Install. This is what makes the wizard runnable — Ink and tsx come from
  //    node_modules — so it has to finish before the hand-off.
  say()
  say(DIM('Installing dependencies…'))
  const installed = await run('pnpm', ['install'], ROOT)
  if (installed !== 0) {
    stop('Installing dependencies failed.', ['The output above says why. Fix it and run this again.'])
  }

  // 3. The wizard. Launched through `tsx` so the `.tsx` source runs as-is, and
  //    given the absolute config paths so it never guesses the repo root from
  //    its own location. It owns the terminal (inherited stdio), so a real
  //    terminal gets Ink and a pipe gets the plain fallback. Its exit code is
  //    the contract: 0 means `.env` is written, anything else means stop and it
  //    already said why.
  // The wizard reads the keyboard itself, so this process lets go of it first.
  stopAsking()
  const wizard = await run('pnpm', ['exec', 'tsx', WIZARD, ENV_PATH, ENV_EXAMPLE_PATH], ROOT)
  if (wizard !== 0) process.exit(wizard)

  // 4. Start the product and open the browser on it. `pnpm dev` runs both the
  //    containers and the Vite-served web interface; opening compose alone would
  //    open a port nothing serves. This becomes the running product and does not
  //    return — Ctrl-C stops it the way it stops `pnpm dev` any other day.
  const url = `http://localhost:${WEB_PORT}`
  say()

  // Who becomes the global admin, said BEFORE `pnpm dev` starts so its output
  // can't scroll the note away. The first account created becomes the global
  // admin, unless INITIAL_SUPERADMINS names someone by hand. `ask` resolves
  // immediately on a non-TTY (scripted) install, so the pause never hangs.
  let initialAdmins = ''
  try {
    initialAdmins = readSetting(readFileSync(ENV_PATH, 'utf8'), 'INITIAL_SUPERADMINS') ?? ''
  } catch {
    // No readable .env — fall back to the first-account note.
  }
  if (initialAdmins.trim()) {
    say(`  ${BOLD('Global admin:')} ${DIM(initialAdmins.trim())}`)
    say(`  ${DIM('Sign up with that email once OttoTester starts to become the global admin.')}`)
  } else {
    say(`  ${BOLD('Global admin:')} ${DIM('the first account you create becomes the global admin.')}`)
    say(`  ${DIM('Create yours as soon as OttoTester opens.')}`)
  }
  say()
  await ask(`  ${DIM('Press Enter to start OttoTester…')}`)
  say()

  say(BOLD('OttoTester will start now.'))
  say(`  ${DIM('To stop it, press Ctrl-C. To restart later, run `pnpm dev`.')}`)
  say()

  // The dev server owns the terminal from here.
  stopAsking()
  const dev = spawn('pnpm', ['dev'], { cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32' })

  // Open the browser only once the BACKEND answers, not merely when Vite is
  // serving the SPA shell. Vite opens port 8090 before the backend behind its
  // `/api` proxy is up, so probing `/` returns 200 too early — the page then
  // loads and its `/api/me` call errors. Probe `/api/health` (proxied to the
  // backend) so we wait for the real thing.
  waitForHttpReady(`${url}/api/health`, 180).then((up) => {
    say()
    if (up) {
      ok(`OttoTester is running. Opening ${GREEN(url)}`)
      say(`  ${DIM('If the page does not load right away, give it a few seconds and refresh.')}`)
      openBrowser(url)
    } else {
      warn(`OttoTester is taking longer than usual to start. Once it does, open ${url}`)
    }
  })

  dev.on('close', (code) => process.exit(code ?? 0))
}

main().catch((err) => {
  stop('Something went wrong.', [String(err?.message ?? err)])
})
