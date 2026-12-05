/**
 * This package reaches OttoTester only through its API. Importing the
 * server's code would let a tool read or change data without the API's
 * permission checks, so a test holds the line in both places it could be
 * crossed: the package's declared dependencies, and every import in its
 * source, in any form.
 */
import { describe, it, expect } from 'vitest'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import ts from 'typescript'

const ROOT = path.resolve(import.meta.dirname, '../..')

/** Every source file in the package, tests included: a test that imports
 * the server would pass only because the server happens to be beside it. */
async function sourceFiles(dir = 'src'): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await sourceFiles(rel)))
    else if (entry.name.endsWith('.ts')) out.push(rel)
  }
  return out
}

/** Every module a source file imports: static, side-effect, dynamic, and
 * `require`. Parsed, so a mention in a comment is not counted. */
function importsOf(src: string, file: string): string[] {
  const parsed = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true)
  const found: string[] = []
  const visit = (node: ts.Node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      found.push(node.moduleSpecifier.text)
    }
    if (ts.isCallExpression(node) && node.arguments.length > 0 && ts.isStringLiteral(node.arguments[0])) {
      const callee = node.expression
      if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require')) {
        found.push(node.arguments[0].text)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  return found
}

/** True when `spec`, imported from `file`, is the server's code. */
function reachesServer(spec: string, file: string): boolean {
  if (spec.startsWith('@server/') || spec === '@ottotester/server' || spec.startsWith('@ottotester/server/')) return true
  if (spec.startsWith('.')) {
    const target = path.resolve(ROOT, path.dirname(file), spec)
    return !target.startsWith(ROOT + path.sep)
  }
  return /(^|\/)apps\/server(\/|$)/.test(spec)
}

describe('the package stays off the server', () => {
  it('declares no dependency on the server', async () => {
    const pkg = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>
    const declared = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].flatMap(k =>
      Object.keys(pkg[k] ?? {}),
    )
    expect(declared).not.toContain('@ottotester/server')
  })

  it('imports nothing from the server, in any form', async () => {
    const offenders: string[] = []
    for (const file of await sourceFiles()) {
      const src = await readFile(path.join(ROOT, file), 'utf8')
      for (const spec of importsOf(src, file)) if (reachesServer(spec, file)) offenders.push(`${file}: ${spec}`)
    }
    expect(offenders).toEqual([])
  })

  it('would catch each form of import', () => {
    const src = [
      "import { a } from '@server/domain/x.js'",
      "import '../../../apps/server/src/y.js'",
      "export { b } from '@ottotester/server'",
      "const c = await import('@server/db/models/Application.js')",
      "const d = require('../../outside.js')",
      '// a mention in prose: @server/domain is not an import',
    ].join('\n')
    const found = importsOf(src, 'src/x.ts').filter(spec => reachesServer(spec, 'src/x.ts'))
    expect(found).toHaveLength(5)
  })
})
