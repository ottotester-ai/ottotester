#!/usr/bin/env node
/**
 * check-stateid-discipline — enforce the "stateId is parsed in exactly
 * one place" invariant.
 *
 * The `parseStateId` primitive in
 * `apps/server/src/domain/testCases/stateId.ts` is the canonical
 * splitter for stateId strings. Any other file in the repo that
 * splits stateId strings ad hoc defeats the single-file-evolution
 * promise the design relies on: the future migration from the
 * single `entity:state` field to denormalized `stateEntity` +
 * `stateName` fields is a contained change here ONLY because
 * nothing else has to be swept.
 *
 * This script fails CI when any source file outside the primitive
 * module matches a `stateId.split` pattern. Local devs run it via
 * `pnpm check:stateid`.
 *
 * Removable only at step 4 of the documented migration (see the
 * module docstring on `stateId.ts`).
 */

import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')

const ALLOW_LIST = new Set([
  // The primitive module — the ONE place sanctioned to split.
  path.normalize('apps/server/src/domain/testCases/stateId.ts'),
])

const SCAN_ROOTS = ['apps', 'tools', 'packages']
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.next', 'coverage', '.turbo', '.git'])
const EXTS = new Set(['.ts', '.tsx', '.mts', '.cts'])

// The forbidden pattern. Catches ad-hoc splitting on any identifier
// ending in `stateId` or `StateId`, in all the shapes a JS developer
// would actually write:
//
//   stateId.split(...)
//   stateId?.split(...)
//   myStateId.split(...)
//   someStateId?.split(...)
//   theStateId.split(...)
//
// Pattern breakdown:
//   \b\w*[Ss]tateId  — word-boundary + zero-or-more word chars +
//                      `stateId` or `StateId` (covers both naming
//                      conventions: snake-camel and TitleCase)
//   \??              — optional-chaining variant
//   \.split          — the forbidden method
//   \s*\(            — followed by `(`, possibly with whitespace
//
// `parseStateId` is the sanctioned reader; call sites using it
// don't match this pattern (no `.split(`).
const PATTERN = /\b\w*[Ss]tateId\??\.split\s*\(/

const violations = []

async function walk(dir) {
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch (e) {
    if (e.code === 'ENOENT') return
    throw e
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      await walk(full)
      continue
    }
    const ext = path.extname(entry.name)
    if (!EXTS.has(ext)) continue
    const rel = path.normalize(path.relative(REPO_ROOT, full))
    if (ALLOW_LIST.has(rel)) continue
    const content = await fs.readFile(full, 'utf8')
    const lines = content.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      // Trim leading whitespace to also catch indented occurrences,
      // and ignore comments — the comment check is intentionally
      // shallow ("starts with //") because doc comments referring to
      // the pattern verbatim are common and shouldn't trip the gate.
      const trimmed = line.trimStart()
      if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue
      if (PATTERN.test(line)) {
        violations.push({ rel, line: i + 1, text: line.trim() })
      }
    }
  }
}

for (const root of SCAN_ROOTS) {
  await walk(path.join(REPO_ROOT, root))
}

if (violations.length > 0) {
  console.error(
    '\nstateId discipline violation — these locations split stateId strings outside the parseStateId primitive:\n',
  )
  for (const v of violations) {
    console.error(`  ${v.rel}:${v.line}`)
    console.error(`    ${v.text}`)
  }
  console.error(
    '\nUse parseStateId / formatStateId from @server/domain/testCases/stateId.js instead.\n',
  )
  process.exit(1)
}

console.log(
  'stateId discipline: OK (parseStateId is the sole splitter; no ad-hoc stateId.split outside the primitive).',
)
