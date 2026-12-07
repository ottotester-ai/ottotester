/**
 * Smoke tests for sync-local-env.mjs.
 *
 * Uses Node's built-in `node:test` runner so we don't pay the cost of
 * adding vitest at the repo root just for one script. `scripts/` is
 * outside the pnpm workspace, so a vitest config here would be
 * disconnected from `turbo run test` anyway — running via
 * `node --test` from a root npm script is the smallest possible diff.
 *
 * Tests use tmpdir fixtures rather than touching the real
 * `.env`/`.env.example` so they're hermetic and safe to run anywhere.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import {
  computeAdditions,
  renderAppendBlock,
  joinAppend,
} from '../sync-local-env.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SCRIPT = path.resolve(__dirname, '..', 'sync-local-env.mjs')

function mkTmp() {
  return mkdtempSync(path.join(os.tmpdir(), 'envsync-'))
}

function rmTmp(dir) {
  rmSync(dir, { recursive: true, force: true })
}

// ────────────────────────────────────────────────────────────────────
// Library-level tests — drive computeAdditions / renderAppendBlock
// directly. Faster + more focused than spawning the CLI for behavior
// covered by the pure helpers.

test('fresh-key append: missing keys land with their preceding comments', () => {
  const example = [
    '# A comment for FOO',
    '# spanning two lines',
    'FOO=foo-value',
    '',
    '# Comment for BAR',
    'BAR=bar-value',
    '',
    '# Comment for BAZ',
    'BAZ=baz-value',
  ].join('\n')
  const local = ['FOO=foo-existing'].join('\n') + '\n'

  const { additions, skippedExistingCount } = computeAdditions(example, local)

  assert.equal(skippedExistingCount, 1, 'FOO is present in both — counted as skipped')
  assert.equal(additions.length, 2)
  assert.equal(additions[0].key, 'BAR')
  assert.equal(additions[1].key, 'BAZ')
  assert.deepEqual(additions[0].comments, ['# Comment for BAR'])
  assert.deepEqual(additions[1].comments, ['# Comment for BAZ'])
})

test('renderAppendBlock emits comments + KEY=VALUE for each addition', () => {
  const additions = [
    {
      key: 'BAR',
      rawValue: 'bar-value',
      commented: false,
      comments: ['# Comment for BAR'],
      section: null,
    },
  ]
  const block = renderAppendBlock(additions)
  assert.match(block, /# Comment for BAR/)
  assert.match(block, /BAR=bar-value/)
})

test('idempotent: re-running on the merged result is a no-op', () => {
  const example = [
    'FOO=foo-value',
    '# Comment for BAR',
    'BAR=bar-value',
  ].join('\n')
  const local = 'FOO=foo-existing\n'

  const first = computeAdditions(example, local)
  assert.equal(first.additions.length, 1)

  const merged = joinAppend(
    local,
    renderAppendBlock(first.additions, first.existingSectionTitles),
  )
  const second = computeAdditions(example, merged)
  assert.equal(second.additions.length, 0, 'second run finds nothing to add')
  assert.equal(second.skippedExistingCount, 2, 'both keys now skipped-as-present')
})

test('placeholder marking: only placeholder values carry TODO marker', () => {
  const example = [
    '# OpenAI key',
    'OPENAI_API_KEY=sk-your-api-key-here',
    '# Numeric default',
    'MAX_HEALER_PER_ATTEMPT_ITERATIONS=25',
    '# Empty value',
    'TAVILY_API_KEY=',
  ].join('\n')
  const local = ''

  const { additions } = computeAdditions(example, local)
  const block = renderAppendBlock(additions)

  // Uncommented placeholder source → emits COMMENTED + TODO. The
  // leading `#` is load-bearing: a placeholder set as active config
  // would push a wrong value at runtime, so the rule is "placeholder →
  // commented" regardless of source comment state. The `^...$` anchors
  // with the `m` flag pin the leading `#` so a future regression that
  // drops the comment can't slip by with just a TODO match.
  assert.match(
    block,
    /^# OPENAI_API_KEY=sk-your-api-key-here\s+# TODO: fill in$/m,
    'uncommented placeholder source emits commented + TODO',
  )
  // Real numeric default does NOT get marked.
  assert.match(block, /MAX_HEALER_PER_ATTEMPT_ITERATIONS=25(?!\s*#\s*TODO)/)
  assert.doesNotMatch(
    block,
    /MAX_HEALER_PER_ATTEMPT_ITERATIONS=25\s+# TODO/,
    'non-placeholder value has no TODO marker',
  )
  // Empty values aren't placeholders either.
  assert.match(block, /TAVILY_API_KEY=(?!\s*#\s*TODO)/)
})

test('section grouping: additions are grouped under their section headers', () => {
  const example = [
    '# ── Auth ─────────────────────────',
    '# Auth secret',
    'AUTH_SECRET=replace-with-output-of-openssl-rand-base64-32',
    '',
    '# ── Phoenix ──────────────────────',
    '# Phoenix endpoint',
    'PHOENIX_ENDPOINT=http://phoenix:6006',
    'PHOENIX_PROJECT=ottotester',
  ].join('\n')
  const local = ''

  const { additions } = computeAdditions(example, local)
  assert.equal(additions.length, 3)
  assert.equal(additions[0].section, 'Auth')
  assert.equal(additions[1].section, 'Phoenix')
  assert.equal(additions[2].section, 'Phoenix')

  const block = renderAppendBlock(additions)
  // Both section headers reappear in the block.
  assert.match(block, /# ── Auth /)
  assert.match(block, /# ── Phoenix /)
  // AUTH_SECRET appears before PHOENIX_ENDPOINT.
  assert.ok(
    block.indexOf('AUTH_SECRET') < block.indexOf('PHOENIX_ENDPOINT'),
    'section order matches first-encounter order in .env.example',
  )
})

test('commented-out source lines with real defaults are appended UNCOMMENTED + idempotent', () => {
  // .env.example documents knobs as `# KEY=default` (commented = "here's
  // the default, uncomment to override"). When appending to .env, those
  // commented defaults become ACTIVE config — uncommented with their
  // default value. Otherwise .env fills up with dead clutter mirroring
  // .env.example. Locked behavior after the reconciliation.
  const example = [
    '# Documented default',
    '# OPTIONAL_KNOB=true',
  ].join('\n')
  const local = ''

  const first = computeAdditions(example, local)
  assert.equal(first.additions.length, 1)
  // The record still carries `commented: true` (that's the source state),
  // but render emits UNCOMMENTED because the value is a real default.
  assert.equal(first.additions[0].commented, true)

  const block = renderAppendBlock(first.additions, first.existingSectionTitles)
  assert.match(block, /^OPTIONAL_KNOB=true$/m, 'real default emits uncommented')
  assert.doesNotMatch(block, /^# OPTIONAL_KNOB=true$/m, 'no commented duplicate')
  // Real defaults never carry the TODO marker.
  assert.doesNotMatch(block, /OPTIONAL_KNOB=true.*# TODO/)

  // Idempotency: a key already in .env (commented OR uncommented) does
  // not re-queue. The collectKeysAndSections logic counts both shapes
  // as "present." Regression guard for a review finding —
  // parseDotEnv skips `# ...` lines; without collectKeysAndSections we'd
  // re-append the same key on every run.
  const merged = joinAppend(local, block)
  const second = computeAdditions(example, merged)
  assert.equal(
    second.additions.length,
    0,
    'key already in .env (uncommented form) is not re-appended',
  )

  // And the reverse: if the operator had pre-existing `# OPTIONAL_KNOB=...`
  // in .env (e.g. from a pre-fix run), the next sync still treats it as
  // present and does not re-add — the operator can choose to uncomment
  // by hand without fear of duplication.
  const localWithComment = '# OPTIONAL_KNOB=true\n'
  const third = computeAdditions(example, localWithComment)
  assert.equal(
    third.additions.length,
    0,
    'commented-out key already in .env is not re-appended',
  )
})

test('commented-out source lines with placeholder values stay commented + TODO', () => {
  // A placeholder set as active config would push a wrong value at
  // runtime, so placeholders stay commented regardless of source state,
  // and carry the TODO marker so the operator notices.
  const example = [
    '# API key documented as a commented placeholder',
    '# OPENAI_API_KEY=sk-your-api-key-here',
  ].join('\n')
  const local = ''
  const { additions } = computeAdditions(example, local)
  const block = renderAppendBlock(additions)
  assert.match(
    block,
    /^# OPENAI_API_KEY=sk-your-api-key-here\s+# TODO: fill in$/m,
    'commented placeholder emits commented + TODO',
  )
})

test('section header dedup: an addition into an existing section does NOT re-emit the header', () => {
  // Operator's .env already has the "Phoenix" section header + one
  // key. .env.example adds a new key in the same section. The appended
  // block must NOT print a duplicate "# ── Phoenix ──" header.
  const example = [
    '# ── Phoenix ──────────────────',
    'PHOENIX_ENDPOINT=http://phoenix:6006',
    'PHOENIX_PROJECT=ottotester',
  ].join('\n')
  const local = [
    '# ── Phoenix ──────────────────',
    'PHOENIX_ENDPOINT=http://phoenix:6006',
  ].join('\n') + '\n'

  const { additions, existingSectionTitles } = computeAdditions(example, local)
  assert.equal(additions.length, 1)
  assert.ok(existingSectionTitles.has('Phoenix'))

  const block = renderAppendBlock(additions, existingSectionTitles)
  assert.doesNotMatch(
    block,
    /# ── Phoenix/,
    'header skipped because .env already has the Phoenix section',
  )
  assert.match(block, /PHOENIX_PROJECT=ottotester/)
})

// ────────────────────────────────────────────────────────────────────
// CLI-level smoke tests — spawn the production script as a subprocess
// so we exercise the file-IO + summary-printing path. The script
// reads `.env` + `.env.example` from the repo root by default, but
// honors OTTO_ENV_PATH / OTTO_ENV_EXAMPLE_PATH overrides specifically
// so tests can point it at tmpdir fixtures without duplicating its
// orchestration logic. See `runCli` at the bottom of this file.

test('CLI smoke: dry-run leaves .env untouched but prints summary', () => {
  const dir = mkTmp()
  try {
    const envExample = [
      '# Existing key',
      'FOO=foo',
      '# New key',
      'BAR=bar',
    ].join('\n')
    const env = 'FOO=foo-existing\n'
    writeFileSync(path.join(dir, '.env.example'), envExample)
    writeFileSync(path.join(dir, '.env'), env)

    const result = runCli({ cwd: dir, args: ['--dry-run'] })
    assert.equal(result.status, 0, `CLI exited ${result.status}: ${result.stderr}`)
    assert.match(result.stdout, /Would add 1 key/)
    assert.match(result.stdout, /\+ BAR/)
    assert.match(result.stdout, /Dry run — no changes written/)

    // File is byte-for-byte unchanged.
    const after = readFileSync(path.join(dir, '.env'), 'utf8')
    assert.equal(after, env)
  } finally {
    rmTmp(dir)
  }
})

test('CLI smoke: real run appends missing key, second run is a no-op', () => {
  const dir = mkTmp()
  try {
    const envExample = [
      '# Existing key',
      'FOO=foo',
      '# New key',
      'BAR=bar',
    ].join('\n')
    writeFileSync(path.join(dir, '.env.example'), envExample)
    writeFileSync(path.join(dir, '.env'), 'FOO=foo-existing\n')

    const first = runCli({ cwd: dir, args: [] })
    assert.equal(first.status, 0, first.stderr)
    assert.match(first.stdout, /Added 1 key/)

    const after = readFileSync(path.join(dir, '.env'), 'utf8')
    assert.match(after, /BAR=bar/)
    assert.match(after, /FOO=foo-existing/)

    const second = runCli({ cwd: dir, args: [] })
    assert.equal(second.status, 0, second.stderr)
    assert.match(second.stdout, /\.env is up to date/)
    // File was not mutated by the second run.
    const after2 = readFileSync(path.join(dir, '.env'), 'utf8')
    assert.equal(after2, after)
  } finally {
    rmTmp(dir)
  }
})

test('CLI smoke: missing .env exits 1 with documented error', () => {
  const dir = mkTmp()
  try {
    writeFileSync(path.join(dir, '.env.example'), 'FOO=foo\n')
    // No .env present.
    const result = runCli({ cwd: dir, args: [] })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /\.env not found/)
    assert.match(result.stderr, /Copy \.env\.example to \.env first/)
  } finally {
    rmTmp(dir)
  }
})

// ────────────────────────────────────────────────────────────────────
// CLI runner. The production script reads `.env` + `.env.example`
// from the repo root by default, but honors OTTO_ENV_PATH /
// OTTO_ENV_EXAMPLE_PATH overrides specifically so tests can drive the
// real CLI against tmpdir fixtures. See the path-resolution comment
// in sync-local-env.mjs.

function runCli({ cwd, args }) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      OTTO_ENV_PATH: path.join(cwd, '.env'),
      OTTO_ENV_EXAMPLE_PATH: path.join(cwd, '.env.example'),
    },
  })
}

// The plan source setting was renamed. An old settings file that sets the
// old name to remote must stay on remote after a sync: the new name is
// added blank, and a blank new name lets the old one count.
test('the real .env.example adds PLAN_ENTITLEMENT_SOURCE blank to an old file, keeping ENTITLEMENT_SOURCE', () => {
  const example = readFileSync(path.resolve(__dirname, '..', '..', '.env.example'), 'utf8')
  const old = 'ENTITLEMENT_SOURCE=remote\nACCOUNT_SCOPE=install\n'
  const { additions, existingSectionTitles } = computeAdditions(example, old)
  const synced = joinAppend(old, renderAppendBlock(additions, existingSectionTitles))
  assert.match(synced, /^ENTITLEMENT_SOURCE=remote$/m)
  assert.match(synced, /^PLAN_ENTITLEMENT_SOURCE=$/m)
  assert.equal(synced.match(/^ENTITLEMENT_SOURCE=/gm).length, 1)
})
