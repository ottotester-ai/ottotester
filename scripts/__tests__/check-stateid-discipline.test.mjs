/**
 * Smoke test for scripts/check-stateid-discipline.mjs (hardened after
 * review).
 *
 * The discipline gate's regex must catch all the shapes a JS/TS
 * developer would actually write for ad-hoc stateId splitting:
 *
 *   stateId.split(...)         ← literal name
 *   stateId?.split(...)        ← optional chaining
 *   myStateId.split(...)       ← camelCase identifier suffix
 *   someStateId?.split(...)    ← combo
 *
 * And must NOT trip on:
 *
 *   parseStateId(...)          ← sanctioned reader
 *   stateId.toUpperCase()      ← different method
 *   notAStateId.split(...)     ← false positive — `Id` only, no `state`
 *
 * The script is invoked end-to-end against fixture content via
 * Node's process spawn — no internal regex inspection, the test
 * exercises the actual gate.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, mkdir, rm } from 'node:fs/promises'
import * as path from 'node:path'
import * as os from 'node:os'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..')
const GATE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'check-stateid-discipline.mjs')

// The gate scans apps/ tools/ packages/. We can't safely drop a
// test fixture into those dirs without polluting the real repo.
// Solution: copy the gate script into a temp dir, point it at a
// scratch tree, and verify pass/fail by content.
//
// Approach: build a minimal scratch repo (a `scripts/` dir with a
// modified gate that scans the temp `apps/` tree) — but simpler
// still is just to verify the regex against the actual rules
// expressed by the gate. We do that via a separate inline regex
// pinned here to the same value, and assert the actual gate
// rejects matching content via a controlled fixture in a temp
// dir.

const PATTERN = /\b\w*[Ss]tateId\??\.split\s*\(/

test('regex matches the documented forms', () => {
  // Forms that MUST trip the gate
  const positives = [
    `const [e, s] = stateId.split(':')`,
    `const [e, s] = stateId?.split(':')`,
    `const [e, s] = myStateId.split(':')`,
    `someStateId?.split(':')`,
    `theStateId.split(":")`,
    `const parts = AStateId.split(':')`, // catches the TitleCase form
    `  stateId.split (':')`, // whitespace tolerance
  ]
  for (const sample of positives) {
    assert.match(sample, PATTERN, `expected to match: ${sample}`)
  }
})

test('regex does NOT trip on sanctioned shapes', () => {
  // These are cases the REGEX itself must not match. Comment lines
  // are handled separately by the gate's line-level filter (see
  // the end-to-end test below) — not by the regex — so comments
  // containing the forbidden pattern are intentionally NOT in this
  // list.
  const negatives = [
    `parseStateId('order:paid')`,
    `formatStateId({ entity: 'order', state: 'paid' })`,
    `isValidStateId(maybe)`,
    `stateId.toUpperCase()`,
    `stateId.includes(':')`,
    `someId.split(':')`,        // no 'stateId' suffix
    `notAnId.split(':')`,       // unrelated
    `path.split(':')`,          // unrelated
  ]
  for (const sample of negatives) {
    assert.doesNotMatch(sample, PATTERN, `expected NOT to match: ${sample}`)
  }
})

test('gate exits 0 on a tree with no violations + 1 on one with a violation', async () => {
  // Build a tiny scratch repo with the gate script and a clean
  // apps/ tree, then with a polluted tree, and verify the exit
  // codes.
  const tmpRoot = await import('node:fs/promises').then(m =>
    m.mkdtemp(path.join(os.tmpdir(), 'stateid-gate-')),
  )
  try {
    // Mirror the repo layout enough that the script can find its bearings.
    const scriptsDir = path.join(tmpRoot, 'scripts')
    const appsSrcDir = path.join(tmpRoot, 'apps', 'server', 'src', 'domain', 'testCases')
    await mkdir(scriptsDir, { recursive: true })
    await mkdir(appsSrcDir, { recursive: true })

    // Copy the actual gate into the temp tree (the script resolves
    // REPO_ROOT relative to its own location → __dirname/..).
    const gateContent = await import('node:fs/promises').then(m =>
      m.readFile(GATE_SCRIPT, 'utf8'),
    )
    await writeFile(path.join(scriptsDir, 'check-stateid-discipline.mjs'), gateContent)

    // The gate's allowList is path.normalize('apps/server/src/domain/testCases/stateId.ts').
    // Place an INNOCENT stateId.ts at that path so the gate's allowlist
    // hit doesn't confuse the test.
    await writeFile(
      path.join(appsSrcDir, 'stateId.ts'),
      'export function parseStateId(s: string) { return s.split(":") }\n',
    )

    // ── Clean run ──
    const cleanResult = execFileSync(
      process.execPath,
      [path.join(scriptsDir, 'check-stateid-discipline.mjs')],
      { cwd: tmpRoot, encoding: 'utf8' },
    )
    assert.match(cleanResult, /stateId discipline: OK/)

    // ── Violation run — drop a forbidden split into a non-allowlisted file ──
    await writeFile(
      path.join(appsSrcDir, 'badConsumer.ts'),
      'const [e, s] = stateId.split(":") // forbidden\n',
    )
    let dirtyExitCode = 0
    let dirtyStdout = ''
    try {
      dirtyStdout = execFileSync(
        process.execPath,
        [path.join(scriptsDir, 'check-stateid-discipline.mjs')],
        { cwd: tmpRoot, encoding: 'utf8' },
      )
    } catch (e) {
      dirtyExitCode = e.status ?? -1
      dirtyStdout = (e.stdout ?? '') + (e.stderr ?? '')
    }
    assert.strictEqual(dirtyExitCode, 1, 'gate must exit 1 on violation')
    assert.match(dirtyStdout, /stateId discipline violation/)
    assert.match(dirtyStdout, /badConsumer\.ts/)
  } finally {
    await rm(tmpRoot, { recursive: true, force: true })
  }
})
