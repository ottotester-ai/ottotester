// Tests for scripts/scan-secrets.mjs: the pinned release CI installs, the
// one set of arguments every scan uses, that the check runs before every
// scan, and that a missing scanner or a folder that could hide a key fails
// rather than passing as a clean tree. gitleaks itself runs in the
// secret-scan workflow; here a stand-in answers for it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CONFIG, GITLEAKS_SHA256, GITLEAKS_VERSION, main, scanArgs } from '../scan-secrets.mjs'

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'scan-secrets.mjs')
const REPO = path.resolve(path.dirname(SCRIPT), '..')

/** A stand-in for gitleaks: the pinned version, then the self-check's
 * answer, then the scan's. It records the folder each scan was given. */
function standIn({ check = { status: 1, stdout: 'RuleID: generic-api-key\nSecret: REDACTED\n' }, scan = { status: 0 } } = {}) {
  const scanned = []
  const run = (args) => {
    if (args[0] === 'version') return { status: 0, stdout: `v${GITLEAKS_VERSION}\n` }
    scanned.push(args[1])
    return scanned.length === 1 ? check : scan
  }
  return { run, scanned }
}
const quiet = { out: () => {}, err: () => {} }

test('--pinned prints the version and the SHA-256 CI checks the download against', () => {
  const r = spawnSync(process.execPath, [SCRIPT, '--pinned'], { encoding: 'utf8' })
  assert.equal(r.status, 0)
  assert.equal(r.stdout.trim(), `${GITLEAKS_VERSION} ${GITLEAKS_SHA256}`)
  assert.match(GITLEAKS_VERSION, /^\d+\.\d+\.\d+$/)
  assert.match(GITLEAKS_SHA256, /^[0-9a-f]{64}$/)
})

test("every scan hides values, uses this script's config, and fails on a finding", () => {
  const args = scanArgs('/some/folder')
  assert.deepEqual(args.slice(0, 2), ['dir', '/some/folder'])
  assert.ok(args.includes('--redact'))
  assert.equal(args[args.indexOf('--config') + 1], CONFIG)
  assert.equal(args[args.indexOf('--exit-code') + 1], '1')
  assert.ok(CONFIG.endsWith('.gitleaks.toml'))
})

test('a scanned file or folder cannot hide a key: allow comments count for nothing, and no ignore file is read from it', () => {
  const args = scanArgs('/some/folder')
  assert.ok(args.includes('--ignore-gitleaks-allow'))
  assert.equal(args[args.indexOf('--gitleaks-ignore-path') + 1], REPO)
})

test('a missing gitleaks fails the scan instead of passing it', () => {
  // An empty PATH, so gitleaks can't be found; node itself runs by its full path.
  const r = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8', env: { ...process.env, PATH: '', Path: '' } })
  assert.equal(r.status, 2)
  assert.match(r.stderr, /gitleaks isn't installed/)
})

test('the check runs before every scan, and a failed check stops the scan', () => {
  // The check's made-up key isn't found: the scanner can't be trusted.
  const failing = standIn({ check: { status: 0, stdout: '' } })
  assert.equal(main(['/some/folder'], { run: failing.run, ...quiet }), 1)
  assert.equal(failing.scanned.length, 1)
  assert.notEqual(failing.scanned[0], '/some/folder')

  // The check finds a value it then prints: also failed, also no scan.
  const printing = standIn({ check: { status: 1, stdout: 'RuleID: generic-api-key\nSecret: abc\n' } })
  assert.equal(main(['/some/folder'], { run: printing.run, ...quiet }), 1)
  assert.equal(printing.scanned.length, 1)
})

test('after a passing check, the folder is scanned and its result is the answer', () => {
  const clean = standIn()
  assert.equal(main(['/some/folder'], { run: clean.run, ...quiet }), 0)
  assert.deepEqual(clean.scanned.slice(1), [path.resolve('/some/folder')])

  const found = standIn({ scan: { status: 1 } })
  const said = []
  assert.equal(main(['/some/folder'], { run: found.run, out: () => {}, err: (m) => said.push(m) }), 1)
  assert.match(said.join('\n'), /add a new one to main first/)

  // --self-check runs only the check.
  const onlyCheck = standIn()
  assert.equal(main(['--self-check'], { run: onlyCheck.run, ...quiet }), 0)
  assert.equal(onlyCheck.scanned.length, 1)
})

test('a folder holding a .gitleaksignore is not scanned', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'scan-secrets-test-'))
  try {
    writeFileSync(path.join(dir, '.gitleaksignore'), 'some-file:generic-api-key:1\n')
    const s = standIn()
    const said = []
    assert.equal(main([dir], { run: s.run, out: () => {}, err: (m) => said.push(m) }), 2)
    assert.ok(!s.scanned.includes(dir))
    assert.match(said.join('\n'), /reads no \.gitleaksignore/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a scan gitleaks could not finish fails the scan', () => {
  const broken = standIn({ scan: { status: 126 } })
  assert.equal(main(['/some/folder'], { run: broken.run, ...quiet }), 2)
})
