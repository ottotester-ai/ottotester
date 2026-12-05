/**
 * The engine does not name the tool that calls it.
 *
 * **What this enforces.** No file the engine or the app ships may name the
 * model bake-off. Not in code, not in a string, not in a comment.
 *
 * **Why comments count, when they usually would not.** The operator token
 * is not bake-off machinery. It is headless run launching with model
 * overrides plus a results read, and the harness is one caller. Fifty-odd
 * comments describing it as "the two bake-off routes" taught every reader
 * the narrower model, which is how a general capability quietly becomes
 * single-purpose. And once the harness moves to its own repository, each
 * of those sentences points at something that is not here.
 *
 * **Why the frontend is in scope too.** Six of the references were strings
 * a superadmin read on the Operator Tokens screen — "Runs the model
 * bake-off · nothing else". An admin screen describing our internal tool
 * is the loudest possible form of the engine knowing it exists, and it is
 * meaningless to anyone who does not work here.
 *
 * Binary assets are skipped by content, not by extension.
 *
 * **What is deliberately NOT covered.** `packages/bakeoff-cli` IS the
 * bake-off and may say so. `docs/` is a record: ADR 0028 was written in
 * June and says "the two bake-off routes" because that is what was decided
 * then. It carries an amendment pointing here rather than a rewrite,
 * because editing a dated decision misreports it.
 */
import { describe, it, expect } from 'vitest'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'

/** Up out of `apps/server/src/infrastructure/auth/__tests__` to the repo. */
const REPO_ROOT = path.resolve(import.meta.dirname, '../../../../../..')

/** The trees that must not name the consumer. */
const GUARDED = ['apps/server/src', 'apps/frontend/src', 'packages/shared-types/src']

/**
 * Files allowed to name it, and why.
 *
 * Empty, and that is the criterion rather than an oversight. Unlike the
 * supplier-name guard, there is no legitimate reason for anything in these
 * trees to name the harness — the harness's own package is not in them. An
 * entry here would need the same kind of argument that guard's entries
 * carry.
 */
const ALLOWED: ReadonlyArray<{ file: string; because: string }> = []

/** Both spellings, either casing, plus the hyphenless compound. */
const PATTERN = /bake-?off/i

function isAllowed(file: string): boolean {
  return ALLOWED.some(a => (a.file.endsWith('/') ? file.startsWith(a.file) : file === a.file))
}

/**
 * Every file under a guarded tree, whatever its extension.
 *
 * NOT filtered to `.ts` / `.tsx`. The claim above is that nothing the
 * engine or the app ships names the harness, and these trees also hold
 * stylesheets — a name could come back in a CSS comment and an
 * extension-filtered guard would pass. Binary
 * files are skipped by looking for a null byte rather than by listing
 * extensions, so a newly added asset type needs no maintenance here.
 *
 * A directory that cannot be read THROWS rather than returning nothing.
 * With an empty allowlist, a wrong path would otherwise make the whole
 * guard empty and it would pass loudly while scanning zero files.
 */
async function everySourceFile(dir: string): Promise<string[]> {
  const out: string[] = []
  const entries = await readdir(path.join(REPO_ROOT, dir), { withFileTypes: true })
  for (const entry of entries) {
    const rel = `${dir}/${entry.name}`
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue
      out.push(...(await everySourceFile(rel)))
    } else {
      out.push(rel.split(path.sep).join('/'))
    }
  }
  return out
}

/** The file's text, or null when it is binary. */
async function readTextOrNull(file: string): Promise<string | null> {
  const buf = await readFile(path.join(REPO_ROOT, file))
  if (buf.includes(0)) return null
  return buf.toString('utf8')
}

describe('the engine does not name the tool that calls it', () => {
  it('has no reference in code, strings, or comments', async () => {
    const offenders: string[] = []

    for (const tree of GUARDED) {
      for (const file of await everySourceFile(tree)) {
        if (isAllowed(file)) continue
        if (file.endsWith('consumerNameGuard.test.ts')) continue
        const src = await readTextOrNull(file)
        if (src === null) continue
        const hits = src
          .split('\n')
          .map((line, i) => (PATTERN.test(line) ? `${i + 1}: ${line.trim()}` : null))
          .filter((l): l is string => l !== null)
        if (hits.length > 0) offenders.push(`${file}\n    ${hits.slice(0, 3).join('\n    ')}`)
      }
    }

    expect(
      offenders,
      'Describe the capability, not the tool that uses it. The operator routes '
      + 'launch runs and read results; who calls them is not their name.\n\n'
      + offenders.join('\n'),
    ).toEqual([])
  })

  it('is banned in a file name too', async () => {
    const offenders: string[] = []
    for (const tree of GUARDED) {
      for (const file of await everySourceFile(tree)) {
        if (isAllowed(file)) continue
        if (file.endsWith('consumerNameGuard.test.ts')) continue
        if (PATTERN.test(path.basename(file))) offenders.push(file)
      }
    }
    expect(offenders).toEqual([])
  })

  it('rejects a planted name rather than passing because it found nothing', () => {
    // Without this the guard could pass by never matching, which is how a
    // check like this rots into decoration. All four spellings, because the
    // codebase used every one of them.
    const planted = [
      '// the two bake-off routes',
      'const BAKEOFF_TOKEN = 1',
      "name: 'bakeoff-ci'",
      'type BakeOffAgent = string',
    ]

    for (const line of planted) {
      expect(PATTERN.test(line), line).toBe(true)
    }
  })

  it('leaves the harness and the docs alone', () => {
    // Both are outside GUARDED, and deliberately: the CLI package IS the
    // bake-off, and an ADR is a dated record of what was decided.
    expect(GUARDED.some(t => t.startsWith('packages/bakeoff-cli'))).toBe(false)
    expect(GUARDED.some(t => t.startsWith('docs'))).toBe(false)
  })

  it('scans more than TypeScript, and scans something at all', async () => {
    // Two ways this guard could pass while checking nothing: an extension
    // filter that misses a stylesheet, or a wrong root that finds no files.
    const files = (await Promise.all(GUARDED.map(t => everySourceFile(t)))).flat()

    expect(files.length, 'the guard scanned no files').toBeGreaterThan(100)
    expect(files.some(f => f.endsWith('.css')), 'stylesheets are in scope').toBe(true)
  })

  it('throws rather than passing when a guarded tree is unreadable', async () => {
    // The failure mode an empty allowlist makes dangerous: a wrong path
    // scanning zero files reads exactly like a clean codebase.
    await expect(everySourceFile('apps/server/src/does-not-exist')).rejects.toThrow()
  })

  it('gives every allowlist entry a reason', () => {
    // The list is empty today. If it ever is not, each entry argues itself.
    for (const entry of ALLOWED) {
      expect(entry.because.length, entry.file).toBeGreaterThan(40)
    }
  })
})
