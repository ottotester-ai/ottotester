/**
 * Who may read or write an organization's OttoCloud credential.
 *
 * **The hole this closes.** `upsertAccountKeyByOrgId(orgId, key)` takes an
 * organization id and trusts it completely. That is safe today only because
 * the one route calling it is behind the superadmin gate, where pointing any
 * organization at any account is a legitimate thing to do. The authorization
 * lives in the mount, not in the query. Put the same function behind a
 * customer-facing route and any signed-in person could redirect a stranger's
 * billing to an account they control.
 *
 * **Why a test and not a comment.** A comment saying "only call this from a
 * gated route" is the same artifact that failed for `MODEL_API_KEY_<SUPPLIER>`
 * in the settings generator this repo once had: true, well-reasoned, and unable to stop the
 * next person. The comment above `SENSITIVE_PATTERNS` recorded that a leak had
 * happened and a second one happened anyway. Only something that fails can
 * stop it.
 *
 * **Why a guard on these two rather than a rule for every repository.** Every
 * repository function in this codebase takes an owner id and trusts its
 * caller, so the general problem is real and is not this slice's to solve.
 * What is this slice's is the surface it just added, and that surface hands
 * out the ability to redirect somebody's money. When a general rule arrives,
 * this folds into it.
 *
 * Modeled on `noDirectBillingImports.test.ts`, which does the same job for
 * the port itself.
 */
import { describe, it, expect } from 'vitest'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import ts from 'typescript'

const ROOT = path.resolve(import.meta.dirname, '../../../..')

/** The two functions that read or write the credential. */
const GUARDED = ['findAccountKeyByOrgId', 'upsertAccountKeyByOrgId']

/**
 * Files allowed to call them, and why each may.
 *
 * Both reasons are about a trust boundary the file itself establishes, not
 * about who happens to mount it.
 */
const ALLOWED: ReadonlyArray<{ file: string; because: string }> = [
  {
    file: 'src/routes/admin/orgAccounts.ts',
    because:
      'Mounts requireSession + requireSuperadmin inside the router file, so the gate '
      + 'cannot be lost by changing where the router is mounted. A superadmin may point '
      + 'any organization at any account.',
  },
  {
    file: 'src/application/entitlement/accountResolver.ts',
    because:
      'Reads the key to authenticate one outbound call. Takes the org id from the '
      + 'entitlement port, which received it from an already-authorized caller, and '
      + 'never from a request.',
  },
  {
    file: 'src/domain/orgs/settings/orgSettingsRepository.ts',
    because: 'Defines them.',
  },
]

async function everyTsFile(dir: string): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await everyTsFile(full)))
    else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(full)
  }
  return out
}

/** Every identifier this file imports, by name. Parsed rather than matched
 * with a regular expression, so a mention inside a comment or a string is
 * not a call. */
function importedNames(source: string, file: string): Set<string> {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const names = new Set<string>()
  for (const statement of parsed.statements) {
    if (!ts.isImportDeclaration(statement) || !statement.importClause) continue
    const bindings = statement.importClause.namedBindings
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) names.add(element.name.text)
    }
    // `import * as repo from '…'` reaches everything the module exports, so
    // the import alone proves nothing. Most files importing this repository
    // namespace-style call plan or budget functions and never touch these
    // two. Look for an actual `alias.name` use, or the guard fails ten
    // innocent files and gets deleted.
    if (bindings && ts.isNamespaceImport(bindings)) {
      const spec = statement.moduleSpecifier
      if (ts.isStringLiteral(spec) && spec.text.includes('orgSettingsRepository')) {
        const alias = bindings.name.text
        for (const guarded of GUARDED) {
          // `String.raw` so `\b` reaches the regex as a word boundary. In a
          // plain template literal it is the backspace escape, which matches
          // nothing and would leave this branch detecting no namespace call
          // at all while every test still passed.
          if (new RegExp(String.raw`\b${alias}\.${guarded}\b`).test(source)) names.add(guarded)
        }
      }
    }
  }
  return names
}

describe('the account credential has two doors, both gated', () => {
  it('nothing outside the allowed files reads or writes an account key', async () => {
    const allowed = new Set(ALLOWED.map(a => a.file))
    const offenders: string[] = []

    for (const file of await everyTsFile(path.join(ROOT, 'src'))) {
      const rel = path.relative(ROOT, file).replace(/\\/g, '/')
      if (allowed.has(rel) || rel.includes('__tests__')) continue
      const names = importedNames(await readFile(file, 'utf8'), file)
      const used = GUARDED.filter(g => names.has(g))
      if (used.length > 0) offenders.push(`${rel} → ${used.join(', ')}`)
    }

    expect(
      offenders,
      'These take an organization id and trust it. Reachable from a request without a '
      + 'superadmin gate, they let one customer redirect another customer\'s billing. '
      + 'Add the caller here with the boundary that makes it safe, or route through '
      + 'something that already has one.\n\n' + offenders.join('\n'),
    ).toEqual([])
  })

  it('the allowed files are real, so the list cannot rot into fiction', async () => {
    // A list naming a moved or deleted file silently permits nothing and
    // looks like it permits something.
    for (const { file } of ALLOWED) {
      await expect(readFile(path.join(ROOT, file), 'utf8'), file).resolves.toBeTruthy()
    }
  })

  it('would catch a caller that reached around the gate', () => {
    // Pins the detection against the shape it is actually for: a route that
    // takes an org id from a request and writes a key with it.
    const planted = "import { upsertAccountKeyByOrgId } from '@server/domain/orgs/settings/orgSettingsRepository.js'"

    expect(importedNames(planted, 'planted.ts').has('upsertAccountKeyByOrgId')).toBe(true)
  })

  it('scanned something at all', async () => {
    const files = await everyTsFile(path.join(ROOT, 'src'))

    expect(files.length).toBeGreaterThan(300)
  })
})
