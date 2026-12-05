/**
 * Billing is gone; this keeps it gone.
 *
 * Eleven engine files once reached into `application/billing/`, and the
 * list was growing. A port was put in front of billing so the engine asked
 * through it; billing was then deleted entirely, moving it to OttoCloud.
 * The compiler already refuses an import of a module that no longer
 * exists, but this guard states the rule in one place and catches the
 * subtler forms the compiler is quiet about: a side-effect `import '…'` or a
 * dynamic `import('…')` of a path that a future reintroduction might add
 * back.
 *
 * The only thing allowed to know billing exists at all is the entitlement
 * port, and even it no longer imports a billing module — it selects between a
 * local (self-host) and a remote (hosted) implementation, neither of which is
 * billing. So the allowlist is empty: nothing under `src` may import
 * `application/billing`.
 *
 * A mention in prose is not an import. A docstring saying where something
 * used to live is how the reasoning survives the move, and the parser ignores
 * comments for free.
 */
import { describe, it, expect } from 'vitest'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import ts from 'typescript'

const ROOT = path.resolve(import.meta.dirname, '../../../..')

/** Every production `.ts` file under `src`. Tests are excluded: mocking a
 * billing module is not depending on it, and the coupling this guards
 * against is what runs in production. */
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
 * Every billing module this source IMPORTS, in any form.
 *
 * Parsed rather than matched with a regular expression, because the shapes
 * differ: a first version matched only `from '…'` and would have missed both
 * a side-effect `import '…'` and a DYNAMIC `import('…')`. A mention in
 * prose is not an import, and the parser ignores
 * comments for free.
 */
function billingImports(src: string, file = 'x.ts'): string[] {
  const parsed = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true)
  const found: string[] = []

  const record = (spec: string) => {
    if (spec.includes('application/billing')) found.push(spec)
  }

  const visit = (node: ts.Node): void => {
    // `import … from '…'`, `import '…'`, and `export … from '…'`.
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
      && node.moduleSpecifier
      && ts.isStringLiteral(node.moduleSpecifier)
    ) {
      record(node.moduleSpecifier.text)
    }
    // `import('…')`, including inside an arrow returning a promise.
    if (
      ts.isCallExpression(node)
      && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments[0]
      && ts.isStringLiteral(node.arguments[0])
    ) {
      record((node.arguments[0] as ts.StringLiteral).text)
    }
    ts.forEachChild(node, visit)
  }

  visit(parsed)
  return found
}

describe('billing stays gone', () => {
  it('has no import of application/billing anywhere under src', async () => {
    const offenders: string[] = []

    for (const file of await everySourceFile()) {
      const hits = billingImports(await readFile(path.join(ROOT, file), 'utf8'), file)
      if (hits.length > 0) offenders.push(`${file} → ${hits.join(', ')}`)
    }

    expect(
      offenders,
      'Billing was removed. Ask through `application/entitlement` ' +
      'instead of reintroducing a billing module.\n\n' + offenders.join('\n'),
    ).toEqual([])
  })

  it('rejects a planted import in every form it can take', () => {
    // Without this the guard could pass by never matching, which is how a
    // check like this rots. All four shapes, because the third and fourth
    // were invisible to the first version of this test and the fourth is
    // what the port's own implementation used.
    const planted = [
      "import { requireAiCredits } from '@server/application/billing/aiCreditsGate.js'",
      "export { PlanError } from '@server/application/billing/planError.js'",
      "import '@server/application/billing/featureSeeder.js'",
      "const credits = () => import('@server/application/billing/aiCreditsGate.js')",
    ]

    for (const line of planted) {
      expect(billingImports(line), line).toHaveLength(1)
    }
  })

  it('lets a docstring mention billing, so the reasoning survives the move', () => {
    const prose = [
      '/** Composes the billing guard (`application/billing`) and the rest. */',
      "// `PlanError` used to live in `application/billing/planError.ts`.",
    ].join('\n')

    expect(billingImports(prose)).toEqual([])
  })
})
