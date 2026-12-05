/**
 * Generates docs/PERMISSIONS.md from the two permission matrices in
 * src/index.ts: the organization tier (`PERMISSIONS`) and the workspace
 * tier (`WORKSPACE_PERMISSIONS`).
 *
 * Run as `pnpm --filter @ottotester/permissions docs`. CI runs
 * `docs:check`, which regenerates and fails on any diff, so the doc cannot
 * drift from the matrices.
 *
 * Two parts. The roles and the two tables are generated. The prose that
 * explains rules the matrix can't hold (identity-aware constraints,
 * threat-surface notes, links) is written by hand in the doc itself,
 * between the hand-written markers, and the generator copies it back
 * unchanged. Keeping that prose in this template instead would lose any
 * edit made to the doc on the next run, and the CI check would then fail
 * on what looked like a correct edit. Encoding those rules inside the
 * matrix would inflate its shape for little gain (see ADR 0001).
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import {
  PERMISSIONS,
  ALL_ROLES,
  WORKSPACE_PERMISSIONS,
  ALL_WORKSPACE_ROLES,
} from '../src/index.js'

export const HAND_WRITTEN_START = '<!-- hand-written:start -->'
export const HAND_WRITTEN_END = '<!-- hand-written:end -->'

type Matrix = Record<string, Record<string, ReadonlyArray<string>>>

/** One line per role. A role the source defines with no line here fails
 * the generator, so a new role can't reach the doc undescribed. */
const ORG_ROLE_DESCRIPTIONS: Record<string, string> = {
  owner:
    'full control of the organization: billing, transferring ownership and deleting it. Also acts as an admin in every workspace of the organization, and each such access is audited.',
  admin:
    'manages members, teams and workspaces, but not billing. Has no access inside a workspace until granted a workspace role there.',
  billing: 'payment, invoices and plan changes only. Cannot manage members or workspaces.',
  member: 'the floor. Can be granted into workspaces and teams, and can create workspaces.',
}

const WORKSPACE_ROLE_DESCRIPTIONS: Record<string, string> = {
  admin: 'workspace settings and members, plus everything a tester can do.',
  tester: 'writes, edits, deletes and runs tests. Cannot change workspace settings or members.',
  reviewer: 'read-only. Credential secrets are hidden from this role.',
}

function capitalize(word: string): string {
  return word[0].toUpperCase() + word.slice(1)
}

/**
 * The cell for one role on one resource. Known verbs fold into letters:
 * `read`/`list` as R, `create`/`invite`/`grant` as C, `update`/
 * `changeRole`/`rename` as U, `delete`/`remove`/`revoke`/`leave` as D, and
 * `write` as C, U and D. Any other action appears by name in parentheses.
 * Exported for its test.
 */
export function cellFor(actions: Record<string, ReadonlyArray<string>>, role: string): string {
  const letters = new Set<string>()
  const custom: string[] = []

  for (const [action, allowed] of Object.entries(actions)) {
    if (!allowed.includes(role)) continue
    switch (action) {
      case 'read':
      case 'list':
        letters.add('R')
        break
      case 'create':
      case 'invite':
      case 'grant':
        letters.add('C')
        break
      case 'update':
      case 'changeRole':
      case 'rename':
        letters.add('U')
        break
      case 'delete':
      case 'remove':
      case 'revoke':
      case 'leave':
        letters.add('D')
        break
      case 'write':
        letters.add('C')
        letters.add('U')
        letters.add('D')
        break
      default:
        custom.push(action)
    }
  }

  if (letters.size === 0 && custom.length === 0) return '–'
  const main = ['C', 'R', 'U', 'D'].filter(l => letters.has(l)).join('')
  const tail = custom.length > 0 ? ` (${custom.join(', ')})` : ''
  return main + tail || '–'
}

/** A table of every resource in `matrix`, in source order, with one
 * column per role. Exported for its test. */
export function buildTable(matrix: Matrix, roles: ReadonlyArray<string>): string {
  const header = `| Object \\ Role | ${roles.map(capitalize).join(' | ')} |`
  const sep = `|---|${roles.map(() => '---').join('|')}|`
  const rows = Object.keys(matrix).map(resource => {
    const cells = roles.map(role => cellFor(matrix[resource], role))
    return `| **${resource}** | ${cells.join(' | ')} |`
  })
  return [header, sep, ...rows].join('\n')
}

/** One bullet per role. Throws when a role has no description. Exported
 * for its test. */
export function describeRoles(roles: ReadonlyArray<string>, descriptions: Record<string, string>): string {
  return roles
    .map(role => {
      const line = descriptions[role]
      if (!line) {
        throw new Error(`[permissions docs] The role "${role}" has no description. Add one to generate-docs.ts.`)
      }
      return `- **${capitalize(role)}**: ${line}`
    })
    .join('\n')
}

/**
 * The hand-written part of the doc, markers included. Throws, so nothing
 * is written, when the markers are missing, repeated or in the wrong
 * order: rebuilding around damaged markers could erase the prose they
 * protect. Exported for its test.
 */
export function handWrittenPart(doc: string): string {
  const starts = doc.split(HAND_WRITTEN_START).length - 1
  const ends = doc.split(HAND_WRITTEN_END).length - 1
  if (starts !== 1 || ends !== 1) {
    throw new Error(
      `[permissions docs] docs/PERMISSIONS.md needs exactly one ${HAND_WRITTEN_START} and one ${HAND_WRITTEN_END}; ` +
        `found ${starts} and ${ends}. Fix the markers, then run the generator again.`,
    )
  }
  const start = doc.indexOf(HAND_WRITTEN_START)
  const end = doc.indexOf(HAND_WRITTEN_END)
  if (end < start) {
    throw new Error(
      `[permissions docs] In docs/PERMISSIONS.md, ${HAND_WRITTEN_END} comes before ${HAND_WRITTEN_START}. Fix the markers, then run the generator again.`,
    )
  }
  return doc.slice(start, end + HAND_WRITTEN_END.length)
}

/** The whole doc: the generated part, then the existing hand-written part
 * copied back as it was. Pure. Exported for its test. */
export function renderPermissionsDoc(existingDoc: string): string {
  const handWritten = handWrittenPart(existingDoc)
  return `# Permissions matrix

> **Generated from \`packages/permissions/src/index.ts\`, except the part between the hand-written markers. Re-run \`pnpm --filter @ottotester/permissions docs\` after changing the matrix. CI fails if this file is out of sync.**

The single source of truth for "what can each role do" lives in \`packages/permissions/src/index.ts\`. The server's route checks and the frontend read the same matrices, so what the screen offers and what the API allows cannot drift.

Roles come in two tiers. An organization role governs the organization: its members, teams, workspaces and billing. A workspace role governs the work inside one workspace: its apps, tests, runs and credentials. A person holds one organization role, and a workspace role in each workspace they are granted into.

## Roles

### Organization roles

${describeRoles(ALL_ROLES, ORG_ROLE_DESCRIPTIONS)}

### Workspace roles

${describeRoles(ALL_WORKSPACE_ROLES, WORKSPACE_ROLE_DESCRIPTIONS)}

## Matrices

Legend: \`C\`=Create, \`R\`=Read, \`U\`=Update, \`D\`=Delete, \`–\`=no access. Other actions appear by name in parentheses.

### Organization

${buildTable(PERMISSIONS, ALL_ROLES)}

### Workspace

An organization owner acts as a workspace admin in every workspace of the organization.

${buildTable(WORKSPACE_PERMISSIONS, ALL_WORKSPACE_ROLES)}

${handWritten}
`
}

function main(): void {
  const __dirname = dirname(fileURLToPath(import.meta.url))
  const outPath = join(__dirname, '..', '..', '..', 'docs', 'PERMISSIONS.md')
  const next = renderPermissionsDoc(readFileSync(outPath, 'utf8'))
  writeFileSync(outPath, next)
  console.log(`Wrote ${outPath}`)
}

// Runs only when called as a script, so the test can import the functions.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
