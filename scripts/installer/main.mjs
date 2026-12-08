/**
 * The installer wizard entry. Run through `tsx` by the bootstrap
 * (`install-otto.mjs`) AFTER `pnpm install`, so Ink is resolvable from
 * `node_modules` and there is no bundle.
 *
 * It owns only the interactive part: pick a provider, paste the key, prove it,
 * write `.env`. The bootstrap did the preflight and the install before this,
 * and starts the stack after it. A real terminal gets the Ink wizard; a pipe
 * gets the plain readline fallback, so scripting still works. The repo root is
 * not derived here — the bootstrap passes the `.env` and `.env.example` paths
 * as arguments, so running from any directory still targets the right files.
 *
 * Exit code is the contract with the bootstrap: 0 means `.env` is written (go
 * start the stack), non-zero means stop.
 *
 * `--address <url>` is for an install made from the release image, where the
 * self-host installer runs this inside the app container against the install
 * folder. After the questions, it points the settings at that one address
 * (see `applyInstallAddress`) and takes out the Google, GitHub and Microsoft
 * sign-in settings, which an installed copy never uses (see
 * `withoutSocialSignIn`). A clone leaves it off and keeps both as they are.
 *
 * `OTTOCLOUD_API_URL`, in the environment, points setup at an OttoCloud
 * other than production, for testing. The key check, the saved addresses and
 * the sign-up, key and billing links all come from it (see
 * `ottocloudAddress`), and a value it refuses stops setup before the first
 * question.
 */
import React from 'react'
import { render } from 'ink'

import { InstallerApp } from './app.tsx'
import {
  ask,
  loadConfig,
  withSecrets,
  applyProvider,
  agentModelsLine,
  agentModelsNotice,
  agentModelsSavedLine,
  withAccountAddressFromModelAddress,
  saveConfig,
  checkKey,
  gatewayRoot,
  ottocloudAddressError,
  readSetting,
  isRealValue,
  applyInstallAddress,
  withoutSocialSignIn,
  suggestModel,
  askOttoCloudPicks,
  PICKS_FAILED_LINE,
  UNCONFIRMED_EMAIL,
} from './steps.mjs'
import { numberedProviders, selectProvider, GROUP_TITLES, ottocloudPages, signupLine } from '../_lib/providers.mjs'

const [ENV_PATH, ENV_EXAMPLE_PATH, ...REST] = process.argv.slice(2)
const ADDRESS = REST[0] === '--address' ? REST[1] : undefined

const R = '\x1b[0m'
const dim = (s) => `\x1b[2m${s}${R}`
const bold = (s) => `\x1b[1m${s}${R}`
const green = (s) => `\x1b[32m${s}${R}`
const red = (s) => `\x1b[31m${s}${R}`
const yellow = (s) => `\x1b[33m${s}${R}`
const say = (s = '') => console.log(s)

async function runInteractive() {
  let result
  const app = render(
    React.createElement(InstallerApp, {
      envPath: ENV_PATH,
      envExamplePath: ENV_EXAMPLE_PATH,
      onDone: (r) => {
        result = r
      },
    }),
  )
  await app.waitUntilExit()
  return result
}

const NO_ANSWER = { fatal: { headline: 'No answer given.', lines: [] } }

async function runFallback() {
  const loaded = loadConfig(ENV_PATH, ENV_EXAMPLE_PATH)
  if (loaded.error) return { fatal: { headline: loaded.error, lines: [] } }
  const text = withSecrets(loaded.text, loaded.exampleText).text

  say()
  say(bold('Where should the AI models come from?'))
  let lastGroup = null
  for (const p of numberedProviders()) {
    if (p.group !== lastGroup) {
      say(bold(GROUP_TITLES[p.group] ?? p.group))
      lastGroup = p.group
    }
    say(`  ${p.choice}  ${p.label.padEnd(11)} ${dim(p.note ?? '')}`)
  }
  let provider
  for (;;) {
    const a = await ask('? ')
    if (a === null) return NO_ANSWER
    provider = selectProvider(a)
    if (provider) break
    say(dim('  Type one of the numbers above, or the name.'))
  }

  const existing = readSetting(text, provider.writes)
  if (isRealValue(existing, provider.writes, loaded.exampleText)) {
    const replace = await ask(`${provider.label} already has a key. Replace it? [y/N] `)
    // No answer at all (the input closed) stops the run, as at every question.
    if (replace === null) return NO_ANSWER
    if (!/^y(es)?$/i.test(replace)) {
      // Keeping the key skips applyProvider, so the account address is
      // brought in line with the model address here instead.
      saveConfig(ENV_PATH, withAccountAddressFromModelAddress(text, provider))
      return { provider, written: [], check: { state: 'kept' }, kept: true }
    }
  }

  for (const line of provider.help ?? []) say(`  ${dim(line)}`)
  const signup = signupLine(provider, gatewayRoot())
  if (signup) say(`  ${dim(signup)}`)
  const key = await ask(`Paste your ${provider.label} key: `)
  if (!key) return { fatal: { headline: 'No key was entered.', lines: [] } }

  const check = await checkKey(provider, key)
  if (check.state === 'rejected') {
    return { fatal: { headline: `${provider.label} did not accept that key.`, lines: ['Check you copied all of it, then run this again.'] } }
  }
  if (check.state === 'unreachable') {
    return { fatal: { headline: `Could not reach ${provider.label} (${check.detail}).`, lines: ['Wait a minute and run this again.'] } }
  }
  // An OttoCloud key asks OttoCloud for its picks; any other key picks one
  // model from its own list below.
  let picks = null
  if (provider.id === 'ottocloud') {
    say(dim("Getting OttoCloud's model picks…"))
    picks = await askOttoCloudPicks(key)
  }
  const suggestion = suggestModel({ provider, check, picks })
  if (suggestion.picksFailed) say(yellow(`! ${PICKS_FAILED_LINE}`))
  // A key that can use no default model is told so, as the terminal screen
  // does; a failed read already said to pick models.
  else if (agentModelsNotice(suggestion.defaultUnusable, suggestion.agents).warns) say(yellow(`! ${agentModelsLine(suggestion.defaultUnusable, suggestion.agents)}`))
  if (suggestion.noList) {
    return {
      fatal: {
        headline: `${provider.label} accepted the key but listed no models it can use.`,
        lines: ['Run this again, or pick a different provider.'],
      },
    }
  }
  let model = suggestion.model
  if (suggestion.needsPick) {
    say(`Pick the model to start with. ${dim('A few this key offers:')}`)
    for (const id of suggestion.ids.slice().sort().slice(0, 15)) say(`  ${dim(id)}`)
    for (;;) {
      const a = await ask('Type the model to start with: ')
      if (a === null || a === '') return { fatal: { headline: 'No model was chosen.', lines: [] } }
      if (suggestion.ids.includes(a.trim())) {
        model = `${provider.id}:${a.trim()}`
        break
      }
      say(dim(`  ${provider.label} doesn't list that one. Type it exactly as listed.`))
    }
  }
  const applied = applyProvider(text, provider, { key, model, agents: suggestion.agents })
  saveConfig(ENV_PATH, applied.text)
  return { provider, written: applied.written, check, agents: suggestion.agents }
}

function printFatal(fatal) {
  say()
  say(`${red('✗')} ${fatal.headline}`)
  for (const l of fatal.lines) say(`  ${l}`)
  say()
  say(`  ${dim('Nothing was saved.')}`)
  say()
}

function printSummary(result) {
  say()
  if (result.kept) {
    say(`${green('✓')} Keeping the existing ${result.provider.label} key.`)
    return
  }
  for (const name of result.written) say(`${green('✓')} Saved as ${name}`)
  const agentsLine = agentModelsSavedLine(result.agents)
  if (agentsLine) say(`${green('✓')} ${agentsLine}`)
  const { provider, check } = result
  if (check.state === 'ok' && check.count === 0) {
    say(`${green('✓')} Reached ${provider.label}, and your key works`)
    say(yellow(`! ${provider.label} is not offering any models yet, so AI runs will`))
    say('  not work until it does. Everything else is set up.')
  } else if (check.state === 'ok') {
    say(`${green('✓')} Reached ${provider.label} and listed ${check.count} models`)
  } else if (check.state === 'unpaid') {
    say(yellow('! This account has not finished paying, so AI tests will not run yet.'))
    say(`  Finish at ${green(ottocloudPages(gatewayRoot()).billing)}`)
  }
  // Piped setup cannot wait for the email, and the terminal screen's pause
  // can be skipped, so the summary says it either way.
  if (check.unverified) say(yellow(`! ${UNCONFIRMED_EMAIL}.`))
}

async function main() {
  if (!ENV_PATH || !ENV_EXAMPLE_PATH) {
    printFatal({ headline: 'The wizard was started without its config paths.', lines: ['Run `node install-otto.mjs`, which launches this with them.'] })
    process.exit(1)
  }
  if (REST.length > 0 && !(ADDRESS && URL.canParse(ADDRESS) && REST.length === 2)) {
    printFatal({ headline: 'The only option is --address followed by a web address, like http://localhost:8090.', lines: [] })
    process.exit(1)
  }
  // Before the first question, so a refused OttoCloud address writes nothing.
  const addressError = ottocloudAddressError()
  if (addressError) {
    printFatal({ headline: addressError, lines: ['Fix it, or leave it out to use the normal OttoCloud, then run this again.'] })
    process.exit(1)
  }
  const result = process.stdin.isTTY ? await runInteractive() : await runFallback()
  if (!result) process.exit(1)
  if (result.fatal) {
    printFatal(result.fatal)
    process.exit(1)
  }
  if (ADDRESS) {
    const saved = loadConfig(ENV_PATH, ENV_EXAMPLE_PATH)
    saveConfig(ENV_PATH, withoutSocialSignIn(applyInstallAddress(saved.text, ADDRESS)))
  }
  printSummary(result)
  process.exit(0)
}

main().catch((err) => {
  printFatal({ headline: 'Something went wrong.', lines: [String(err?.message ?? err)] })
  process.exit(1)
})
