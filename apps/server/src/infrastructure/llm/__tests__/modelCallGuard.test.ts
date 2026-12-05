/**
 * Every AI call goes through a door that asks who pays.
 *
 * **What this enforces.** `callLlm`, `resolveModel` and `runJudge` require a
 * `CallBilling`, so the compiler stops a call that forgets whether it is a
 * customer's work or the server's own. That only holds for calls that go
 * through those doors. A file that imports the AI SDK's call functions, or
 * the client factory under them, can reach a model with no billing at all,
 * and the type never sees it. This test makes that a failure.
 *
 * **Why it exists.** Before billing was required, several callers carried
 * no organization, and on a hosted server their calls were charged to the
 * server's own account rather than the customer's. A sweep had looked for
 * `callLlm` and missed the grading call, which reached the model through a
 * second entry point. The next entry point should be found by a test, not
 * by an invoice.
 *
 * **What it does not look at.** Embeddings: they go to the install's own
 * embedding server and never to a supplier that bills per organization.
 * Type-only imports from the SDK, and helpers such as `tool`, which build a
 * request without sending one.
 *
 * **Why it parses rather than matching text.** A text pattern sees the
 * `import { generateText } from 'ai'` form and misses a namespace import, a
 * dynamic `import()`, `require()` and a re-export, any of which reaches the
 * same functions. The TypeScript parser already knows every form, so the
 * check asks it, and the cases at the bottom pin each one.
 */
import { describe, it, expect } from 'vitest'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import ts from 'typescript'

const ROOT = path.resolve(import.meta.dirname, '../../../..')

/** The SDK functions that send a request to a model. */
const SENDING_FUNCTIONS = ['generateText', 'generateObject', 'streamText', 'streamObject']

/**
 * The files allowed to send a model request directly, and why each one is.
 * Adding one is a deliberate edit and needs the same kind of reason.
 */
const ALLOWED: ReadonlyArray<{ file: string; because: string }> = [
  {
    file: 'src/infrastructure/llm/index.ts',
    because:
      'The model gate itself. `callLlm` is where every other caller arrives, ' +
      'and it requires `billing` before it resolves the model.',
  },
  {
    file: 'src/application/modelVerification/verifyModel.ts',
    because:
      'The model check, which is the server testing its own setup. It resolves ' +
      'its model with `resolveModel(spec, { billsInstall: true })`, so who pays ' +
      'is still stated and still required.',
  },
]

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

/**
 * What a file takes from a module, read by the TypeScript parser.
 *
 * `names` are the values it imports or re-exports by name, type-only ones
 * left out. `whole` is true when it takes the module wholesale (a namespace
 * or default import, `export *`, a dynamic `import()`, `require()` or
 * `import x = require()`), because any function in it is then reachable.
 */
function reachFrom(
  src: string,
  isModule: (specifier: string) => boolean,
): { names: string[]; whole: boolean } {
  const file = ts.createSourceFile('probe.ts', src, ts.ScriptTarget.Latest, true)
  const names: string[] = []
  let whole = false
  const named = (n: ts.Node | undefined): boolean => !!n && ts.isStringLiteral(n) && isModule(n.text)

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && named(node.moduleSpecifier)) {
      const clause = node.importClause
      if (clause && !clause.isTypeOnly) {
        if (clause.name) whole = true
        const bindings = clause.namedBindings
        if (bindings && ts.isNamespaceImport(bindings)) whole = true
        if (bindings && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            if (!el.isTypeOnly) names.push((el.propertyName ?? el.name).text)
          }
        }
      }
    } else if (ts.isExportDeclaration(node) && named(node.moduleSpecifier) && !node.isTypeOnly) {
      const clause = node.exportClause
      if (!clause || ts.isNamespaceExport(clause)) whole = true
      else {
        for (const el of clause.elements) {
          if (!el.isTypeOnly) names.push((el.propertyName ?? el.name).text)
        }
      }
    } else if (
      ts.isCallExpression(node)
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
      && named(node.arguments[0])
    ) {
      whole = true
    } else if (
      ts.isImportEqualsDeclaration(node)
      && ts.isExternalModuleReference(node.moduleReference)
      && named(node.moduleReference.expression)
    ) {
      whole = true
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return { names, whole }
}

const isSdk = (specifier: string): boolean => specifier === 'ai'
const isClientFactory = (specifier: string): boolean => /(^|\/)modelClients(\.js)?$/.test(specifier)

/** Why a file reaches the SDK's sending functions, or null when it does not. */
function sdkReach(src: string): string | null {
  const { names, whole } = reachFrom(src, isSdk)
  if (whole) return "takes the whole 'ai' module"
  const sending = names.filter(n => SENDING_FUNCTIONS.includes(n))
  return sending.length > 0 ? `imports ${sending.join(', ')} from 'ai'` : null
}

describe('every model request goes through a door that asks who pays', () => {
  it('lets only the model gate and the model check call the SDK directly', async () => {
    const offenders: string[] = []
    for (const file of await everySourceFile()) {
      if (ALLOWED.some(a => a.file === file)) continue
      const reach = sdkReach(await readFile(path.join(ROOT, file), 'utf8'))
      if (reach) offenders.push(`${file} ${reach}`)
    }
    expect(
      offenders,
      'Send model requests through callLlm (or resolveModel / runJudge), which require ' +
        'billing. If a file truly must call the SDK itself, add it to ALLOWED with the reason.',
    ).toEqual([])
  })

  it('lets only the model gate build a chat client from the factory', async () => {
    const offenders: string[] = []
    for (const file of await everySourceFile()) {
      if (file === 'src/infrastructure/llm/index.ts' || file === 'src/infrastructure/llm/modelClients.ts') continue
      const { names, whole } = reachFrom(await readFile(path.join(ROOT, file), 'utf8'), isClientFactory)
      if (whole || names.includes('chatModel')) offenders.push(file)
    }
    expect(offenders, 'chatModel takes no billing. Use resolveModel, which requires it.').toEqual([])
  })

  it('keeps every allowance in use, so a stale one cannot hide a new caller', async () => {
    for (const { file } of ALLOWED) {
      const reach = sdkReach(await readFile(path.join(ROOT, file), 'utf8'))
      expect(reach, `${file} is allowed to call the SDK but no longer does; remove it from ALLOWED`).not.toBeNull()
    }
  })
})

describe('the import reader sees every way in', () => {
  it.each([
    ['a named import', "import { generateText } from 'ai'", "imports generateText from 'ai'"],
    ['a renamed import', "import { generateObject as go } from 'ai'", "imports generateObject from 'ai'"],
    ['a namespace import', "import * as ai from 'ai'; ai.generateText({})", "takes the whole 'ai' module"],
    ['a default import', "import ai from 'ai'", "takes the whole 'ai' module"],
    ['a dynamic import', "const ai = await import('ai')", "takes the whole 'ai' module"],
    ['a require', "const ai = require('ai')", "takes the whole 'ai' module"],
    ['an import-equals', "import ai = require('ai')", "takes the whole 'ai' module"],
    ['a named re-export', "export { streamText } from 'ai'", "imports streamText from 'ai'"],
    ['a wholesale re-export', "export * from 'ai'", "takes the whole 'ai' module"],
  ])('flags %s', (_form, src, expected) => {
    expect(sdkReach(src)).toBe(expected)
  })

  it.each([
    ['a type-only import', "import type { LanguageModel } from 'ai'"],
    ['a type-only name inside a value import', "import { type ToolSet, tool } from 'ai'"],
    ['a type-only namespace', "import type * as ai from 'ai'"],
    ['a helper that sends nothing', "import { tool, stepCountIs } from 'ai'"],
    ['another module', "import { generateText } from 'not-ai'"],
  ])('lets through %s', (_form, src) => {
    expect(sdkReach(src)).toBeNull()
  })

  it('sees the client factory taken wholesale or by name', () => {
    expect(reachFrom("import * as clients from './modelClients.js'", isClientFactory).whole).toBe(true)
    expect(reachFrom("import { chatModel } from '@server/infrastructure/llm/modelClients.js'", isClientFactory).names)
      .toContain('chatModel')
  })
})
