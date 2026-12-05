#!/usr/bin/env node
/**
 * check-licenses: the one license check, and the notices it generates.
 *
 *   node scripts/check-licenses.mjs
 *       check every npm package of every workspace, development tools
 *       included, and fail on a copyleft or unreadable license
 *   node scripts/check-licenses.mjs notices <file>
 *       write the notices for what a build ships: every workspace's
 *       production packages and the root package's (the setup wizard), each
 *       with its own license and notice files, under the same check
 *
 * **The rule (AGENTS.md, ADR 0046).** No GPL, AGPL or LGPL package, in any
 * version or form, in any workspace. OttoTester is sold under the Business
 * Source License and under paid licenses, and copyleft code inside it
 * conflicts with both. Programs the images install outside npm, such as Git
 * or the test browsers, are outside the rule; the notices list them.
 *
 * **It fails closed.** A license passes only when every license it names is
 * on `ALLOWED`. A blocked one fails it, alone or inside an `OR` or `AND`. So
 * does anything else: a name not on either list, a field it can't read, a
 * package with no license, a `pnpm licenses` that fails or prints nothing
 * usable. Each needs a person to look. When the person finds the package is
 * fine, `license-overrides.json` records which license we use it under and
 * why. An override holds only while the package still reports the same
 * license text, so a package that changes its license is checked again.
 *
 * **Why the notices are generated, never committed.** The image build and
 * the docs build run `notices` against the packages they actually install,
 * so the file matches what that build ships, its processor's builds of
 * packages included. A committed copy would go stale on every dependency
 * update. Identical license texts are printed once, with every package that
 * carries them.
 *
 * Node built-ins only: the image build runs it before anything else.
 */

import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
/** The workspace root, which `pnpm licenses --recursive` must run from to
 * cover every workspace, wherever this script is started. */
const ROOT = path.resolve(HERE, '..')
const OVERRIDES_FILE = path.join(HERE, 'license-overrides.json')
const TEXTS_DIR = path.join(HERE, 'license-texts')

/** Licenses that pass by themselves. Each is permissive, or (MPL-2.0,
 * FSL) asks only that its notice ships, which the notices file does. */
export const ALLOWED = new Set([
  '0BSD', 'AFL-2.1', 'Apache-2.0', 'BlueOak-1.0.0', 'BSD-2-Clause', 'BSD-3-Clause',
  'CC-BY-4.0', 'CC0-1.0', 'FSL-1.1-Apache-2.0', 'FSL-1.1-MIT', 'ISC', 'MIT', 'MIT-0',
  'MPL-2.0', 'Python-2.0', 'Unlicense', 'Zlib',
])

/** GPL, AGPL and LGPL, in every version and spelling: `GPL-3.0`,
 * `LGPL-2.1-or-later`, `GPL-2.0+`, `AGPL-3.0-only`, a bare `GPL`. */
const BLOCKED = /^(?:A|L)?GPL(?:v?\d.*|-.*|\+)?$/i

/**
 * The license names in an SPDX-style expression, or null when it can't be
 * read. `(MIT OR Apache-2.0)` gives both; `Apache-2.0 WITH LLVM-exception`
 * gives `Apache-2.0`, since an exception only adds permission.
 */
export function licenseNames(expression) {
  if (typeof expression !== 'string') return null
  const inner = expression.trim().replace(/^\((.*)\)$/s, '$1').trim()
  if (!inner || /[()]/.test(inner)) return null
  const names = []
  for (const term of inner.split(/\s+(?:OR|AND)\s+/)) {
    const name = term.replace(/\s+WITH\s+[A-Za-z0-9.+-]+$/, '').trim()
    if (!/^[A-Za-z0-9.+-]+$/.test(name)) return null
    names.push(name)
  }
  return names
}

/**
 * Whether one package passes, as `{ ok, use?, problem? }`. `use` is the
 * license it ships under: its own, or the override's.
 */
export function judge(pkg, overrides) {
  const override = overrides[pkg.name]
  if (override) {
    if (override.reported === pkg.license) return { ok: true, use: override.use }
    return {
      ok: false,
      problem: `reports "${pkg.license}", but its reviewed override is for "${override.reported}". Review it again in scripts/license-overrides.json.`,
    }
  }
  const names = licenseNames(pkg.license)
  if (!names) return { ok: false, problem: `has a license the check can't read: "${pkg.license ?? ''}". Needs review.` }
  const blocked = names.filter(n => BLOCKED.test(n))
  if (blocked.length === names.length) return { ok: false, problem: `is under ${pkg.license}, which is copyleft and not allowed.` }
  if (blocked.length > 0) return { ok: false, problem: `is under ${pkg.license}, which includes ${blocked.join(', ')}. Needs a reviewed override naming the license we use.` }
  const unknown = names.filter(n => !ALLOWED.has(n))
  if (unknown.length > 0) return { ok: false, problem: `is under ${pkg.license}, and ${unknown.join(', ')} is not on the allowed list. Needs review.` }
  return { ok: true, use: pkg.license }
}

/**
 * The packages in `pnpm licenses list --json` output, one per name and
 * version. Throws on anything else: output that isn't that shape, or holds
 * no package at all, means the check can't vouch for anything.
 */
export function parseLicenseList(stdout) {
  let data
  try {
    data = JSON.parse(stdout)
  } catch {
    throw new Error('pnpm licenses printed something that is not JSON.')
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('pnpm licenses printed JSON of an unexpected shape.')
  const packages = []
  for (const [license, entries] of Object.entries(data)) {
    if (!Array.isArray(entries)) throw new Error(`pnpm licenses printed an unexpected entry for "${license}".`)
    for (const entry of entries) {
      const versions = entry?.versions
      const paths = entry?.paths
      if (typeof entry?.name !== 'string' || !Array.isArray(versions) || !Array.isArray(paths) || versions.length !== paths.length) {
        throw new Error(`pnpm licenses printed an entry the check can't read under "${license}".`)
      }
      versions.forEach((version, i) => {
        packages.push({ name: entry.name, version, path: paths[i], license: entry.license ?? license, author: entry.author })
      })
    }
  }
  if (packages.length === 0) throw new Error('pnpm licenses listed no packages.')
  return packages.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))
}

/** Every problem, one line each, sorted. */
export function problemsOf(packages, overrides) {
  const out = []
  for (const pkg of packages) {
    const verdict = judge(pkg, overrides)
    if (!verdict.ok) out.push(`${pkg.name}@${pkg.version} ${verdict.problem}`)
  }
  return out
}

/** Runs `pnpm licenses list` and returns its packages. */
export function listPackages({ prod, recursive = true }) {
  const args = ['licenses', 'list', ...(recursive ? ['--recursive'] : []), '--json', ...(prod ? ['--prod'] : [])]
  const run = spawnSync('pnpm', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  if (run.error || run.status !== 0) {
    throw new Error(`pnpm ${args.join(' ')} failed: ${run.error?.message ?? (run.stderr || '').trim().split('\n').pop() ?? `exit ${run.status}`}`)
  }
  return parseLicenseList(run.stdout)
}

export function readOverrides(file = OVERRIDES_FILE) {
  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  const packages = parsed?.packages
  if (!packages || typeof packages !== 'object') throw new Error(`${path.basename(file)} has no "packages".`)
  for (const [name, o] of Object.entries(packages)) {
    if (typeof o?.reported !== 'string' || typeof o?.use !== 'string' || typeof o?.reason !== 'string' || !o.reason.trim()) {
      throw new Error(`${path.basename(file)}: "${name}" needs "reported", "use" and a "reason".`)
    }
    const names = licenseNames(o.use)
    if (!names || names.some(n => !ALLOWED.has(n))) throw new Error(`${path.basename(file)}: "${name}" uses "${o.use}", which is not on the allowed list.`)
  }
  return packages
}

// ── Notices ──────────────────────────────────────────────────────────

const LICENSE_FILE = /^(?:licen[sc]es?|copying|notice)(?:[.-].*)?$/i

/** A package's own license and notice files, as `{ file, text }`. A
 * `LICENSE` folder (some packages keep one file per part) is read too. */
export function licenseFilesOf(dir) {
  const out = []
  const visit = (folder, prefix) => {
    for (const name of readdirSync(folder).sort()) {
      if (!LICENSE_FILE.test(name) && !prefix) continue
      const full = path.join(folder, name)
      const stat = statSync(full)
      if (stat.isDirectory()) {
        if (!prefix) visit(full, `${name}/`)
      } else if (stat.isFile()) {
        const text = readFileSync(full, 'utf8').replace(/\r\n?/g, '\n').trim()
        // An empty license file is no notice at all, so it fails like an
        // unreadable one rather than printing an empty section.
        if (!text) throw new Error(`${path.join(dir, prefix + name)} is empty, so its notice can't be shipped. Needs review.`)
        out.push({ file: prefix + name, text })
      }
    }
  }
  visit(dir, '')
  return out
}

function authorOf(pkg) {
  const a = pkg.author
  if (!a) return null
  return typeof a === 'string' ? a : a.name ?? null
}

/** Programs an image installs outside npm. Outside the package rule, and
 * listed so the notices cover everything the image holds. */
export const OTHER_PROGRAMS = `Programs installed outside npm
==============================

These are not npm packages, so the package rule doesn't cover them. Each
keeps its own license.

- Node.js, from the official node image the app image is built on. Its
  license, with those of the parts it includes, is /usr/local/LICENSE.
- Debian packages, including Git and the system libraries the test
  browsers need. Each one's license is in
  /usr/share/doc/<package>/copyright.
- The test browsers, as built and downloaded by Playwright into
  /root/.cache/ms-playwright: Chromium (BSD-3-Clause, with the licenses
  of its parts listed at chrome://credits), Firefox (MPL-2.0), WebKit
  (LGPL-2.1 and BSD-2-Clause) and FFmpeg (LGPL-2.1). Each is a separate
  program the app starts; none is part of OttoTester's code.
`

/**
 * The notices text for a list of packages that each carry `files` (from
 * `licenseFilesOf`). Packages whose texts are identical share one copy.
 * A package with no license file gets the standard text of its license
 * from `scripts/license-texts/`, and its author as the copyright holder.
 */
export function buildNotices(packages, standardTexts) {
  const groups = new Map()
  const add = (key, text, label) => {
    if (!groups.has(key)) groups.set(key, { text, labels: [] })
    groups.get(key).labels.push(label)
  }
  for (const pkg of packages) {
    const by = authorOf(pkg)
    const label = `${pkg.name}@${pkg.version} (${pkg.use})${pkg.files.length === 0 && by ? `, copyright ${by}` : ''}`
    if (pkg.files.length > 0) {
      add(pkg.files.map(f => f.text).join('\n\n----\n\n'), pkg.files.map(f => f.text).join('\n\n----\n\n'), label)
    } else {
      const names = licenseNames(pkg.use) ?? []
      const text = names.map(n => standardTexts[n]).filter(Boolean).join('\n\n----\n\n')
      if (!text) throw new Error(`${pkg.name}@${pkg.version} has no license file, and there is no standard ${pkg.use} text in scripts/license-texts/.`)
      add(`standard:${pkg.use}`, `This package ships no license file. The standard ${pkg.use} text follows.\n\n${text}`, label)
    }
  }
  const sections = [...groups.values()]
    .sort((a, b) => a.labels[0].localeCompare(b.labels[0]))
    .map(g => `${'='.repeat(72)}\n${g.labels.join('\n')}\n${'-'.repeat(72)}\n\n${g.text}\n`)
  return [
    'Third-party software in OttoTester',
    '==================================',
    '',
    'OttoTester includes the npm packages below. Each is listed with its',
    'version and the license we use it under, followed by the license and',
    'notice files it ships. Packages with identical files share one copy.',
    '',
    `${packages.length} packages. Generated by scripts/check-licenses.mjs from`,
    'the packages installed in this build.',
    '',
    OTHER_PROGRAMS,
    ...sections,
  ].join('\n')
}

export function readStandardTexts(dir = TEXTS_DIR) {
  const out = {}
  for (const name of readdirSync(dir)) {
    if (name.endsWith('.txt')) out[name.slice(0, -4)] = readFileSync(path.join(dir, name), 'utf8').trim()
  }
  return out
}

/** One entry per name and version, sorted, from several lists. */
export function unionOf(...lists) {
  const byKey = new Map()
  for (const pkg of lists.flat()) byKey.set(`${pkg.name}@${pkg.version}`, pkg)
  return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))
}

/**
 * The notices for what a build ships: every workspace's production
 * packages, plus all of the root package's, development ones included,
 * because the image's setup wizard runs from the root install (Ink, React,
 * tsx). Builds for one processor or system are included, since each build
 * generates its own file for what it installed. Throws, naming every
 * package, when any fails the check or has an empty license file.
 */
export function noticesForInstalled() {
  const overrides = readOverrides()
  const packages = unionOf(listPackages({ prod: true }), listPackages({ prod: false, recursive: false }))
  const problems = problemsOf(packages, overrides)
  if (problems.length > 0) throw new Error(`License check failed:\n${problems.map(p => `  ${p}`).join('\n')}`)
  const shipped = packages
    .map(pkg => ({ ...pkg, use: judge(pkg, overrides).use, files: licenseFilesOf(pkg.path) }))
  return buildNotices(shipped, readStandardTexts())
}

function main(argv) {
  const [command, file] = argv
  if (command === 'notices') {
    if (!file) throw new Error('Usage: node scripts/check-licenses.mjs notices <file>')
    const text = noticesForInstalled()
    writeFileSync(file, text)
    console.log(`Wrote the notices to ${file}.`)
    return
  }
  if (command) throw new Error(`Unknown command "${command}".`)
  const packages = listPackages({ prod: false })
  const problems = problemsOf(packages, readOverrides())
  if (problems.length > 0) {
    console.error(`License check failed for ${problems.length} package(s):`)
    for (const p of problems) console.error(`  ${p}`)
    process.exit(1)
  }
  console.log(`License check passed for ${packages.length} packages.`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2))
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
}
