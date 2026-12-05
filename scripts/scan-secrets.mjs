#!/usr/bin/env node
/**
 * scan-secrets: the one secret scan, run the same way on a laptop, in CI
 * (.github/workflows/secret-scan.yml) and over the public repo's clean copy
 * before it is pushed.
 *
 *   node scripts/scan-secrets.mjs [folder]   check the scan works, then scan a folder,
 *                                            the repo root by default
 *   node scripts/scan-secrets.mjs --pinned   print the pinned gitleaks version and
 *                                            its release file's SHA-256, for CI
 *   node scripts/scan-secrets.mjs --self-check
 *                                            only the check: prove a new secret
 *                                            fails the scan and its value is never
 *                                            printed
 *
 * It runs gitleaks, which must be on the PATH at the pinned version, with
 * this script's own `.gitleaks.toml` (gitleaks' own rules plus the known
 * fakes) and `--redact`, so a finding names the file, line and rule, and its
 * value is printed as REDACTED.
 *
 * The folder it scans can't hide a key from it. The rules and the known fakes
 * come only from the `.gitleaks.toml` beside this script, never from the
 * folder; a `gitleaks:allow` comment in a file is ignored; and a folder that
 * holds a `.gitleaksignore` isn't scanned at all, since gitleaks would read
 * it. That is what lets CI scan a pull request with main's copy of this
 * script: the pull request's files are only read, and nothing in them
 * changes what counts as a secret.
 *
 * It fails closed: a missing gitleaks, another version, a failed check, or a
 * scan that cannot run exits non-zero, the same as a finding, so a scanner
 * problem can never pass as a clean tree.
 *
 * The scan reads files, not history: the public repo starts from a clean
 * copy with none. On a laptop it reads untracked files too; in CI the
 * checkout holds only committed files.
 *
 * Node built-ins only, so it runs on a fresh clone.
 */

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** The gitleaks release this scan is written for. CI installs exactly this
 * one and checks the file against `GITLEAKS_SHA256`, the SHA-256 GitHub
 * publishes for `gitleaks_<version>_linux_x64.tar.gz`. Change both together,
 * from the release page. */
export const GITLEAKS_VERSION = '8.30.1'
export const GITLEAKS_SHA256 = '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb'

export const CONFIG = path.join(REPO, '.gitleaks.toml')

/** The gitleaks arguments for scanning one folder: the same everywhere.
 * `--gitleaks-ignore-path` points gitleaks at this script's own folder, not
 * the current one, and `--ignore-gitleaks-allow` makes an allow comment in a
 * scanned file count for nothing. */
export function scanArgs(folder) {
  return [
    'dir', folder,
    '--config', CONFIG,
    '--gitleaks-ignore-path', REPO,
    '--ignore-gitleaks-allow',
    '--redact', '--no-banner', '--verbose', '--exit-code', '1',
  ]
}

/** A reason the scan can't run. It exits 2, which tells a scanner problem
 * apart from a finding (1); both fail. */
class CannotRun extends Error {}

/** Run gitleaks with these arguments: its output captured, or shown as it
 * goes. Tests pass a stand-in. */
function runGitleaks(args, capture) {
  return spawnSync('gitleaks', args, capture ? { encoding: 'utf8' } : { stdio: 'inherit' })
}

/** Check gitleaks is on the PATH at the pinned version. */
function checkGitleaks(run) {
  const v = run(['version'], true)
  if (v.error || v.status !== 0) {
    throw new CannotRun(`gitleaks isn't installed. Install version ${GITLEAKS_VERSION} from https://github.com/gitleaks/gitleaks/releases.`)
  }
  const found = String(v.stdout ?? '').trim().replace(/^v/, '')
  if (found !== GITLEAKS_VERSION) {
    throw new CannotRun(`gitleaks ${found} is installed, and this scan is pinned to ${GITLEAKS_VERSION}.`)
  }
}

/** Refuse a folder holding a `.gitleaksignore`: gitleaks reads one from the
 * folder it scans whatever it is told, so a file there could hide a key. */
function refuseIgnoreFile(folder) {
  if (existsSync(path.join(folder, '.gitleaksignore'))) {
    throw new CannotRun(`${path.join(folder, '.gitleaksignore')} exists, and this scan reads no .gitleaksignore. List a made-up value in .gitleaks.toml instead, with the reason it is fake.`)
  }
}

/** Scan one folder, printing each finding as gitleaks reports it, value
 * redacted. Returns gitleaks' exit code: 0 clean, 1 a finding. */
function scan(folder, run) {
  const r = run(scanArgs(folder), false)
  if (r.error) throw new CannotRun(r.error.message)
  if (r.status !== 0 && r.status !== 1) throw new CannotRun(`gitleaks stopped with exit code ${r.status}.`)
  return r.status
}

/** A known fake from `.gitleaks.toml`, and the file it is allowed in. The
 * self-check puts a new key beside it, to prove a known fake hides only
 * itself. */
const KNOWN_FAKE = {
  file: 'apps/server/src/infrastructure/auth/__tests__/firstGlobalAdmin.integration.test.ts',
  line: "body: { email, password: 'correct-horse-battery-staple-9', name: 'first' },",
}

/**
 * Prove the scan works, hides values, and that a known fake hides nothing
 * but itself: in a throwaway folder, write the file a known fake is allowed
 * in, holding that fake and a freshly made-up key, never stored anywhere.
 * The scan must fail with exactly one finding, the new key, and its output
 * must not hold the key. A failure here never prints the key either.
 * Returns 0 when it passes, 1 when it fails.
 */
function selfCheck(run, out, err) {
  const dir = mkdtempSync(path.join(tmpdir(), 'secret-scan-check-'))
  try {
    // A GitHub token's shape, which the scan's own rule for those tokens
    // always catches. A plain random key was missed about once in 200 runs,
    // whenever it happened to hold a word the scan skips as harmless
    // ("next", "like").
    const key = `ghp_${randomBytes(36).toString('base64url').replace(/[-_]/g, 'x').slice(0, 36)}`
    const file = path.join(dir, KNOWN_FAKE.file)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, `${KNOWN_FAKE.line}\nconst api_key = "${key}"\n`)
    const r = run(scanArgs(dir), true)
    if (r.error) throw new CannotRun(r.error.message)
    const output = `${r.stdout ?? ''}\n${r.stderr ?? ''}`
    if (r.status !== 1) {
      err('Secret scan self-check failed: a made-up key in a test folder was not found.')
      return 1
    }
    const findings = (output.match(/^RuleID:/gm) ?? []).length
    if (findings !== 1) {
      err(`Secret scan self-check failed: expected one finding, the new key, and got ${findings}. A known fake should hide only itself.`)
      return 1
    }
    if (output.includes(key)) {
      err('Secret scan self-check failed: the scan printed a value it should have hidden.')
      return 1
    }
    if (!output.includes('REDACTED')) {
      err("Secret scan self-check failed: the finding wasn't reported with its value hidden.")
      return 1
    }
    out('Secret scan self-check passed: a made-up key was found beside a known fake, and its value was not printed.')
    return 0
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * The command. Returns its exit code: 0 clean, 1 a finding or a failed
 * check, 2 the scan couldn't run. Every scan runs the check first, so a
 * scanner that finds nothing, or prints what it finds, can never report a
 * tree as clean, on a laptop or in CI.
 */
export function main(argv, { run = runGitleaks, out = console.log, err = console.error } = {}) {
  const arg = argv[0]
  if (arg === '--pinned') {
    out(`${GITLEAKS_VERSION} ${GITLEAKS_SHA256}`)
    return 0
  }
  try {
    checkGitleaks(run)
    refuseIgnoreFile(REPO)
    const checked = selfCheck(run, out, err)
    if (checked !== 0 || arg === '--self-check') return checked
    const folder = path.resolve(arg ?? REPO)
    refuseIgnoreFile(folder)
    const status = scan(folder, run)
    if (status === 1) {
      err('Secret scan found something above. Remove a real key and have it replaced where it is used. A made-up value is listed in .gitleaks.toml with the reason it is fake; a pull request is scanned with main\'s list, so add a new one to main first, in its own pull request.')
    }
    return status
  } catch (e) {
    if (!(e instanceof CannotRun)) throw e
    err(`Secret scan could not run: ${e.message}`)
    return 2
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) process.exit(main(process.argv.slice(2)))
