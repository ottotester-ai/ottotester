#!/usr/bin/env node
/**
 * ci-affected-jobs: decide which CI jobs a pull request's changes can affect.
 *
 * CI's first job lists the pull request's changed files and pipes them in,
 * one per line, each as `<path>` or `<path>\t<previous path>` for a rename.
 * Both names count. This prints `name=value` lines for $GITHUB_OUTPUT:
 *
 *   typecheck=true|false
 *   server=true|false        the four server shards
 *   frontend=true|false      the two frontend shards
 *   server_tests_reading_outside=<paths>
 *                            server unit tests that read files outside the
 *                            server, to run on their own when something
 *                            outside the server changed and the server
 *                            shards don't run (space-separated, relative to
 *                            apps/server, as vitest takes them there)
 *
 * "Other package + script tests" always runs: it takes about two minutes,
 * and its script tests read server files, `.env.example` and the compose
 * files, so no narrower rule is safe for it.
 *
 * How the jobs are picked:
 *   1. Any package.json, anything under packages/, tools/ or .github/ (bar
 *      the issue templates), or any path outside the areas below runs every
 *      job: the lockfile, files at the repository root, and anything added
 *      later that nobody listed. This is checked first and wins over
 *      everything else, so even a README under packages/ runs every job.
 *   2. Otherwise each path's area adds its jobs, and the union runs.
 *   3. A change outside the server runs the server tests that read outside
 *      the server, even when the server shards don't run. If one of them is
 *      an integration test, which needs the database the shards start, the
 *      server shards run.
 *
 * The areas are narrow on purpose. Skipping a job that should have run hides
 * a failure until some later pull request, which is far worse than running
 * one that didn't need to.
 *
 * Usage:
 *   node scripts/ci-affected-jobs.mjs --expect <n> < changed.txt
 *     <n> is the changed-file count GitHub reports for the pull request.
 *     Fewer lines than that means the list was cut short (GitHub stops at
 *     3000 files), and every job runs.
 *   node scripts/ci-affected-jobs.mjs --all
 *     Every job runs. CI uses this when the list can't be read at all.
 *
 * Zero dependencies, so CI runs it before installing anything.
 */
import { readFileSync, readdirSync } from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/**
 * The areas a change may be limited to, and the jobs each one needs, tried
 * in order. An app's own Markdown belongs to its app, so documentation is
 * last: Markdown elsewhere, `docs/` and the issue templates, which no build
 * reads, run only the always-on job.
 */
export const AREAS = [
  { name: 'server', test: f => f.startsWith('apps/server/'), jobs: ['typecheck', 'server'] },
  { name: 'frontend', test: f => f.startsWith('apps/frontend/'), jobs: ['typecheck', 'frontend'] },
  { name: 'docs site', test: f => f.startsWith('apps/docs/'), jobs: ['typecheck'] },
  { name: 'website', test: f => f.startsWith('apps/website/'), jobs: ['typecheck'] },
  { name: 'scripts', test: f => f.startsWith('scripts/'), jobs: [] },
  {
    name: 'documentation',
    test: f => f.endsWith('.md') || f.startsWith('docs/') || f.startsWith('.github/ISSUE_TEMPLATE/'),
    jobs: [],
  },
]

/**
 * Why a path runs every job before any area is tried, or null. Shared
 * packages and tools are read by both apps, and the workflows decide how
 * everything runs.
 */
function runsEverything(file) {
  if (path.posix.basename(file) === 'package.json') return `${file} can change any package's dependencies`
  if (file.startsWith('packages/')) return `${file} is in a package both apps use`
  if (file.startsWith('tools/')) return `${file} is in a tool the tests use`
  if (file.startsWith('.github/') && !file.startsWith('.github/ISSUE_TEMPLATE/')) return `${file} changes how CI runs`
  return null
}

/**
 * The shape a test path must have to be handed to the shell. The names come
 * from the pull request's own files, so a name with anything else in it is
 * not trusted: that test counts as one that needs the server shards.
 */
const SAFE_TEST_PATH = /^src\/[A-Za-z0-9._/-]+\.test\.ts$/

const JOBS = ['typecheck', 'server', 'frontend']
const EVERY_JOB = { typecheck: true, server: true, frontend: true }

/**
 * Which jobs a set of changed paths needs, and whether the server tests that
 * read outside the server must run on their own.
 */
export function affectedJobs(files, { outsideReadByIntegrationTests = false } = {}) {
  const everything = reason => ({ ...EVERY_JOB, runOutsideReaders: false, reason })
  const changed = files.filter(Boolean)
  if (changed.length === 0) return everything('no changed file to go on')
  const need = new Set()
  let outsideServer = false
  for (const file of changed) {
    const why = runsEverything(file)
    if (why) return everything(why)
  }
  for (const file of changed) {
    const area = AREAS.find(a => a.test(file))
    if (!area) return everything(`${file} is outside the areas CI can narrow to`)
    for (const job of area.jobs) need.add(job)
    if (area.name !== 'server') outsideServer = true
  }
  if (outsideServer && outsideReadByIntegrationTests) need.add('server')
  const jobs = Object.fromEntries(JOBS.map(j => [j, need.has(j)]))
  return { ...jobs, runOutsideReaders: outsideServer && !jobs.server, reason: 'only known areas changed' }
}

/** The most `..` steps in one path written in a source file. */
function deepestClimb(source) {
  let most = 0
  // A path string: '../../../../../..' or '../../apps/frontend/x.ts'.
  for (const m of source.matchAll(/(?:\.\.[\\/]){1,}\.{0,2}/g)) {
    most = Math.max(most, (m[0].match(/\.\./g) ?? []).length)
  }
  // Path arguments: path.join(here, '..', '..', '..').
  for (const m of source.matchAll(/(?:['"]\.\.['"]\s*,\s*)+(?:['"]\.\.['"])?/g)) {
    most = Math.max(most, (m[0].match(/\.\./g) ?? []).length)
  }
  return most
}

/**
 * Server test files that read files outside apps/server: a path in them
 * climbs more folders than the test sits below apps/server, or names
 * apps/frontend. A path in a comment counts too; running one extra test is
 * cheap, and missing one would hide a failure. Not caught: a path built
 * from `process.cwd()`, which no test uses to read outside the server today.
 * `integration` holds the ones that need the server shards: integration
 * tests, and any whose name isn't safe to hand to the shell.
 */
export function serverTestsReadingOutside(root = REPO_ROOT) {
  const serverRoot = path.join(root, 'apps', 'server')
  const unit = []
  const integration = []
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) { walk(full); continue }
      if (!entry.name.endsWith('.test.ts')) continue
      const depth = path.relative(serverRoot, dir).split(path.sep).length
      const source = readFileSync(full, 'utf8')
      if (deepestClimb(source) <= depth && !/apps\/frontend\b/.test(source)) continue
      const rel = path.relative(serverRoot, full).split(path.sep).join('/')
      // An integration test, or a name not safe to hand to the shell, needs
      // the server shards rather than a run on its own.
      ;(entry.name.endsWith('.integration.test.ts') || !SAFE_TEST_PATH.test(rel) ? integration : unit).push(rel)
    }
  }
  walk(path.join(serverRoot, 'src'))
  return { unit: unit.sort(), integration: integration.sort() }
}

/** One input line: a path, or a path and the path it was renamed from. */
export function parseChangedFiles(text) {
  const lines = text.split(/\r?\n/).filter(l => l.trim() !== '')
  const files = lines.flatMap(l => l.split('\t').map(s => s.trim()).filter(Boolean))
  return { count: lines.length, files }
}

function output(jobs, readers) {
  const lines = JOBS.map(j => `${j}=${jobs[j]}`)
  lines.push(`server_tests_reading_outside=${jobs.runOutsideReaders ? readers.unit.join(' ') : ''}`)
  return lines.join('\n')
}

function main(argv) {
  const readers = serverTestsReadingOutside()
  let jobs
  if (argv.includes('--all')) {
    jobs = { ...EVERY_JOB, runOutsideReaders: false, reason: 'the changed files could not be read' }
  } else {
    const at = argv.indexOf('--expect')
    const expected = at === -1 ? NaN : Number(argv[at + 1])
    const { count, files } = parseChangedFiles(readFileSync(0, 'utf8'))
    jobs = !Number.isInteger(expected) || count < expected
      ? { ...EVERY_JOB, runOutsideReaders: false, reason: `listed ${count} of ${Number.isInteger(expected) ? expected : 'an unknown number of'} changed files` }
      : affectedJobs(files, { outsideReadByIntegrationTests: readers.integration.length > 0 })
  }
  const running = JOBS.filter(j => jobs[j])
  console.error(`Jobs to run (${jobs.reason}): ${running.join(', ') || 'no test matrix'}, plus "Other package + script tests"${jobs.runOutsideReaders ? ' with the server tests that read outside the server' : ''}.`)
  console.log(output(jobs, readers))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
}
