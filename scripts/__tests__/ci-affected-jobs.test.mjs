/**
 * Tests for scripts/ci-affected-jobs.mjs, the rule that decides which CI
 * jobs a pull request's changes can affect. The rule itself runs against
 * made-up paths. The checks at the end read this repository, so the server
 * tests that read outside the server are really found and ci.yml still
 * hands every pull request to the rule.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { affectedJobs, parseChangedFiles, serverTestsReadingOutside } from '../ci-affected-jobs.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'ci-affected-jobs.mjs')

const jobsOf = r => ({ typecheck: r.typecheck, server: r.server, frontend: r.frontend })
const EVERYTHING = { typecheck: true, server: true, frontend: true }
const NO_MATRIX = { typecheck: false, server: false, frontend: false }

test('a server-only change skips the frontend shards, and runs no server test on its own', () => {
  const r = affectedJobs(['apps/server/src/routes/testCases.ts', 'apps/server/src/routes/__tests__/testCases.test.ts'])
  assert.deepEqual(jobsOf(r), { typecheck: true, server: true, frontend: false })
  assert.equal(r.runOutsideReaders, false)
})

test('a frontend-only change runs typecheck and the frontend shards, and the server tests that read outside the server', () => {
  const r = affectedJobs(['apps/frontend/src/pages/Tests.tsx'])
  assert.deepEqual(jobsOf(r), { typecheck: true, server: false, frontend: true })
  assert.equal(r.runOutsideReaders, true)
})

test('a scripts-only change runs no matrix, only the server tests that read outside the server', () => {
  const r = affectedJobs(['scripts/check-master-key.mjs', 'scripts/__tests__/release-notes.test.mjs'])
  assert.deepEqual(jobsOf(r), NO_MATRIX)
  assert.equal(r.runOutsideReaders, true)
})

test('a docs-site or website change runs typecheck', () => {
  const r = affectedJobs(['apps/docs/src/content/docs/variants.mdx', 'apps/website/src/pages/index.astro'])
  assert.deepEqual(jobsOf(r), { typecheck: true, server: false, frontend: false })
  assert.equal(r.runOutsideReaders, true)
})

test('Markdown, docs/ and issue templates run no matrix', () => {
  const r = affectedJobs(['README.md', 'CONTRIBUTING.md', 'docs/adrs/0001-x.md', 'docs/mockups/x.html', '.github/ISSUE_TEMPLATE/bug.yml'])
  assert.deepEqual(jobsOf(r), NO_MATRIX)
  assert.equal(r.runOutsideReaders, true)
})

test("an app's own Markdown counts as that app", () => {
  assert.deepEqual(jobsOf(affectedJobs(['apps/server/src/prompts/notes.md'])), { typecheck: true, server: true, frontend: false })
})

test('a change outside the server that an integration test reads runs the server shards', () => {
  const r = affectedJobs(['apps/frontend/src/lib/api.ts'], { outsideReadByIntegrationTests: true })
  assert.deepEqual(jobsOf(r), EVERYTHING)
  assert.equal(r.runOutsideReaders, false)
})

test('the union of the areas runs', () => {
  assert.deepEqual(jobsOf(affectedJobs(['apps/server/src/a.ts', 'apps/frontend/src/b.tsx'])), EVERYTHING)
  assert.deepEqual(jobsOf(affectedJobs(['apps/frontend/src/b.tsx', 'README.md'])), { typecheck: true, server: false, frontend: true })
})

for (const file of [
  'pnpm-lock.yaml',
  'package.json',
  'apps/server/package.json',
  'apps/frontend/package.json',
  'turbo.json',
  '.nvmrc',
  '.env.example',
  'docker-compose.yml',
  'packages/permissions/src/index.ts',
  'tools/eval-harness/src/run.ts',
  '.github/workflows/ci.yml',
  '.github/actions/run-tests/action.yml',
  'apps/mobile/src/app.ts',
  'packages/shared-types/README.md',
  'tools/README.md',
  '.github/README.md',
]) {
  test(`a change to ${file} runs every job, whatever else changed`, () => {
    const r = affectedJobs(['README.md', file, 'scripts/x.mjs'])
    assert.deepEqual(jobsOf(r), EVERYTHING)
    assert.match(r.reason, new RegExp(file.replace(/[.]/g, '\\.')))
  })
}

test('no changed file to go on runs every job', () => {
  assert.deepEqual(jobsOf(affectedJobs([])), EVERYTHING)
})

test('a rename counts both its old and new path', () => {
  const { count, files } = parseChangedFiles('apps/server/src/a.ts\tpackages/x/a.ts\napps/server/src/b.ts\n')
  assert.equal(count, 2)
  assert.deepEqual(files, ['apps/server/src/a.ts', 'packages/x/a.ts', 'apps/server/src/b.ts'])
  assert.deepEqual(jobsOf(affectedJobs(files)), EVERYTHING)
})

function run(args, input) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { input, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  return Object.fromEntries(r.stdout.trim().split('\n').map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
}

test('the command prints outputs for a frontend-only change, with the server tests to run on their own', () => {
  const out = run(['--expect', '1'], 'apps/frontend/src/pages/Tests.tsx\n')
  assert.equal(out.typecheck, 'true')
  assert.equal(out.server, 'false')
  assert.equal(out.frontend, 'true')
  assert.ok(out.server_tests_reading_outside.split(' ').includes('src/infrastructure/audit/__tests__/actions.test.ts'))
})

test('the command lists no server test to run on its own when the server shards run', () => {
  assert.equal(run(['--expect', '1'], 'apps/server/src/a.ts\n').server_tests_reading_outside, '')
})

test('the command runs every job when the list is shorter than GitHub says', () => {
  assert.deepEqual(run(['--expect', '3001'], 'apps/frontend/src/a.tsx\n'),
    { typecheck: 'true', server: 'true', frontend: 'true', server_tests_reading_outside: '' })
})

test('the command runs every job with --all, or with no count', () => {
  assert.deepEqual(run(['--all'], ''), { typecheck: 'true', server: 'true', frontend: 'true', server_tests_reading_outside: '' })
  assert.equal(run([], 'apps/frontend/src/a.tsx\n').server, 'true')
})

test('ci.yml hands every pull request to the rule: no paths-ignore or paths filter', () => {
  const ci = readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')
  assert.doesNotMatch(ci, /^\s+paths(-ignore)?:/m)
})

test('server tests that read outside the server are found by how far their paths climb', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ci-affected-'))
  try {
    const put = (rel, text) => {
      mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
      writeFileSync(path.join(dir, rel), text)
    }
    // Four folders below apps/server: five `..` steps leave it, four don't.
    put('apps/server/src/a/b/__tests__/root.test.ts', "const ROOT = path.resolve(here, '../../../../../..')")
    put('apps/server/src/a/b/__tests__/args.test.ts', "path.join(here, '..', '..', '..', '..', '..', 'README.md')")
    put('apps/server/src/a/b/__tests__/mirror.test.ts', "const GUARDED = ['apps/frontend/src']")
    put('apps/server/src/a/b/__tests__/db.integration.test.ts', "readFileSync('../../../../../.env.example')")
    put('apps/server/src/a/b/__tests__/inside.test.ts', "readFileSync(path.join(here, '..', '..', '..', '..', 'data', 'seed.json'))")
    put('apps/server/src/a/b/__tests__/plain.test.ts', "import { x } from '../../c/x.js'")
    put('apps/server/src/a/b/notATest.ts', "'../../../../../..'")
    // A name the shell would read as a command is never listed to run alone.
    put('apps/server/src/a/b/__tests__/x;touch pwned.test.ts', "const GUARDED = ['apps/frontend/src']")
    assert.deepEqual(serverTestsReadingOutside(dir), {
      unit: ['src/a/b/__tests__/args.test.ts', 'src/a/b/__tests__/mirror.test.ts', 'src/a/b/__tests__/root.test.ts'],
      integration: ['src/a/b/__tests__/db.integration.test.ts', 'src/a/b/__tests__/x;touch pwned.test.ts'],
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('this repository: the server tests that read outside the server are all unit tests, and include the known ones', () => {
  const found = serverTestsReadingOutside(REPO_ROOT)
  assert.deepEqual(found.integration, [])
  for (const known of [
    'src/infrastructure/audit/__tests__/actions.test.ts',
    'src/infrastructure/auth/__tests__/consumerNameGuard.test.ts',
    'src/infrastructure/llm/__tests__/envExampleComments.test.ts',
    'src/infrastructure/llm/__tests__/readmeSettingNames.test.ts',
    'src/infrastructure/observability/__tests__/tracingToolNames.test.ts',
  ]) assert.ok(found.unit.includes(known), `${known} is found`)
})
