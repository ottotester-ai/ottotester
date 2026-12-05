/**
 * A supplier's name cannot come back.
 *
 * **What this enforces, narrowly.** A supplier's name must not decide
 * where a call goes. Four slices moved every such decision into the
 * adapter table so that pointing the engine somewhere else costs a
 * setting rather than a rewrite. Nothing else stops the next person under
 * a deadline putting a name back, and the rule decays quietly: the code
 * still works, it just stops being switchable, and nobody finds out until
 * a swap is attempted.
 *
 * **Why a test and not a lint rule.** Every exception below needs a reason
 * sitting next to it. A lint config holds patterns; this holds the
 * argument for each one, which is the part a future reader needs.
 *
 * **Why string comparisons and not just identifiers.** The meta first
 * described this as identifiers and file names. By the time the earlier
 * slices were done, every remaining violation was `provider === '<name>'`,
 * a string literal in a comparison. An identifier-only check would have
 * passed on a codebase that still branched on who the supplier was.
 *
 * **Two things it deliberately does not look at.**
 *
 * A MODEL SPEC. `openrouter:anthropic/claude-x` is a name the catalog
 * stores and the parser reads; the rule carves those out explicitly, along
 * with the test fixtures that use them. The prefix says which catalog a
 * model came from, not who we buy from.
 *
 * TEST FILES. Not because a test cannot pin us to a supplier, but because
 * after excluding model specs what is left in tests is fixtures asserting
 * on the table's own contents, which is what those tests are for. The
 * check that matters is on the code that runs in production.
 */
import { describe, it, expect } from 'vitest'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { knownSuppliers } from '../modelClients.js'

const ROOT = path.resolve(import.meta.dirname, '../../../..')

/**
 * The files allowed to name a supplier, and why each one is.
 *
 * Every entry is a case where the name is NOT deciding where a call goes.
 * Adding one is a deliberate edit and needs the same kind of reason.
 */
const ALLOWED: ReadonlyArray<{ file: string; because: string }> = [
  {
    file: 'src/infrastructure/llm/modelClients.ts',
    because:
      'The adapter table. This is the one place a supplier is allowed to be, ' +
      'because it is where a supplier says what it is: its metadata namespace, ' +
      'how it reports cost, how it names models on the wire.',
  },
  {
    file: 'src/infrastructure/llm/sdkEnvironment.ts',
    because:
      'The settings two supplier SDK packages read for themselves when they ' +
      'load, named so a blank one can be removed before they do. It says which ' +
      'settings the SDK reads, not where a call goes. It cannot take the names ' +
      'from supplierSettings.ts, which loads the SDKs it must run ahead of.',
  },
  {
    file: 'src/infrastructure/llm/supplierSettings.ts',
    because:
      'The superseded setting names, kept so a rename never stops a deployment. ' +
      'Data about what a variable used to be called, not a routing decision.',
  },
  {
    file: 'src/infrastructure/accounts/accountServiceConfig.ts',
    because:
      "The name of the setting that holds the account service's key, which is " +
      "that supplier's own model key. It says which setting to read, not where " +
      'a call goes, and a test holds it equal to the derived name.',
  },
  {
    file: 'src/infrastructure/llm/modelSpec.ts',
    because:
      'The recognized spec prefixes and the bare-spec default. The rule carves ' +
      'this out: the list is data about which catalogs exist, and the default ' +
      'is a back-compat rule the origin policy has to agree with.',
  },
  {
    file: 'src/infrastructure/bi/modelCatalog/sources.ts',
    because:
      'A persisted job id and the text an operator reads in the jobs list. ' +
      'Both are values rather than names, which the meta allows outright.',
  },
  {
    file: 'src/infrastructure/bi/modelCatalog/rateCardConverter.ts',
    because:
      "A third party's vocabulary. This maps an upstream catalog's own " +
      'provider keys onto our namespaces; renaming them would misstate what ' +
      'the upstream publishes.',
  },
  {
    file: 'src/infrastructure/bi/modelCatalog/communityCatalog.ts',
    because:
      "A third party's vocabulary, as with the rate card. It maps the " +
      "community list's own supplier ids onto ours, and decides only which " +
      'of its entries are read, never where a call goes.',
  },
  {
    file: 'src/infrastructure/bi/modelVendorOrigin.ts',
    because:
      'Who MADE a model, which is not who sells it. A maker keeps its name ' +
      'when we stop buying from a supplier, and the two coincide today only ' +
      'because some makers also sell direct. The country-of-origin policy ' +
      'turns on the maker.',
  },
  {
    file: 'src/application/agents/openaiToolCall.ts',
    because:
      "An SDK's own type vocabulary. The file adapts tool-call shapes and " +
      'imports those types, so the name describes an API shape at the ' +
      'boundary where the dependency physically lives, which CLAUDE.md ' +
      'principle 3 permits by name.',
  },
  {
    file: 'src/infrastructure/bi/mongoMetricsRepository.ts',
    because:
      'A one-time migration that re-stamps rows from the provenance one ' +
      'catalog used to own to the one that owns them now. Both names are ' +
      'persisted values in rows already written, so they cannot be ' +
      'parameterized away without the migration losing what it migrates.',
  },
  {
    file: 'src/infrastructure/auth/socialProviders.ts',
    because:
      'Google as an IDENTITY provider for social sign-in, which is not a ' +
      'model supplier at all. The two coincide as a word and nowhere else; ' +
      'swapping who sells us inference has nothing to do with who signs a ' +
      'user in.',
  },
  {
    file: 'src/db/migrations/releasePinnedModelPrices.ts',
    because:
      'A migration that re-derives which catalog owns rows written before ' +
      'the sources were separated. The names are persisted provenance ' +
      'values in existing rows, which is what the migration reads and ' +
      'rewrites.',
  },
  {
    // A DIRECTORY, matched by prefix. Sign-in fixtures name identity
    // providers all over, and each new one would otherwise be a fresh
    // entry here for the same reason.
    file: 'src/application/fixtures/library/',
    because:
      'Sign-in fixtures for third-party apps, where a name is an identity ' +
      'provider on a login page we do not own. Nothing to do with who sells ' +
      'us inference, and a selector has to say what the button says.',
  },
  {
    file: 'src/application/mcp/tools/signInResolver.ts',
    because:
      'Reads the sign-in fixture selectors above, so it carries the same ' +
      'identity-provider names for the same reason: a button on a login ' +
      'page we do not own.',
  },
  {
    file: 'src/db/biModels/ModelPricing.ts',
    because:
      'The persisted provenance values a row can carry. Values, not names, ' +
      'and constrained by a schema enum so they cannot be anything else.',
  },
]

/** An entry ending in `/` covers a directory; anything else is one file. */
function isAllowed(file: string): boolean {
  return ALLOWED.some(a => (a.file.endsWith('/') ? file.startsWith(a.file) : file === a.file))
}

/** Suppliers, and the spellings a name shows up in. */
function supplierSpellings(): string[] {
  const out: string[] = []
  for (const s of knownSuppliers()) {
    out.push(s, s.toUpperCase())
    out.push(s.charAt(0).toUpperCase() + s.slice(1))
  }
  return [...new Set(out)]
}

/** Every production `.ts` file under `src`. */
async function everySourceFile(dir = 'src'): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '__tests__') continue
      out.push(...(await everySourceFile(rel)))
    } else if (entry.name.endsWith('.ts')) {
      out.push(rel.split(path.sep).join('/'))
    }
  }
  return out
}

/** Strip what a name is allowed to appear in: comments and log or error
 * text. Both are prose, and the meta allows a message that says which
 * supplier something happened to. */
function codeOnly(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
    // Import paths. A package named for a supplier is that SDK's own name,
    // at the boundary where the dependency physically lives.
    .replace(/from\s+['"][^'"\n]+['"]/g, '')
    // Model specs and the name patterns built from them. The rule carves
    // these out: the prefix says which catalog a name came from, not who
    // we buy from.
    .replace(/['"`][a-z0-9-]+:[^'"`\n]*['"`]/g, '')
    .replace(/\/\^?[a-z0-9-]+:[^/\n]*\//g, '')
    // Template and quoted strings that read as prose: anything containing a
    // space. A routing comparison is `=== 'openai'`, never `=== 'open ai'`.
    .replace(/`[^`]*`/g, t => (t.includes(' ') ? '' : t))
    .replace(/'[^'\n]* [^'\n]*'/g, '')
    .replace(/"[^"\n]* [^"\n]*"/g, '')
}

/** Where a supplier name is banned: an identifier, or a bare string
 * literal that is not prose. */
function offendingLines(src: string, spellings: string[]): string[] {
  const found: string[] = []
  const code = codeOnly(src)
  for (const line of code.split('\n')) {
    // Look INSIDE identifier tokens, not at word boundaries. A word
    // boundary never falls between `openrouter` and `Provider`, so
    // `openrouterProvider`, `OpenRouterModelsResponse` and `OpenAIClient`
    // all slipped past the first version of this check while the criterion
    // said identifiers were banned. Comparing the
    // lower-cased token also makes the spelling list unnecessary for
    // casing, which is why it only has to supply the names themselves.
    for (const token of line.match(/[A-Za-z_$][A-Za-z0-9_$]*/g) ?? []) {
      const lower = token.toLowerCase()
      const hit = spellings.find(name => lower.includes(name.toLowerCase()))
      if (hit) {
        found.push(`${line.trim()}  [${token}]`)
        break
      }
    }
  }
  return found
}

describe("a supplier's name", () => {
  it('appears only where the allowlist says it may', async () => {
    const spellings = supplierSpellings()
    const offenders: string[] = []

    for (const file of await everySourceFile()) {
      if (isAllowed(file)) continue
      if (file.endsWith('supplierNameGuard.test.ts')) continue
      const src = await readFile(path.join(ROOT, file), 'utf8')
      const lines = offendingLines(src, spellings)
      if (lines.length > 0) offenders.push(`${file}\n    ${lines.slice(0, 3).join('\n    ')}`)
    }

    expect(
      offenders,
      'A supplier\'s name must not decide where a call goes. Move the decision ' +
      'onto its adapter entry in modelClients.ts, or add an allowlist entry ' +
      'here WITH a reason if the name is not a routing decision.\n\n' +
      offenders.join('\n'),
    ).toEqual([])
  })

  it('is banned in a file name too', async () => {
    const spellings = supplierSpellings()
    const offenders = (await everySourceFile()).filter(f => {
      if (isAllowed(f)) return false
      const base = path.basename(f)
      return spellings.some(n => base.toLowerCase().includes(n.toLowerCase()))
    })

    expect(offenders).toEqual([])
  })

  it('rejects a planted name rather than passing because it found nothing', () => {
    // Without this the guard could pass by never matching anything, which
    // is exactly how a check like this rots.
    const planted = "  if (parsed.provider === 'openrouter') return true"

    expect(offendingLines(planted, supplierSpellings())).toHaveLength(1)
  })

  it('rejects a name buried INSIDE an identifier, in any casing', () => {
    // The first version of this guard matched on word boundaries, and a
    // word boundary never falls between `openrouter` and `Provider`. Every
    // identifier the earlier slices deleted would have passed it while the
    // criterion said identifiers were banned.
    const planted = [
      'export const openrouterProvider = build()',
      'export type OpenRouterModelsResponse = { data: [] }',
      'function fetchOpenAIModels() { return 1 }',
      'const ANTHROPIC_TIMEOUT = 5',
      'import { createGoogleGenerativeAI } from "x"',
    ]

    for (const line of planted) {
      expect(offendingLines(line, supplierSpellings()), line).toHaveLength(1)
    }
  })

  it('lets prose through, so a log line can say which supplier failed', () => {
    const prose = [
      '// OpenRouter publishes its catalog at that address',
      "  log('info', `fetching OpenRouter models from ${CATALOG_URL}`)",
      "  throw new Error('OpenRouter JSON root is not an object')",
    ].join('\n')

    expect(offendingLines(prose, supplierSpellings())).toEqual([])
  })

  it('gives every allowlist entry a reason', () => {
    // The list is only useful while each entry says why it is one. An
    // entry with no argument is one nobody will ever revisit.
    for (const entry of ALLOWED) {
      expect(entry.because.length, entry.file).toBeGreaterThan(40)
    }
  })
})
