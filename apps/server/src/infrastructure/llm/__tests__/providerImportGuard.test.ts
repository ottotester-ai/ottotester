/**
 * One import seam for provider SDKs.
 *
 * A source-level check, which is unusual and deliberate. The rule this
 * guards is structural: exactly one file may reach for a supplier's SDK,
 * so that pointing the engine at a different supplier is an entry in a
 * table rather than an edit in six places. Nothing about that rule is
 * observable at runtime. A second file importing `@ai-sdk/anthropic`
 * compiles, passes every test, and quietly reintroduces the problem the
 * meta exists to remove.
 *
 * **Tests are covered too.** Six of them mocked the SDK constructors
 * before this slice, all for one reason: to stop `resolveModel` building a
 * real client. With one factory they mock that instead. A test still
 * reaching for the SDK is pinned to whichever package the factory happens
 * to use today, which is exactly the coupling being removed, so the guard
 * would be half a rule if it stopped at production code.
 *
 * When this fails, the fix is almost never to add an exception. It is to
 * ask the factory for a client, or in a test, to mock the factory.
 */
import { describe, it, expect } from 'vitest'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'

/** The one file allowed to import a provider SDK. */
const FACTORY = 'src/infrastructure/llm/modelClients.ts'

/** And its own test, which has to mock what the factory imports in order
 * to test the factory. Two entries, not one, because a test of a seam has
 * to reach the seam. Nothing else belongs on this list: if a new file
 * seems to need it, it wants a client from the factory instead. */
const ALLOWED = new Set([
  FACTORY,
  'src/infrastructure/llm/__tests__/modelClients.test.ts',
  // This file, which has to spell the package names out to look for them.
  'src/infrastructure/llm/__tests__/providerImportGuard.test.ts',
])

/** Package prefixes that ARE a provider SDK. `ai` itself is not one: it is
 * the vendor-neutral core, and `generateText` / `embed` / `embedMany` are
 * supposed to be called from wherever the work happens. */
const PROVIDER_PACKAGES = ['@ai-sdk/', '@openrouter/']

/** Packages under those prefixes that are NOT a supplier's SDK.
 * `@ai-sdk/otel` is the AI SDK's tracing bridge, registered once where
 * tracing starts; it builds no client and names no supplier. */
const NOT_PROVIDER_PACKAGES = ['@ai-sdk/otel']

const ROOT = path.resolve(import.meta.dirname, '../../../..')

/** Every `.ts` file under `src`, tests included. */
async function everySourceFile(dir = 'src'): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue
      out.push(...(await everySourceFile(rel)))
    } else if (entry.name.endsWith('.ts')) {
      // `split`/`join` rather than a regex: the separator is a backslash
      // on Windows and escaping one here is a foot-gun.
      out.push(rel.split(path.sep).join('/'))
    }
  }
  return out
}

describe('provider SDK imports', () => {
  it('appear in exactly one file', async () => {
    const offenders: string[] = []
    for (const file of await everySourceFile()) {
      if (ALLOWED.has(file)) continue
      let src = await readFile(path.join(ROOT, file), 'utf8')
      for (const other of NOT_PROVIDER_PACKAGES) src = src.split(`'${other}'`).join('').split(`"${other}"`).join('')
      for (const pkg of PROVIDER_PACKAGES) {
        // Catches `import ... from '<pkg>...'`, `vi.mock('<pkg>...')` and
        // a dynamic `await import('<pkg>...')` alike, because all three
        // couple the file to that package.
        if (src.includes(`'${pkg}`) || src.includes(`"${pkg}`)) {
          offenders.push(`${file} → ${pkg}`)
          break
        }
      }
    }

    expect(
      offenders,
      `Only ${FACTORY} may import a provider SDK. Ask it for a client, or in a test, mock it.`,
    ).toEqual([])
  })

  it('are present in that one file, so the guard is not passing by checking nothing', async () => {
    // Without this, deleting the factory's imports would make the check
    // above pass while the rule it describes stopped existing.
    const src = await readFile(path.join(ROOT, FACTORY), 'utf8')

    for (const pkg of PROVIDER_PACKAGES) {
      expect(src, `${FACTORY} should import ${pkg}`).toContain(`'${pkg}`)
    }
  })
})
