/**
 * The installer's side-effect steps, lifted out of the terminal layer.
 *
 * `install-otto.mjs` used to be one file that mixed what the installer DOES
 * (check Docker, write `.env`, prove a key, start the stack) with how it
 * TALKS to a person (readline prompts). The Ink wizard re-renders the talking;
 * this module is the doing, unchanged in behavior, so both the Ink wizard and
 * the tests call the same code and neither reimplements it.
 *
 * **No dependencies, on purpose.** The bootstrap (`install-otto.mjs`) imports
 * this on a fresh clone, before `pnpm install`, to run its preflight — so it
 * imports only Node builtins and the sibling provider list (it used to be
 * bundled). Every check returns a result instead of printing, because
 * the UI — Ink or the plain fallback — owns what a person sees.
 *
 * **Paths are passed in, never derived here.** The bootstrap knows where the
 * repo root is and passes the `.env`/`.env.example` paths down; a helper that
 * guessed its own location would look under `scripts/installer/`. So
 * `loadConfig` and the runners take the paths they need.
 */
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

import { AGENT_MODEL_SETTINGS, MODEL_SETTING, OTTOCLOUD_ADDRESS, PROVIDERS } from '../_lib/providers.mjs'
// The reply's shape and the order of picks, shared with the server's Show
// recommendations. A `.ts` file with no imports, which plain Node runs.
import {
  candidatesFor,
  keyRecommendationsPath,
  recommendationsFromBody,
} from '../../packages/shared-types/src/modelRecommendations.ts'

/**
 * The repo's `package.json`, parsed, or null when it cannot be read (a broken
 * clone). This module always sits at `scripts/installer/`, so that file is two
 * directories up; no install is needed to read it. The Node floor and the pnpm
 * version both come from it, because a copy of either in this file would
 * silently drift from the one CI and the server images use.
 */
function rootPackageJson() {
  try {
    return JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json'), 'utf8'))
  } catch {
    return null
  }
}

/**
 * The lowest Node this repo runs on, read from `package.json` `engines.node`
 * rather than hard-coded here — that field and `.nvmrc` are the source of
 * truth. Returns the floor as `"x.y.z"`, or null when it cannot be read or the
 * range has no plain minimum (a broken clone, or an unusual range) — the
 * caller then shows the running version instead of inventing a number to
 * block on.
 */
export function requiredNodeVersion() {
  const range = rootPackageJson()?.engines?.node
  const m = typeof range === 'string' ? range.match(/(\d+)\.(\d+)\.(\d+)/) : null
  return m ? `${m[1]}.${m[2]}.${m[3]}` : null
}

/**
 * The pnpm this repo pins, as the npm package to install (`pnpm@12.23.0`),
 * read from `package.json` `packageManager`. Any `+sha…` suffix is dropped,
 * because npm does not accept it. Null when the field cannot be read or names
 * something other than an exact pnpm version.
 */
export function pinnedPnpm() {
  const field = rootPackageJson()?.packageManager
  if (typeof field !== 'string') return null
  const spec = field.split('+')[0].trim()
  return /^pnpm@\d+\.\d+\.\d+$/.test(spec) ? spec : null
}

/** Whether `current` (a `"x.y.z"` Node version) is at least `min`. A plain
 * numeric compare, no semver dependency — this file has none. */
export function nodeAtLeast(current, min) {
  const c = current.split('.').map((n) => Number.parseInt(n, 10) || 0)
  const m = min.split('.').map((n) => Number.parseInt(n, 10) || 0)
  for (let i = 0; i < m.length; i++) {
    if ((c[i] ?? 0) > m[i]) return true
    if ((c[i] ?? 0) < m[i]) return false
  }
  return true
}

/** Where the web interface is served, by Vite on this machine rather than by
 * a container. Named once so the port checked before setup and the port
 * opened after it cannot drift apart. */
export const WEB_PORT = 8090

/** Bound by the default stack, checked before anything starts. Names are what
 * a person sees, so they say what the port is for, not which container. */
export const REQUIRED_PORTS = [
  { port: 3002, what: 'the OttoTester server' },
  { port: 27018, what: 'the database' },
  { port: 6006, what: 'the tracing UI' },
  { port: WEB_PORT, what: 'the web interface' },
]

/** What the wizard says about an `OTTOCLOUD_API_URL` it refuses. It never
 * repeats the value, which may hold a password. */
const ADDRESS_REFUSED =
  'OTTOCLOUD_API_URL must be a web address starting with http:// or https://, with no user name, password, ? or # part.'

/**
 * Where OttoCloud is: production unless `OTTOCLOUD_API_URL` points the
 * installer at another one, such as the shared dev and staging OttoCloud or
 * one on this machine. OttoCloud serves its pages, its account calls and its
 * model gateway from this one address. Production matches the engine's
 * `ACCOUNT_SERVICE_DEFAULT_URL`; this module runs before `pnpm install`, so
 * it cannot import it.
 *
 * Read once, when the module loads. A value it refuses stays a refusal and
 * is never swapped for production: the wizard entry stops on it before the
 * first question, and the helpers below throw rather than quietly check a
 * tester's key against production.
 */
const OTTOCLOUD = ottocloudAddress(process.env.OTTOCLOUD_API_URL)

/**
 * Check an OttoCloud address and work out the two forms the install needs:
 * `root`, the address itself, for its pages and account calls, and
 * `gateway`, the same with a version segment, for model calls. Returns
 * `{ root, gateway }`, or `{ error }` with a message naming the setting.
 *
 * - Unset or blank means production.
 * - Only http or https. Plain http is allowed so an OttoCloud on this
 *   machine can be used.
 * - Trailing slashes and a trailing version like `/v1` are tolerated, since
 *   an address written either way has always worked. Any other path is
 *   kept.
 * - A user name, password, `?` part or `#` part is refused. Every link and
 *   saved address is built by adding to the end, so they would ride along
 *   into all of them.
 */
export function ottocloudAddress(raw) {
  const value = raw?.trim() || OTTOCLOUD_ADDRESS
  let url
  try {
    url = new URL(value)
  } catch {
    return { error: ADDRESS_REFUSED }
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[?#]/.test(value)) {
    return { error: ADDRESS_REFUSED }
  }
  const trimmed = `${url.origin}${url.pathname}`.replace(/\/+$/, '')
  return { root: rootOf(trimmed), gateway: /\/v\d+$/.test(trimmed) ? trimmed : `${trimmed}/v1` }
}

/** The refusal for `OTTOCLOUD_API_URL`, or undefined when it is usable. The
 * wizard entry checks this before its first question, so a refused address
 * stops setup before `.env` is written. */
export function ottocloudAddressError() {
  return OTTOCLOUD.error
}

function checkedOttoCloud() {
  if (OTTOCLOUD.error) throw new Error(OTTOCLOUD.error)
  return OTTOCLOUD
}

/** The domain earlier releases defaulted OttoCloud to, which we do not own.
 * Built from parts so the repo-wide guard against it does not match. */
const RETIRED_DOMAIN = ['ottocloud', 'ai'].join('.')

/**
 * OttoCloud's address with any trailing version segment removed, which is
 * what the engine's `ACCOUNT_SERVICE_URL` wants: its account calls add
 * `/v1/...` themselves. Tolerant of an override written either way.
 */
export function gatewayRoot() {
  return checkedOttoCloud().root
}

function rootOf(address) {
  return address.replace(/\/+$/, '').replace(/\/v\d+$/, '')
}

/**
 * On a re-run that keeps the existing key, `applyProvider` never runs, so
 * nothing would write the account address. Write it from the model address
 * already in `.env` instead, so the two still agree. Without this, a re-run
 * that clears the old shipped account address leaves an install with a
 * local gateway sending its account calls to the production default.
 *
 * Skipped when there is no model address, or when it is still on the
 * domain earlier releases used: the engine moves that one itself, and
 * copying it here would put the old domain back.
 */
export function withAccountAddressFromModelAddress(text, provider) {
  if (!provider.writesServiceUrl || !provider.writesBaseUrl) return text
  const model = readSetting(text, provider.writesBaseUrl)
  if (!model) return text
  let host
  try {
    host = new URL(model).hostname.toLowerCase().replace(/\.$/, '')
  } catch {
    return text
  }
  if (host === RETIRED_DOMAIN || host.endsWith(`.${RETIRED_DOMAIN}`)) return text
  return withSetting(text, provider.writesServiceUrl, rootOf(model))
}

/**
 * The gateway address the engine is given, which must end in the version
 * segment: the engine hands it straight to an OpenAI-protocol client that
 * appends `/chat/completions`, so `https://host` 404s and `https://host/v1`
 * works. Tolerant of how an override is written.
 */
export function gatewayBaseUrl() {
  return checkedOttoCloud().gateway
}

// ── input ──────────────────────────────────────────────────────────

/**
 * Ask a question and read a visible line, resolving null on a closed stream.
 *
 * The `answered` flag is load-bearing, not defensive. `rl.close()` inside the
 * callback fires the close handler, and without the flag that handler resolved
 * null FIRST, so every valid answer came back null and the installer stopped
 * on any input at all. The close handler exists for a real case — reading from
 * a closed stdin — and both must work. The plain fallback
 * uses this; the Ink wizard reads input its own way.
 */
// One reader for the whole run, so answers that arrive together (piped in,
// or pasted with their line breaks) each reach their own question. A reader
// per question read every waiting line at once and dropped all but the first.
let reader = null
let lines = []
let waiting = null
let closed = false

function startReader() {
  if (reader) return
  reader = createInterface({ input: process.stdin, output: process.stdout, terminal: false })
  reader.on('line', (line) => {
    if (waiting) {
      const resolve = waiting
      waiting = null
      resolve(line.trim())
    } else {
      lines.push(line.trim())
    }
  })
  reader.on('close', () => {
    closed = true
    if (waiting) {
      const resolve = waiting
      waiting = null
      resolve(null)
    }
  })
}

/** Ask a question and wait for the next line. Resolves `null` once the input
 * has closed with no answer left, so a scripted run stops rather than hangs. */
export function ask(question) {
  startReader()
  process.stdout.write(question)
  if (lines.length > 0) return Promise.resolve(lines.shift())
  if (closed) return Promise.resolve(null)
  return new Promise((resolve) => {
    waiting = resolve
  })
}

/** Stop reading the keyboard, before handing the terminal to another
 * program, so the two never read the same keys. Asking again starts a new
 * reader. */
export function stopAsking() {
  if (!reader) return
  reader.removeAllListeners()
  reader.close()
  reader = null
  lines = []
  waiting = null
  closed = false
}

/**
 * Whether an answer is an explicit yes (`y`/`yes`, case-insensitive). Blank
 * input, an unknown word, and null are all "no": a prompt guarding an action —
 * installing pnpm, replacing a saved key — must never read "just pressed
 * Enter" or "nope" as consent.
 */
export function isYes(answer) {
  return /^y(es)?$/i.test((answer ?? '').trim())
}

// ── the config file ────────────────────────────────────────────────

/** Read a setting's current value from `.env` text, or null. Mirrors the
 * reader in `check-master-key.mjs`; the two must agree about "already set". */
export function readSetting(text, name) {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    if (trimmed.startsWith(name + '=')) {
      let v = trimmed.slice(name.length + 1).trim()
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1)
      }
      return v
    }
  }
  return null
}

/** Set a setting, replacing the first uncommented occurrence or appending.
 * Returns the new text rather than writing, so a run that fails part-way
 * through several settings writes none of them.
 *
 * With `before`, a setting that is not there yet goes ahead of the first
 * setting line, live or commented out, whose name starts with that prefix,
 * so it lands at the top of its group rather than at the end of the file. */
export function withSetting(text, name, value, { before } = {}) {
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (trimmed.startsWith('#')) continue
    if (trimmed.startsWith(name + '=')) {
      lines[i] = `${name}=${value}`
      return lines.join('\n')
    }
  }
  if (before) {
    const at = lines.findIndex((l) => {
      const t = l.trim().replace(/^#\s*/, '')
      return t.startsWith(before) && /^\w+=/.test(t)
    })
    if (at !== -1) {
      lines.splice(at, 0, `${name}=${value}`)
      return lines.join('\n')
    }
  }
  const sep = text.endsWith('\n') || text === '' ? '' : '\n'
  return `${text}${sep}${name}=${value}\n`
}

/**
 * Whether a setting holds something somebody actually chose. Compared against
 * what `.env.example` ships for the same name, which is exact and cannot match
 * a real value — unlike a placeholder pattern such as `^sk-`, which matches a
 * real OpenAI key too.
 */
export function isRealValue(v, name, exampleText) {
  if (v === null || v === undefined || v.trim() === '') return false
  if (v.startsWith('replace-with-')) return false
  if (name && exampleText) {
    const shipped = readSetting(exampleText, name)
    if (shipped !== null && shipped === v) return false
  }
  return true
}

/**
 * Values that older copies of `.env.example` shipped set, and that break an
 * install left in place. Each pair is a setting and the exact value shipped.
 *
 * - The web-interface addresses point the browser straight at port 3001, where
 *   nothing on the host listens (Docker publishes the backend on 3002), so every
 *   request fails with "Couldn't reach the server". Unset, the web interface
 *   uses its own address and the dev server passes requests on.
 * - The OpenAI key placeholder looks like a key to the engine, which accepts any
 *   non-empty value. An install that picked another supplier then counts OpenAI
 *   as set up, and every call to it is rejected. The old setting name is still
 *   read, so it is listed too.
 * - The account service address was a domain we do not own. Unset, the engine
 *   uses OttoCloud's own address. Built from parts so the guard that keeps that
 *   domain out of the repo does not match it.
 */
const STALE_SHIPPED_VALUES = [
  ['VITE_API_URL', 'http://localhost:3001/api'],
  ['VITE_WS_URL', 'ws://localhost:3001/ws'],
  ['MODEL_API_KEY_OPENAI', 'sk-your-api-key-here'],
  ['OPENAI_API_KEY', 'sk-your-api-key-here'],
  ['ACCOUNT_SERVICE_URL', `https://api.${RETIRED_DOMAIN}`],
]

/**
 * Comment out the stale shipped values above, and nothing else. Only these
 * exact values change: any other value is somebody's deliberate choice and is
 * kept. Pure, like `withSecrets`, and returns the text unchanged (same string)
 * when there is nothing to fix, so a second run is a no-op.
 */
export function withoutStaleShippedValues(text) {
  const lines = text.split(/\r?\n/)
  let changed = false
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (trimmed.startsWith('#')) continue
    if (STALE_SHIPPED_VALUES.some(([name, stale]) => readSetting(trimmed, name) === stale)) {
      lines[i] = `# ${trimmed}`
      changed = true
    }
  }
  return changed ? lines.join('\n') : text
}

/**
 * The configuration to work from, WITHOUT creating anything. An existing
 * `.env` is read; otherwise the example is the starting text and no file is
 * written yet, so a later failure leaves nothing behind.
 *
 * An existing `.env` also has the stale shipped values commented out here, in
 * the text only. Every save path starts from this text, so the fix
 * reaches disk exactly when the installer saves, and re-running the installer
 * repairs an install that already has them.
 */
export function loadConfig(envPath, envExamplePath) {
  if (!existsSync(envExamplePath)) {
    return { error: '.env.example is missing. This does not look like a complete clone.' }
  }
  const exampleText = readFileSync(envExamplePath, 'utf8')
  const existed = existsSync(envPath)
  const text = existed ? withoutStaleShippedValues(readFileSync(envPath, 'utf8')) : exampleText
  return { text, exampleText, existed }
}

/** The secrets, generated only when not already real: the two the server
 * signs and encrypts with, and the password of the install's own database,
 * with the two addresses that sign in with it.
 * Regenerating a MASTER_KEY on an install with encrypted credentials makes
 * every one of them unreadable, and a new database password locks the
 * server out of its database, so this never overwrites. The password is
 * letters and digits only, because it goes into the database's address as it
 * is. Returns `{ text, made }`. */
export function withSecrets(text, exampleText) {
  let next = text
  let made = 0
  for (const name of ['MASTER_KEY', 'BETTER_AUTH_SECRET']) {
    if (isRealValue(readSetting(next, name), name, exampleText)) continue
    next = withSetting(next, name, randomBytes(32).toString('base64'))
    made++
  }
  let password = readSetting(next, 'MONGODB_PASSWORD')
  if (!password) {
    password = randomBytes(24).toString('hex')
    next = withSetting(next, 'MONGODB_PASSWORD', password)
    made++
  }
  // The install's own database, signed in. Written out, rather than left to
  // the Compose file to build, so an older release reads the same address
  // after a rollback. Only an address that is the shipped one, or none, is
  // replaced: any other is somebody's own database.
  const user = readSetting(next, 'MONGODB_USERNAME') || 'ottotester'
  for (const [name, db] of [['MONGODB_URI', 'ottotester'], ['MONGODB_BI_URI', 'ottotester_bi']]) {
    const current = readSetting(next, name)
    if (current && current !== `mongodb://mongo:27017/${db}`) continue
    next = withSetting(next, name, `mongodb://${user}:${password}@mongo:27017/${db}?authSource=admin`)
  }
  return { text: next, made }
}

/**
 * Fold a chosen provider's answer into the config text. Pure: returns the new
 * text and the names written, so the caller writes the file once, or not at
 * all. Mirrors the ordering `install-otto.mjs` wrote in — the key, the gateway
 * address for OttoCloud, and always the model setting,
 * because a key on its own is not model access.
 *
 * A new key also settles every agent's own model line: the agent's model
 * from `agents` when it has one, placed beside that agent's commented line,
 * and otherwise no live line, so the agent falls back the way the server
 * already does: to `DEFAULT_MODEL`, except the refiner, which borrows the
 * proposer's model, and the deduper, which borrows the planner's. Leaving an
 * old line alone is never safe here. An agent's own line wins over the
 * default, so a line left from another supplier would keep sending that
 * agent to a supplier this install no longer holds a key for. A missing
 * `agents` therefore clears every agent line rather than keeping them.
 * Agent lines are not added to `written`; the summary names them in one
 * line (see `agentModelsSavedLine`).
 */
export function applyProvider(text, provider, { key, model, agents = {} }) {
  let next = withSetting(text, provider.writes, key, { before: KEY_PREFIX })
  for (const old of provider.replaces ?? []) next = withoutSetting(next, old)
  const written = [provider.writes]
  if (provider.writesBaseUrl) {
    next = withSetting(next, provider.writesBaseUrl, gatewayBaseUrl())
    written.push(provider.writesBaseUrl)
  }
  // The account service lives at the same address as the gateway. Written
  // from the same source so the two can never disagree in `.env`.
  if (provider.writesServiceUrl) {
    next = withSetting(next, provider.writesServiceUrl, gatewayRoot())
    written.push(provider.writesServiceUrl)
  }
  if (model) {
    next = withSetting(next, MODEL_SETTING, model)
    written.push(MODEL_SETTING)
  } else if (model === null) {
    // No model this key can use: a default left from another supplier
    // would send every agent there, so it goes too, under its old name
    // as well, which the server still reads as the default.
    next = withoutSetting(next, MODEL_SETTING)
    for (const old of LEGACY_MODEL_SETTINGS) next = withoutSetting(next, old)
  }
  // Every live copy goes first. `withSetting` replaces only the first, and
  // when a name appears twice the later line wins as the server loads the
  // file, so a second copy naming the old supplier would survive the switch.
  for (const [role, setting] of Object.entries(AGENT_MODEL_SETTINGS)) {
    next = withoutSetting(next, setting)
    if (agents[role]) next = withSetting(next, setting, agents[role], { before: `${setting}=` })
  }
  return { text: next, written }
}

/** The default model's old names, which the server still reads when
 * `DEFAULT_MODEL` is unset (its `DEFAULT_MODEL_NAMES`). */
export const LEGACY_MODEL_SETTINGS = ['OPENAI_MODEL']

/** Where a person sees and changes each agent's model, written the way the
 * app's own navigation names it. */
export const ASSIGNMENTS_PAGE = 'Global Admin > AI Models > Assignments'

/** How many agents there are, and how many got a model of their own. */
function agentCounts(agents) {
  const roles = Object.keys(AGENT_MODEL_SETTINGS)
  return { all: roles.length, own: roles.filter((role) => agents[role]).length }
}

/** The closing line of the terminal wizard about agent models, when the
 * key can use a model for every agent. */
export const AGENT_MODELS_LINE = `A default model is assigned to each agent. Verify or change any of them under ${ASSIGNMENTS_PAGE}.`

/**
 * The closing line of the terminal wizard, saying where the agents start.
 * `model` is `DEFAULT_MODEL`, or null when this key can use no model for
 * it; `agents` holds each agent's own model, or null.
 *
 * One line, whatever the agents got: each agent's model is shown on the
 * Assignments page. It differs only when some agent is left with no model
 * this key can use, because then the first run would fail.
 */
export function agentModelsLine(model, agents = {}) {
  return agentModelsNotice(model, agents).line
}

/** The line, and whether it warns that some agent has no model this key
 * can use, which the screen then shows in yellow. */
export function agentModelsNotice(model, agents = {}) {
  const line = agentModelsLineText(model, agents)
  return { line, warns: line !== AGENT_MODELS_LINE }
}

function agentModelsLineText(model, agents) {
  const { all, own } = agentCounts(agents)
  // Every agent has a model of its own, so none needs the default.
  if (model || own === all) return AGENT_MODELS_LINE
  if (own === 0) return `This key can't use any of the suggested models. Before your first run, pick a model for each agent under ${ASSIGNMENTS_PAGE}.`
  return `Some agents have no model this key can use. Before your first run, pick one for each of them under ${ASSIGNMENTS_PAGE}.`
}

/**
 * The lines the terminal wizard's final screen shows about agent models.
 * `providerId` is the picked supplier's id; `model` and `agents` are what was
 * saved, or absent when an existing key was kept.
 *
 * An OttoCloud install keeps the line saying where its agents start. An
 * install with its own key is sent to the Assignments page before its first
 * run instead, with no mention of suggestions: those, and the Show
 * recommendations button, are for OttoCloud customers.
 */
export function doneScreenLines({ providerId, model, agents, picksFailed = false }) {
  // A failed read gets its own warning line (`PICKS_FAILED_LINE`) instead.
  // A kept key saved no model (`model` undefined), so nothing is said; a
  // key that can use none (`null`) is told so.
  if (providerId === 'ottocloud') return model !== undefined && !picksFailed ? [agentModelsLine(model, agents)] : []
  return [`Before your first run, pick a model for each agent under ${ASSIGNMENTS_PAGE}.`]
}

/** The summary's one line for the agent models, in place of a "Saved as"
 * line per agent. Undefined when no agent got a model of its own. */
export function agentModelsSavedLine(agents = {}) {
  const { all, own } = agentCounts(agents)
  if (own === 0) return undefined
  return own === all ? 'Saved a model for each agent' : `Saved a model for ${own} of ${all} agents`
}

/** Every provider's key starts with this, so a new one is placed among them. */
const KEY_PREFIX = 'MODEL_API_KEY_'

/**
 * Point the settings at an install's own address, for an install made from
 * the release image rather than a clone.
 *
 * `.env.example` is written for local development, where the web pages and
 * the API live on different ports and a tracing server runs beside them. An
 * install serves everything from one address and ships no tracing server.
 * Left as they are, the development addresses would override the install's
 * own: sign-in would answer at the wrong address and every run would try to
 * reach a tracing server that is not there.
 *
 * Pure. `address` is like `http://localhost:8090`, with no trailing slash;
 * the port is written too, so the Compose file publishes the same one.
 */
export function applyInstallAddress(text, address) {
  const url = new URL(address)
  const origin = url.origin
  const port = url.port || (url.protocol === 'https:' ? '443' : '80')
  let next = text
  next = withSetting(next, 'OTTOTESTER_PORT', port)
  next = withSetting(next, 'BETTER_AUTH_URL', origin)
  next = withSetting(next, 'CORS_ORIGINS', origin)
  next = withSetting(next, 'FRONTEND_URL', origin)
  next = withSetting(next, 'SLACK_REDIRECT_URI', `${origin}/api/slack/oauth/callback`)
  next = withSetting(next, 'PHOENIX_ENDPOINT', '')
  next = withSetting(next, 'PHOENIX_PUBLIC_URL', '')
  // A copy someone runs themselves sits inside their own network, where
  // their specs usually live too, so reference-doc links may read it.
  // Unset means blocked, which is right for the hosted service; this is
  // the one place that turns it on, and only for a self-host install. An
  // admin can change it later on Global Admin → Runtime Config.
  // Written only when blank: this also runs against an existing .env on
  // a rerun, and must not undo a value someone set on purpose.
  if (!readSetting(next, 'REFERENCE_DOC_LINK_INTERNAL_ADDRESSES')) {
    next = withSetting(next, 'REFERENCE_DOC_LINK_INTERNAL_ADDRESSES', 'allowed')
  }
  return next
}

/** The settings for signing in with Google, GitHub or Microsoft. The GitHub
 * App's own settings (`GITHUB_APP_*`) are a different thing and not here. */
export const SOCIAL_SIGN_IN_SETTINGS = [
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'GITHUB_CLIENT_ID',
  'GITHUB_CLIENT_SECRET',
  'MICROSOFT_CLIENT_ID',
  'MICROSOFT_CLIENT_SECRET',
  'MICROSOFT_TENANT_ID',
]

/** The first lines of the two comment blocks `.env.example` puts above those
 * settings. Unchanged since the settings were added, so an older install's
 * `.env` has them too. */
const SOCIAL_SIGN_IN_HEADINGS = [/^#\s*OAuth providers\b/, /^#\s*Microsoft tenant scope\b/]

/**
 * Take the Google, GitHub and Microsoft sign-in settings out of an install's
 * config, for an install made from the release image rather than a clone.
 *
 * An installed copy never offers those sign-ins: each needs an app we
 * register with Google, GitHub or Microsoft for one web address, and its
 * secret can't ship in a public image. Left in `.env`, the empty lines only
 * invite someone to fill them in. The install's Compose file blanks the same
 * settings too, so a value added by hand is ignored either way.
 *
 * Removes each setting's line, live or commented out, and the comment block
 * `.env.example` puts right above it, known by its first line (see
 * `SOCIAL_SIGN_IN_HEADINGS`). Any other comment above one, such as a note
 * someone wrote, stays. A line counts in every form a `.env` reader
 * accepts: with `export ` in front and with spaces around the `=`.
 * When that leaves two blank lines in a row where the block was, one goes
 * too. Nothing else changes, and the text comes back unchanged (same string)
 * when there is nothing to remove, so a second run is a no-op. Pure.
 *
 * Not for a clone: `.env.example` keeps these, because our hosted deploys
 * build their settings list from it, and a clone is someone's development
 * copy.
 */
export function withoutSocialSignIn(text) {
  const lines = text.split(/\r?\n/)
  // The setting a line assigns, commented out or not, or null for any other line.
  const settingOf = (line) => line.trim().match(/^(?:#\s*)?(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/)?.[1] ?? null
  const isSocial = (line) => SOCIAL_SIGN_IN_SETTINGS.includes(settingOf(line))
  // A comment that is another setting, commented out, ends the block above.
  const inBlock = (line) => line.trim().startsWith('#') && (isSocial(line) || settingOf(line) === null)
  const drop = new Set()
  for (let i = 0; i < lines.length; i++) {
    if (!isSocial(lines[i])) continue
    drop.add(i)
    let top = i
    while (top > 0 && inBlock(lines[top - 1])) top--
    if (top < i && SOCIAL_SIGN_IN_HEADINGS.some((h) => h.test(lines[top].trim()))) {
      for (let j = top; j < i; j++) drop.add(j)
    }
  }
  if (drop.size === 0) return text
  const blank = (i) => i >= 0 && i < lines.length && lines[i].trim() === '' && !drop.has(i)
  for (let i = 0; i < lines.length; i++) {
    // The end of a removed block: if blank lines now meet across it, drop the one after.
    if (drop.has(i) && !drop.has(i + 1)) {
      let start = i
      while (drop.has(start - 1)) start--
      if (blank(start - 1) && blank(i + 1)) drop.add(i + 1)
    }
  }
  return lines.filter((_, i) => !drop.has(i)).join(text.includes('\r\n') ? '\r\n' : '\n')
}

/** Drop a live `name=` line. Commented lines are left alone. */
export function withoutSetting(text, name) {
  return text
    .split(/\r?\n/)
    .filter((l) => !l.trim().startsWith(name + '='))
    .join('\n')
}

export function saveConfig(envPath, text) {
  writeFileSync(envPath, text)
}

// ── preflight ──────────────────────────────────────────────────────

/**
 * Whether something is already answering on a port. A connect probe, not a
 * bind probe: Docker Desktop publishes through a proxy, so a fresh bind can
 * succeed while a container serves the port. Connecting answers the real
 * question — will starting the stack collide.
 */
export function portInUse(port) {
  return new Promise((resolve) => {
    const socket = connect({ port, host: '127.0.0.1' })
    const settle = (inUse) => {
      socket.destroy()
      resolve(inUse)
    }
    socket.setTimeout(1500)
    socket.once('connect', () => settle(true))
    socket.once('timeout', () => settle(false))
    socket.once('error', () => settle(false))
  })
}

export function commandWorks(cmd, args) {
  const r = spawnSync(cmd, args, { stdio: 'ignore', shell: process.platform === 'win32' })
  return r.status === 0
}

/** `docker info`'s error output when it fails, or null when it works. */
function dockerInfoError() {
  const r = spawnSync('docker', ['info'], {
    encoding: 'utf8',
    stdio: ['ignore', 'ignore', 'pipe'],
    shell: process.platform === 'win32',
  })
  return r.status === 0 ? null : (r.stderr ?? '')
}

const DOCKER_IN_CONTAINERS = 'OttoTester runs its database and browser tooling in containers.'

/**
 * The Docker preflight check, telling apart the three ways Docker can be
 * unusable. `docker info` fails the same way when Docker is stopped and when
 * this user may not use it, so its error decides which: on Linux a user
 * outside the `docker` group gets "permission denied while trying to connect"
 * from a Docker that is running, and telling them to start it sends them in
 * circles. Only that connection error counts: Docker says "permission denied"
 * about other things too, such as an unreadable config file, where joining
 * the group does nothing. The Docker CLI prints its errors in English only,
 * so the match is stable. Wording matches install.sh, which makes the same
 * three checks.
 *
 * The group advice is Linux-only. On Windows the same words mean a blocked
 * named pipe, and `usermod` does not exist there.
 *
 * `works` and `infoError` are the two probes, and `platform` the system,
 * passed in so a test can stand in for Docker and for Linux.
 */
export function dockerCheck({ works = commandWorks, infoError = dockerInfoError, platform = process.platform } = {}) {
  if (!works('docker', ['--version'])) {
    return {
      ok: false,
      key: 'docker',
      label: 'Docker is not installed',
      stop: {
        headline: 'Docker is not installed.',
        lines: [
          DOCKER_IN_CONTAINERS,
          'Install Docker Desktop (Mac or Windows) or Docker Engine (Linux), then run this again.',
          'Get it here: https://docs.docker.com/get-docker/',
        ],
      },
    }
  }
  const error = infoError()
  if (error === null) return { ok: true, key: 'docker', label: 'Docker is running' }
  if (/permission denied while trying to connect/i.test(error)) {
    return {
      ok: false,
      key: 'docker',
      label: 'Your user is not allowed to use Docker',
      stop: {
        headline: 'Your user is not allowed to use Docker.',
        lines:
          platform === 'linux'
            ? [
                'Add yourself to the docker group: sudo usermod -aG docker $USER',
                'Then log out and back in, and run this again.',
                "Docker's guide: https://docs.docker.com/engine/install/linux-postinstall/",
              ]
            : ['Check that your user is allowed to use Docker, then run this again.'],
      },
    }
  }
  return {
    ok: false,
    key: 'docker',
    label: 'Docker is not running',
    stop: {
      headline: 'Docker is installed but not running.',
      lines: [DOCKER_IN_CONTAINERS, 'Start Docker, wait until it says it is running, then run this again.'],
    },
  }
}

/**
 * The Node preflight check: the running version against the `engines` floor.
 * Takes both versions, so a test can try an old one. When the floor can't be
 * read (a broken clone, an odd range), it passes rather than invent a number
 * to fail on: the running Node is presumably usable if it got here. The fix
 * names where to get Node, because "install a newer one" alone leaves the
 * person to search for it.
 */
export function nodeCheck(current, required) {
  if (!required || nodeAtLeast(current, required)) return { ok: true, key: 'node', label: `Node ${current}` }
  return {
    ok: false,
    key: 'node',
    label: `Node ${required} or newer is needed`,
    stop: {
      headline: `Node ${required} or newer is needed.`,
      lines: [`This is Node ${current}.`, 'Install a newer one from https://nodejs.org/, then run this again.'],
    },
  }
}

/**
 * The pnpm preflight check. Takes whether pnpm runs and the pinned version, so
 * a test can try a missing pnpm. The fix names the npm command for the pinned
 * version: npm ships with Node, and Corepack, which Node 25 and later don't
 * ship, can't be relied on. Without a readable pin it gives the link alone.
 */
export function pnpmCheck(works, pinned) {
  if (works) return { ok: true, key: 'pnpm', label: 'pnpm is installed' }
  return {
    ok: false,
    key: 'pnpm',
    label: 'pnpm is not installed',
    stop: {
      headline: 'pnpm is not installed.',
      lines: [
        'OttoTester installs its dependencies with pnpm.',
        pinned
          ? `Install it with \`npm install -g ${pinned}\` (or see https://pnpm.io/installation),`
          : 'Install it (see https://pnpm.io/installation),',
        'then run this again.',
      ],
    },
  }
}

/**
 * Run the preflight checks and return their outcomes, most-important first.
 * The UI renders each; every one that is not `ok` carries a `stop` with the
 * headline and lines to show, and the UI shows them all before exiting.
 * Nothing is printed here.
 */
export async function preflight() {
  const checks = []

  checks.push(nodeCheck(process.versions.node, requiredNodeVersion()))

  checks.push(dockerCheck())

  checks.push(pnpmCheck(commandWorks('pnpm', ['--version']), pinnedPnpm()))

  const taken = []
  for (const { port, what } of REQUIRED_PORTS) {
    if (await portInUse(port)) taken.push({ port, what })
  }
  checks.push(
    taken.length === 0
      ? { ok: true, key: 'ports', label: `Ports ${REQUIRED_PORTS.map((p) => p.port).join(', ')} are free` }
      : {
          ok: false,
          key: 'ports',
          label: taken.length === 1 ? `Port ${taken[0].port} is in use` : `${taken.length} ports are in use`,
          stop: {
            headline:
              taken.length === 1
                ? `Port ${taken[0].port} is already in use.`
                : `${taken.length} ports are already in use.`,
            lines: [
              ...taken.map((t) => `${t.port} is needed for ${t.what}.`),
              '',
              'Stop whatever is using them, or change the port in .env, then run this again.',
              'If a previous OttoTester is still running, `docker compose down` stops it.',
            ],
          },
        },
  )

  return checks
}

// ── checking the key ───────────────────────────────────────────────

/** Where each supplier lists its models, how it is authorized, how its pages
 * continue, and where its prices come from. Used to prove a pasted key works
 * and to learn which models that key can run, read the same way the server
 * reads them, so a model the wizard accepts is one the server will too. */
const MODELS_ENDPOINT = {
  // OttoCloud's list is this account's, and carries each model's price.
  ottocloud: { url: () => `${gatewayBaseUrl()}/models`, auth: (k) => ({ Authorization: `Bearer ${k}` }), prices: 'listing' },
  openai: { url: () => 'https://api.openai.com/v1/models', auth: (k) => ({ Authorization: `Bearer ${k}` }) },
  // This key's own list, as the server reads it: it leaves out what the
  // account's routing, privacy and guardrail settings block. Its prices come
  // from the public catalog, as the server's do.
  openrouter: {
    url: () => 'https://openrouter.ai/api/v1/models/user?output_modalities=all',
    auth: (k) => ({ Authorization: `Bearer ${k}` }),
    prices: 'https://openrouter.ai/api/v1/models?output_modalities=all',
  },
  anthropic: {
    url: () => 'https://api.anthropic.com/v1/models?limit=1000',
    auth: (k) => ({ 'x-api-key': k, 'anthropic-version': '2023-06-01' }),
    next: (body, url) => {
      if (body?.has_more !== true) return undefined
      if (typeof body.last_id !== 'string' || !body.last_id) throw new IncompleteList()
      return withParam(url, 'after_id', body.last_id)
    },
  },
  google: {
    url: () => 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000',
    auth: (k) => ({ 'x-goog-api-key': k }),
    next: (body, url) => {
      const token = body?.nextPageToken
      return typeof token === 'string' && token ? withParam(url, 'pageToken', token) : undefined
    },
  },
}

/** A model list that says there is more but can't be walked to the end. It
 * is never passed off as the whole list. */
class IncompleteList extends Error {
  constructor() {
    super('the model list could not be read to the end')
  }
}

function withParam(url, name, value) {
  const u = new URL(url)
  u.searchParams.set(name, value)
  return u.toString()
}

/** The most pages read from one supplier's model list. */
const MAX_LIST_PAGES = 10

/**
 * A rate the server will accept, by its own rule: a non-blank numeric string,
 * finite and not negative. Zero is valid (free models are priced at zero); a
 * negative rate is a router's "no fixed price" marker.
 */
export function isUsableRate(price) {
  if (typeof price !== 'string' || price.trim() === '') return false
  const n = Number(price)
  return Number.isFinite(n) && n >= 0
}

/** Ids, from a raw list, whose entry carries a usable input AND output rate. */
export function pricedIdsOf(list) {
  return list
    .filter((e) => e && typeof e === 'object' && e.pricing && isUsableRate(e.pricing.prompt) && isUsableRate(e.pricing.completion))
    .map(listedModelId)
    .filter(Boolean)
}

/**
 * Ask the supplier what it offers, which proves the key is real, the address
 * is reachable, and the account answers. Returns a shape rather than throwing,
 * because the caller distinguishes several outcomes and only some are fatal.
 *
 * On success it also returns the model ids this key reaches (every page), and,
 * for an aggregator, the ids that have a usable price (`pricedIds`). A list
 * that can't be read to the end counts as unreachable, never as complete.
 */
export async function checkKey(provider, key, { fetchImpl = fetch } = {}) {
  const spec = MODELS_ENDPOINT[provider.id]
  if (!spec) return { state: 'unchecked' }
  const deadline = AbortSignal.timeout(20_000)
  const get = (url, headers) => fetchImpl(url, { headers: { Accept: 'application/json', ...headers }, signal: deadline })
  try {
    let url = spec.url()
    const entries = []
    for (let page = 0; ; page++) {
      if (page >= MAX_LIST_PAGES) throw new IncompleteList()
      const res = await get(url, spec.auth(key))
      if (res.status === 401 || res.status === 403) return { state: 'rejected' }
      // An account that exists but has not finished paying. Setup still
      // succeeds: the credential is real.
      if (res.status === 402) return { state: 'unpaid' }
      if (!res.ok) return { state: 'unreachable', detail: `it answered ${res.status}` }
      const body = await res.json().catch(() => null)
      const list = body?.data ?? body?.models
      // A list the wizard can't read is treated as no list: it can't tell
      // which models the key reaches, so it picks none.
      if (!Array.isArray(list)) return { state: 'ok', count: 0, ids: [] }
      entries.push(...list)
      const next = spec.next ? spec.next(body, url) : undefined
      if (!next) break
      url = next
    }
    const ids = entries.map(listedModelId).filter(Boolean)
    let pricedIds
    if (spec.prices === 'listing') {
      pricedIds = pricedIdsOf(entries)
    } else if (typeof spec.prices === 'string') {
      const res = await get(spec.prices, {})
      if (!res.ok) return { state: 'unreachable', detail: `its price list answered ${res.status}` }
      const body = await res.json().catch(() => null)
      pricedIds = Array.isArray(body?.data) ? pricedIdsOf(body.data) : []
    }
    const ok = { state: 'ok', count: entries.length, ids, ...(pricedIds ? { pricedIds } : {}) }
    // OttoCloud lists models for an account that cannot spend yet, so a
    // listed key can still have every AI call refused. The one refusal a
    // person must act on before they start is an email nobody confirmed.
    if (provider.id === 'ottocloud' && (await checkSpending(key, { fetchImpl })) === 'unverified') {
      ok.unverified = true
    }
    return ok
  } catch (err) {
    if (err instanceof IncompleteList) return { state: 'unreachable', detail: err.message }
    const code = err?.cause?.code || err?.name || 'unknown'
    return { state: 'unreachable', detail: code === 'TimeoutError' ? 'it did not answer in time' : code }
  }
}

/** What setup says when the OttoCloud account behind a key has no confirmed
 * email. The terminal screen adds how to go on; piped setup ends it there. */
export const UNCONFIRMED_EMAIL = 'Confirm your OttoCloud email first. Open the link OttoCloud emailed you'

/** How long setup waits for OttoCloud's spending check, reading included. */
const SPENDING_CHECK_MS = 10_000

/**
 * Ask OttoCloud's spending check whether the account behind a key may spend.
 * Returns the reason it may not, such as `'unverified'` for an email nobody
 * confirmed, or undefined when it may.
 *
 * Advice only, never a reason to stop setup: the key is already proven real.
 * So every failure (an error, a refusal, an unreadable answer, or no answer
 * in time) is undefined, and the time limit covers reading the answer too,
 * not only the request, so a stalled body cannot hold setup.
 */
export async function checkSpending(key, { fetchImpl = fetch, timeoutMs = SPENDING_CHECK_MS } = {}) {
  const controller = new AbortController()
  // A plain timer, not `AbortSignal.timeout`: that one's timer does not keep
  // Node running, so with nothing else pending a stalled answer would let
  // the process end mid-setup instead of giving up.
  let timer
  const timedOut = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller.abort()
      resolve(undefined)
    }, timeoutMs)
  })
  const ask = async () => {
    const res = await fetchImpl(`${gatewayRoot()}/v1/account/spending`, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${key}` },
      signal: controller.signal,
    })
    if (!res.ok) return undefined
    const body = await res.json()
    return body?.maySpend === false && typeof body.reason === 'string' ? body.reason : undefined
  }
  try {
    return await Promise.race([ask(), timedOut])
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

/** A listed model's id, however the supplier names it. Google lists
 * `name: "models/gemini-3.7-flash"`; the others list `id`. */
export function listedModelId(entry) {
  if (typeof entry === 'string') return entry
  const raw = entry?.id ?? entry?.name
  return typeof raw === 'string' ? raw.replace(/^models\//, '') : null
}

/** Whether a `<supplier>:<model>` spec is among a key's listed ids. A
 * supplier may list only dated snapshots of an undated name (Anthropic lists
 * `claude-sonnet-5-20260514` for `claude-sonnet-5`), so a listed id that is
 * the spec's model plus an eight-digit date counts too. */
export function isListedModel(spec, ids) {
  const model = spec.slice(spec.indexOf(':') + 1)
  return ids.some(
    (id) => id === model || (id.startsWith(`${model}-`) && /^\d{8}$/.test(id.slice(model.length + 1))),
  )
}

/**
 * The price list each release ships, which is where a fresh install's prices
 * for direct suppliers (OpenAI, Anthropic, Google) come from until its first
 * daily price refresh. A model missing from it has no price on day one, and
 * the server refuses to run an unpriced model. Read once; missing means empty.
 */
let shippedPriceSet = null
export function shippedPricedModels() {
  if (!shippedPriceSet) {
    try {
      const raw = JSON.parse(readFileSync(new URL('../../apps/server/data/model-prices-seed.json', import.meta.url), 'utf8'))
      shippedPriceSet = new Set((raw.rows ?? []).map((r) => r.namePattern))
    } catch {
      shippedPriceSet = new Set()
    }
  }
  return shippedPriceSet
}

/** Whether the install will have a price for a model on its first run: from
 * the aggregator's own listing when it lists prices, otherwise from the
 * shipped price list. */
export function isPricedModel(spec, check) {
  if (Array.isArray(check.pricedIds)) return isListedModel(spec, check.pricedIds)
  return shippedPricedModels().has(spec)
}

/** Listed by the key and priced on the install: a model the first run can use. */
export function isUsableModel(spec, check) {
  return isListedModel(spec, check.ids) && isPricedModel(spec, check)
}

/** OttoCloud's id in `PROVIDERS`. */
const OTTOCLOUD_ID = 'ottocloud'

/** How long setup waits for OttoCloud's model suggestions, reading included. */
const PICKS_MS = 10_000

/**
 * Ask OttoCloud which model it suggests for each agent, with the key just
 * checked. Sends no sharing pass, so the answer is OttoCloud's lab-tested
 * picks: setup runs before this install has shared anything.
 *
 * Returns the picks for OttoCloud's own models, or null when there is no
 * answer to read: an error, a refusal, a body that isn't a reply, or no
 * answer in time. The time limit covers reading the body too, with a plain
 * timer for the reason `checkSpending` gives. Never throws.
 */
export async function askOttoCloudPicks(key, { fetchImpl = fetch, timeoutMs = PICKS_MS } = {}) {
  const controller = new AbortController()
  let timer
  const timedOut = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller.abort()
      resolve(null)
    }, timeoutMs)
  })
  const ask = async () => {
    const res = await fetchImpl(`${gatewayRoot()}${keyRecommendationsPath(OTTOCLOUD_ID)}`, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${key}` },
      signal: controller.signal,
    })
    if (!res.ok) return null
    return recommendationsFromBody(await res.json(), OTTOCLOUD_ID)
  }
  try {
    return await Promise.race([ask(), timedOut])
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** The line setup shows when OttoCloud's suggestions couldn't be read. */
export const PICKS_FAILED_LINE =
  `Couldn't get our model suggestions. Before your first run, pick a model for each agent under ${ASSIGNMENTS_PAGE}. Press Show recommendations there for our picks.`

/**
 * Which models the wizard writes, after the key was checked.
 *
 * **OttoCloud** never asks the person. `picks` is what `askOttoCloudPicks`
 * returned:
 *   - picks read: `DEFAULT_MODEL` is OttoCloud's `default` pick and each
 *     agent gets its own pick, each only when this key can use it. A default
 *     it can't use falls back to the provider's `fallbackModel`, when the
 *     key can use that; otherwise `model` is null and no default is
 *     written. An agent with no usable pick gets no line of its own.
 *   - picks not read (null): `fallbackModel` (or null, as above), no agent
 *     lines, and `picksFailed`, so the screen says so.
 *
 * **Any other supplier** gets no suggestion: the person picks one model
 * from the key's list (`{ needsPick: true, ids }`), and no agent gets a
 * line of its own. Only models listed AND priced are offered, because the
 * server refuses an unpriced model.
 *
 * For any other supplier, a list the key reaches with nothing usable on it
 * is `{ noList: true }`, and nothing is written. An OttoCloud key never
 * stops there: with nothing usable, `model` is null and no agent gets a
 * line, so setup still finishes, and the last screen says to pick models. "Usable" is listed by the
 * key and priced. An OttoCloud account that hasn't finished paying lists no
 * models, so its picks are taken as they come.
 */
export function suggestModel({ provider, check, picks = null }) {
  const listed = check.state !== 'unpaid' && check.state !== 'unchecked' && Array.isArray(check.ids)
  const usable = listed ? check.ids.filter((id) => isPricedModel(`${provider.id}:${id}`, check)) : []
  if (provider.id !== OTTOCLOUD_ID) {
    if (usable.length === 0) return { noList: true }
    return { needsPick: true, ids: usable, agents: {} }
  }
  const canUse = (spec) => !listed || isUsableModel(spec, check)
  // The fallback is checked like any pick: a key that lists models may not
  // list it. Then there is no default this key can use (null).
  const configured = PROVIDERS.find((p) => p.id === OTTOCLOUD_ID).fallbackModel
  const fallback = canUse(configured) ? configured : null
  if (picks === null) return { model: fallback, agents: {}, picksFailed: true }
  const ownPick = (role) => candidatesFor(role, picks).find((c) => c.role === role && canUse(c.model))?.model ?? null
  const agents = Object.fromEntries(Object.keys(AGENT_MODEL_SETTINGS).map((role) => [role, ownPick(role)]))
  return { model: ownPick('default') ?? fallback, agents }
}

// ── running things ─────────────────────────────────────────────────

/** Run a command to completion with inherited stdio, resolving its exit code.
 * Used AFTER the wizard has unmounted, so the command owns the terminal. */
export function run(cmd, args, root) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' })
    child.on('error', () => resolve(-1))
    child.on('close', (code) => resolve(code ?? -1))
  })
}

/** Start the dev server, inheriting stdio. Returns the long-running child;
 * the caller keeps the process alive and exits with it. */
export function startDev(root) {
  return spawn('pnpm', ['dev'], { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' })
}

/** Open the browser, best effort. A failure prints the address instead. */
export function openBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open'
  try {
    spawn(cmd, [url], { stdio: 'ignore', detached: true, shell: process.platform === 'win32' }).unref()
    return true
  } catch {
    return false
  }
}

/** Wait for something to answer on a port, up to `seconds`. Lets the browser
 * open when the page is actually there, not when the command merely started. */
export async function waitForPort(port, seconds) {
  const deadline = Date.now() + seconds * 1000
  for (;;) {
    if (await portInUse(port)) return true
    if (Date.now() > deadline) return false
    await new Promise((r) => setTimeout(r, 1000))
  }
}

/**
 * Wait until an HTTP endpoint is actually SERVING — an answer that is not a
 * gateway error — not merely that its TCP port is open. The web port
 * (the frontend) opens well before the backend behind it is ready, so a plain
 * port check opens the browser onto a 502. This polls the URL and resolves
 * true on the first response with a status below 500; a 5xx, or a network
 * error (connection refused while it is still coming up), counts as not-ready.
 * Resolves false on timeout. `fetchImpl` is injectable so `node --test` can
 * drive it without a real server.
 */
export async function waitForHttpReady(url, seconds, { fetchImpl = fetch, perAttemptMs = 5000 } = {}) {
  const deadline = Date.now() + seconds * 1000
  for (;;) {
    // Bound each attempt: a server that accepts the connection but hangs
    // (still coming up) must not stall the await forever, or the deadline
    // below is never reached and the fallback guidance never fires.
    // An explicit controller + cleared timer avoids leaving a dangling timer
    // behind once the request settles.
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), perAttemptMs)
    try {
      const res = await fetchImpl(url, { redirect: 'manual', signal: controller.signal })
      if (res && typeof res.status === 'number' && res.status < 500) return true
    } catch {
      // Not up yet — connection refused, reset, DNS, or a stalled request
      // aborted by the per-attempt timeout. Keep waiting.
    } finally {
      clearTimeout(timer)
    }
    if (Date.now() > deadline) return false
    await new Promise((r) => setTimeout(r, 1000))
  }
}
