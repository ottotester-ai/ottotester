/**
 * The setup instructions teach the settings the system actually uses.
 *
 * Two files carry them. The README installs from the release image, where
 * the setup wizard writes the settings. CONTRIBUTING sets up a clone by
 * hand, so it is the one that has to name every required secret. Both
 * must avoid superseded names.
 *
 * **What went wrong.** A rename of every supplier setting kept the
 * old names working, so nothing broke and nothing complained. The README
 * went on teaching the old ones. A newcomer's very first action produced a
 * deprecation notice telling them they had done it the old way, which is a
 * bad first minute and a worse signal about whether the docs are current.
 *
 * **Why a test rather than care.** The names are data, and that data grows
 * every time something is renamed. Nobody reviewing a rename thinks to
 * grep the README. This does it for them.
 *
 * **Where the list comes from.** `supplierSettings` already holds every
 * superseded name, because the boot warning is generated from it. Reading
 * that same source is the point: a name retired next year is covered here
 * without anyone remembering this file exists. Restating the list would
 * make a second thing to keep in step, which is the bug rather than the
 * fix.
 *
 * **Why it lives in the server package.** It reads a TypeScript module.
 * The repo's other script-shaped tests run under plain `node --test` with
 * no TypeScript loader, so a test there could not import this at all.
 * Walking the repo from a test in this directory
 * has precedent in `supplierNameGuard.test.ts`.
 *
 * **The second guard, for the worse bug.** The pre-start check requires
 * two secrets and the README named one, so following it exactly failed at
 * the step that runs the check, on a secret the instructions never
 * mentioned. A name being superseded is a bad first minute; this one was a
 * hard stop. Nothing connected the two files, so adding a third secret
 * would break the same way. The check below reads the required list out of
 * the checker itself.
 */
import { describe, it, expect } from 'vitest'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { knownSuppliers } from '../modelClients.js'
import {
  apiKeyNames,
  baseUrlNames,
  DEFAULT_MODEL_NAMES,
  EMBEDDING_API_KEY_NAMES,
  EMBEDDING_BASE_URL_NAMES,
  EMBEDDING_MODEL_NAMES,
  EMBEDDING_DIMENSIONS_NAMES,
  type SettingNames,
} from '../supplierSettings.js'

/** A blank line between the message and the list under it. */
const BREAK = '\n\n'

/** Up out of `apps/server/src/infrastructure/llm/__tests__` to the root. */
const REPO_ROOT = path.resolve(import.meta.dirname, '../../../../../..')

/** Every settings pair the migration covers, per-supplier and global. */
function everySettingPair(): SettingNames[] {
  const pairs: SettingNames[] = [
    DEFAULT_MODEL_NAMES,
    EMBEDDING_API_KEY_NAMES,
    EMBEDDING_BASE_URL_NAMES,
    EMBEDDING_MODEL_NAMES,
    EMBEDDING_DIMENSIONS_NAMES,
  ]
  for (const supplier of knownSuppliers()) {
    pairs.push(apiKeyNames(supplier), baseUrlNames(supplier))
  }
  return pairs
}

/** Every superseded name, with what to say instead. */
function supersededNames(): Array<{ legacy: string; canonical: string }> {
  return everySettingPair().flatMap(pair =>
    pair.legacy.map(legacy => ({ legacy, canonical: pair.canonical })),
  )
}

/**
 * Whether a document names a setting.
 *
 * Matched as a whole token rather than a substring, so a canonical name
 * that happens to contain an old one could never read as a violation.
 */
function mentions(doc: string, name: string): boolean {
  return new RegExp(`(^|[^A-Z0-9_])${name}([^A-Z0-9_]|$)`).test(doc)
}

/** The two files that teach setup. */
const SETUP_DOCS = ['README.md', 'CONTRIBUTING.md']

describe('the setup instructions teach current setting names', () => {
  it.each(SETUP_DOCS)('%s names no superseded setting', async (file) => {
    const doc = await readFile(path.join(REPO_ROOT, file), 'utf8')

    const offenders = supersededNames()
      .filter(({ legacy }) => mentions(doc, legacy))
      .map(({ legacy, canonical }) => `${legacy} → say ${canonical} instead`)

    expect(
      offenders,
      `${file} teaches a setting name the system has moved on from. The old `
      + 'name still works and warns at boot, which is exactly why nothing else '
      + 'catches this.\n\n' + offenders.join('\n'),
    ).toEqual([])
  })

  it('rejects a planted name rather than passing because it found nothing', () => {
    // Without this the test could pass by never matching anything, which
    // is how a check like this rots into decoration.
    const planted = 'Edit .env and set OPENAI_API_KEY to your key.'

    const hits = supersededNames().filter(({ legacy }) => mentions(planted, legacy))

    expect(hits.map(h => h.legacy)).toEqual(['OPENAI_API_KEY'])
  })

  it('does not mistake a current name for the old one it replaced', () => {
    // `MODEL_API_KEY_OPENAI` contains the supplier's name and the words
    // API and KEY. A substring match could read it as the very setting it
    // replaced, and the guard would fail on a correct README.
    const current = 'Set MODEL_API_KEY_OPENAI and DEFAULT_MODEL in .env.'

    expect(supersededNames().filter(({ legacy }) => mentions(current, legacy))).toEqual([])
  })

  it('reads the superseded names from the module that owns them', () => {
    // The value here is that the list is not restated. If this ever comes
    // back empty the guard above passes by checking nothing, so assert it is real.
    const names = supersededNames().map(n => n.legacy)

    expect(names).toContain('OPENAI_API_KEY')
    expect(names).toContain('OPENAI_MODEL')
    expect(names.length).toBeGreaterThan(5)
  })
})

/**
 * The secrets `check:env` refuses to start without.
 *
 * Read out of the checker's source rather than imported, because that
 * script validates and exits at load time by design: importing it would
 * run it. Restating the list here would recreate the exact drift being
 * guarded against, so it is parsed instead, and the parse is asserted to
 * find something so this cannot pass by matching nothing.
 */
async function requiredSecretNames(): Promise<string[]> {
  const src = await readFile(path.join(REPO_ROOT, 'scripts/check-master-key.mjs'), 'utf8')
  const block = src.slice(src.indexOf('const REQUIRED_KEYS'), src.indexOf('function explainAndExit'))
  return [...block.matchAll(/name:\s*'([A-Z0-9_]+)'/g)].map(m => m[1])
}

describe('the clone setup names every secret the pre-start check demands', () => {
  it('found the required list in the checker', async () => {
    // Guards the guard: if the parse breaks, the test below would pass by
    // having nothing to look for.
    const names = await requiredSecretNames()

    expect(names).toContain('MASTER_KEY')
    expect(names.length).toBeGreaterThanOrEqual(2)
  })

  it('tells the reader to set each one', async () => {
    // CONTRIBUTING, because a clone is set up by hand. The README's install
    // runs the setup wizard, which writes the secrets itself.
    const contributing = await readFile(path.join(REPO_ROOT, 'CONTRIBUTING.md'), 'utf8')

    const missing = (await requiredSecretNames()).filter(name => !mentions(contributing, name))

    expect(
      missing,
      'check:env refuses to start without these, and the clone setup '
      + 'never mentions them. Someone following CONTRIBUTING exactly will fail at '
      + 'the step that runs the check.' + BREAK + missing.join(BREAK),
    ).toEqual([])
  })
})
