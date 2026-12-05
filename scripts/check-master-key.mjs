#!/usr/bin/env node
/**
 * Pre-start sanity check for required 32-byte secrets in .env.
 *
 * Wired into package.json as `predev`, `predev:backend`, and
 * `prerebuild` so npm surfaces a friendly actionable message *before*
 * docker compose tries to bring the backend up. Without this, missing
 * keys fail loud inside the docker logs with cryptic process exits —
 * fine for production CI, terrible for "first time on a new machine."
 *
 * Currently checks:
 *   - MASTER_KEY        — credential field encryption
 *   - BETTER_AUTH_SECRET — session cookie signing
 *
 * Both are 32-byte base64. Same shape contract.
 *
 * Zero deps: parses `.env` itself rather than pulling in dotenv.
 */
import { readFileSync, existsSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Buffer } from 'node:buffer'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ENV_PATH = resolve(ROOT, '.env')

const REQUIRED_BYTES = 32
const PLACEHOLDER = 'replace-with-output-of-openssl-rand-base64-32'

const REQUIRED_KEYS = [
  { name: 'MASTER_KEY',         purpose: 'credential field encryption' },
  { name: 'BETTER_AUTH_SECRET', purpose: 'session cookie signing' },
]

function explainAndExit(failures) {
  console.error('')
  console.error('────────────────────────────────────────────────────────────────')
  console.error(' Pre-start check failed:')
  for (const { name, detail, purpose } of failures) {
    console.error(`   - ${name} (${purpose}): ${detail}`)
  }
  console.error('────────────────────────────────────────────────────────────────')
  console.error('')
  console.error(' Generate a 32-byte base64 secret (pick either):')
  console.error('   openssl rand -base64 32')
  console.error('   node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64\'))"')
  console.error('')
  console.error(' Add to .env at repo root, one line per missing key:')
  for (const { name } of REQUIRED_KEYS) {
    console.error('   ' + name + '=<the-output-above>')
  }
  console.error('')
  console.error(' Use a DIFFERENT secret per key. Back them up to your password manager.')
  console.error(' If MASTER_KEY is lost, every encrypted credential is unrecoverable.')
  console.error(' If BETTER_AUTH_SECRET is lost, all active sessions invalidate.')
  console.error('')
  process.exit(1)
}

if (!existsSync(ENV_PATH)) {
  explainAndExit([{ name: '.env file', purpose: 'all required secrets', detail: `not found at ${ENV_PATH}` }])
}

const fileText = readFileSync(ENV_PATH, 'utf8')
const lines = fileText.split(/\r?\n/)

function readKey(name) {
  for (const line of lines) {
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

// Buffer.from(_, 'base64') is permissive — it silently ignores invalid
// chars rather than throwing. Validate the canonical base64 charset
// explicitly so a malformed key gets the right error message instead of
// an unhelpful "decodes to N bytes."
const STRICT_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

const failures = []
for (const { name, purpose } of REQUIRED_KEYS) {
  const value = readKey(name)
  if (value === null) {
    failures.push({ name, purpose, detail: 'not set in .env' })
    continue
  }
  if (value === '' || value === PLACEHOLDER) {
    failures.push({ name, purpose, detail: 'empty or still has the .env.example placeholder' })
    continue
  }
  if (!STRICT_BASE64.test(value)) {
    failures.push({ name, purpose, detail: 'not valid base64' })
    continue
  }
  const decoded = Buffer.from(value, 'base64')
  if (decoded.length !== REQUIRED_BYTES) {
    failures.push({ name, purpose, detail: `decodes to ${decoded.length} bytes, expected ${REQUIRED_BYTES}` })
  }
}

if (failures.length > 0) {
  explainAndExit(failures)
}

// Silent on success — npm will keep going.
