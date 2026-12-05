/**
 * reachedCode — the code of a team's test and of what it names, across the
 * suite's files, as it is put in a prompt: whole declarations, the nearest
 * first, to a cap, with no comments and with what looks like a secret left
 * out.
 *
 * By names and imports alone. What a test calls through a map or a list
 * isn't told from the rest, so it comes after everything that is called by
 * name. Nothing is worked out from the code: whoever reads it sees what the
 * team wrote.
 *
 * Infrastructure, beside `importGraph.ts`, which reads what files import and
 * never what is in them, and `suiteReader.ts`, which reads tests.
 */
import ts from 'typescript'
import { parseCode, type ImportGraph } from './importGraph.js'
import { namesSecret } from './redactUrl.js'

/** A declaration, and the file it is in. */
interface Declared { path: string; node: ts.Statement }

type Range = { start: number; end: number }

/** What each name of a file is: a declaration, or another file's or its own
 * by another name. `all` are the files it passes everything on from. */
interface FileNames {
  names: Map<string, { node: ts.Statement } | { from?: string; name: string }>
  all: string[]
}

export interface ReachedCode {
  text: string
  /** The names of what is left out, the nearest first. */
  leftOut: string[]
}

/** Stands for a text left out. */
const SECRET = '[secret]'

/** A text with the shape of a key, a token or an address with a password. */
const SECRET_SHAPE = /\beyJ[\w-]{10,}\.[\w-]{10,}|-----BEGIN|\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_\w{20,}|\bsk-[\w-]{20,}|\bBearer\s+[\w.-]{12,}|:\/\/[^\s/:@]+:[^\s/@]+@/

/** What types a text into a field. */
const TYPES = /^(?:fill|type|pressSequentially)$/

const boundNames = (name: ts.BindingName): string[] =>
  (ts.isIdentifier(name) ? [name.text] : name.elements.flatMap(e => (ts.isBindingElement(e) ? boundNames(e.name) : [])))

function namesOfFile(sf: ts.SourceFile | null): FileNames {
  const names: FileNames['names'] = new Map()
  const all: string[] = []
  for (const st of sf?.statements ?? []) {
    const isDefault = ts.canHaveModifiers(st) && (ts.getModifiers(st) ?? []).some(m => m.kind === ts.SyntaxKind.DefaultKeyword)
    if (isDefault) names.set('default', { node: st })
    if (ts.isExportAssignment(st)) names.set('default', ts.isIdentifier(st.expression) ? { name: st.expression.text } : { node: st })
    if (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st)) {
      if (st.name) names.set(st.name.text, { node: st })
    } else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) for (const name of boundNames(d.name)) names.set(name, { node: st })
    } else if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
      const from = st.moduleSpecifier.text
      const { name, namedBindings } = st.importClause ?? {}
      if (name) names.set(name.text, { from, name: 'default' })
      if (namedBindings && ts.isNamespaceImport(namedBindings)) names.set(namedBindings.name.text, { from, name: '*' })
      else for (const e of namedBindings?.elements ?? []) names.set(e.name.text, { from, name: (e.propertyName ?? e.name).text })
    } else if (ts.isExportDeclaration(st)) {
      const from = st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : undefined
      const given = st.exportClause && ts.isNamedExports(st.exportClause) ? st.exportClause.elements : []
      for (const e of given) if (!names.has(e.name.text)) names.set(e.name.text, { ...(from !== undefined ? { from } : {}), name: (e.propertyName ?? e.name).text })
      if (from !== undefined && !st.exportClause) all.push(from)
      if (from !== undefined && st.exportClause && ts.isNamespaceExport(st.exportClause)) names.set(st.exportClause.name.text, { from, name: '*' })
    }
  }
  return { names, all }
}

/** What a value goes through on its way, and what gives it to a name or in
 * its place. Not a comparison: what a secret is compared with isn't one. */
const PASSES = /^(?:&&|\+)$/
const GIVES = /^(?:=|(?:\|\||\?\?)=?)$/

/**
 * Whether a text is a secret: it has the shape of one, it is given to a name
 * that says so, itself or in what is given, or it is typed into what a
 * locator that says so finds. Nothing is followed out of a call or a
 * function: a locator's own text, and what a helper with such a name does,
 * aren't secrets. Nor is a key.
 */
function isSecret(text: ts.Node): boolean {
  if (SECRET_SHAPE.test(text.getText())) return true
  for (let at = text; at.parent && !ts.isFunctionLike(at); at = at.parent) {
    const p = at.parent
    if (ts.isCallExpression(p)) {
      const before = p.arguments.slice(0, p.arguments.indexOf(at as ts.Expression))
      return ts.isPropertyAccessExpression(p.expression) && TYPES.test(p.expression.name.text)
        && namesSecret([p.expression.expression, ...before].map(n => n.getText()).join(' '))
    }
    const by = ts.isBinaryExpression(p) ? p.operatorToken.getText() : undefined
    if (ts.isNewExpression(p) || ts.isElementAccessExpression(p) || (ts.isPropertyAssignment(p) && p.name === at) || (by !== undefined && !PASSES.test(by) && !GIVES.test(by))) return false
    const name = by !== undefined && GIVES.test(by) ? (p as ts.BinaryExpression).left
      : (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p) || ts.isEnumMember(p) || ts.isJsxAttribute(p)) && p.initializer === at ? p.name : undefined
    if (name && namesSecret(name.getText())) return true
  }
  return false
}

const printer = ts.createPrinter({ removeComments: true })

/** A statement's code, with no comments and no secret. */
function printed(st: ts.Statement): string {
  const { transformed: [clean], dispose } = ts.transform(st, [context => (root) => {
    const visit = (n: ts.Node): ts.Node => {
      // A template may be tagged, and only another template can be.
      if ((ts.isStringLiteralLike(n) || ts.isTemplateExpression(n)) && isSecret(n)) return ts.isStringLiteral(n) ? ts.factory.createStringLiteral(SECRET, true) : ts.factory.createNoSubstitutionTemplateLiteral(SECRET, SECRET)
      return ts.visitEachChild(n, visit, context)
    }
    return ts.visitNode(root, visit) as ts.Statement
  }])
  const code = printer.printNode(ts.EmitHint.Unspecified, clean!, st.getSourceFile())
  dispose()
  return code
}

/** Whether a declaration is something that is called. */
const isFunction = (st: ts.Statement): boolean =>
  ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || (ts.isVariableStatement(st)
    && st.declarationList.declarations.some(d => d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))))

/** Whether an import or an export gives something a name it may not have
 * where it is written. */
function renames(st: ts.Statement): boolean {
  if (ts.isExportAssignment(st)) return ts.isIdentifier(st.expression)
  if (ts.isExportDeclaration(st)) return !!st.exportClause && (ts.isNamespaceExport(st.exportClause) || st.exportClause.elements.some(e => e.propertyName))
  const c = ts.isImportDeclaration(st) ? st.importClause : undefined
  return !!c && (!!c.name || (!!c.namedBindings && (ts.isNamespaceImport(c.namedBindings) || c.namedBindings.elements.some(e => e.propertyName))))
}

/** What a declaration is called, for the list of what is left out. */
const nameOf = (st: ts.Statement): string =>
  (ts.isVariableStatement(st) ? boundNames(st.declarationList.declarations[0]!.name)[0] : (st as ts.FunctionDeclaration).name?.text) ?? 'default'

/**
 * The code of a test file, or of one of its `tests` (`only`) with what is
 * around it, and of what it reaches. The test's own code comes first, then what it calls and what that calls, the nearest first,
 * then the constants any of those name, the shortest first, then the rest.
 * Undefined where the file isn't code, or its own code alone is over the cap.
 */
export function reachedCode(
  graph: Pick<ImportGraph, 'sourceOf' | 'resolve'>,
  testPath: string,
  { maxChars, tests = [], only }: { maxChars: number; tests?: readonly Range[]; only?: Range | undefined },
): ReachedCode | undefined {
  const whole = graph.sourceOf(testPath)
  if (!whole) return undefined
  // Without the statements that hold other tests alone, their own hooks
  // and loops among them.
  const cuts: Range[] = []
  const holds = (n: ts.Node, t: Range): boolean => n.getStart(whole) <= t.start && t.end <= n.getEnd()
  const cutIn = (n: ts.Node): void => {
    if (only && ts.isStatement(n) && !holds(n, only) && tests.some(t => holds(n, t))) cuts.push({ start: n.getStart(whole), end: n.getEnd() })
    else ts.forEachChild(n, cutIn)
  }
  cutIn(whole)
  const own = parseCode(testPath, cuts.reduceRight((text, r) => text.slice(0, r.start) + text.slice(r.end), whole.text))
  const files = new Map<string, FileNames>()
  const namesOf = (path: string): FileNames => {
    const names = files.get(path) ?? namesOfFile(graph.sourceOf(path))
    files.set(path, names)
    return names
  }
  /** What a file gives by a name: its own, or passed on from another, and
   * the files it came through. A whole file, for one imported or passed on
   * as `* as name`. */
  const find = (path: string, name: string, seen: ReadonlySet<string> = new Set()): { path: string; node: ts.Statement | ts.SourceFile; via: string[] } | undefined => {
    if (seen.has(`${path}#${name}`)) return undefined
    const past = new Set([...seen, `${path}#${name}`])
    const { names, all } = namesOf(path)
    const leads = names.get(name)
    if (leads && 'node' in leads) return { path, node: leads.node, via: [] }
    for (const [from, as] of leads ? [[leads.from, leads.name] as const] : all.map(from => [from, name] as const)) {
      const to = from === undefined ? { kind: 'file' as const, path } : graph.resolve(path, from)
      const sf = to.kind === 'file' ? graph.sourceOf(to.path) : null
      const found = to.kind !== 'file' || !sf ? undefined : as === '*' ? { path: to.path, node: sf, via: [] } : find(to.path, as, past)
      if (found) return { ...found, via: [path, ...found.via] }
    }
    return undefined
  }
  /** The files each declaration was found through. */
  const through = new Map<ts.Statement, Set<string>>()
  /** What some code names in the suite's files, and whether it is called, or
   * handed to a call as a function is. */
  const namedIn = (path: string, node: ts.Node): Array<Declared & { called: boolean }> => {
    const out: Array<Declared & { called: boolean }> = []
    const visit = (n: ts.Node): void => {
      if (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) return
      if (ts.isIdentifier(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !(ts.isPropertyAssignment(n.parent) && n.parent.name === n)) {
        let at: ts.Node = n
        let found = find(path, n.text)
        const via = [...found?.via ?? []]
        // `steps.open` of `import * as steps` is that file's `open`.
        while (found && ts.isSourceFile(found.node) && ts.isPropertyAccessExpression(at.parent)) {
          at = at.parent
          found = find(found.path, (at as ts.PropertyAccessExpression).name.text)
          via.push(...found?.via ?? [])
        }
        if (ts.isPropertyAccessExpression(at.parent) && at.parent.expression === at) at = at.parent
        const p = at.parent
        const called = ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression === at) || ts.isHeritageClause(p.parent)
        const handed = (ts.isCallExpression(p) && p.expression !== at) || (ts.isVariableDeclaration(p) && p.initializer === at)
        if (found && !ts.isSourceFile(found.node)) {
          through.set(found.node, new Set([...through.get(found.node) ?? [], ...via]))
          out.push({ path: found.path, node: found.node, called: called || (handed && isFunction(found.node)) })
        }
      }
      ts.forEachChild(n, visit)
    }
    visit(node)
    return out
  }

  const ownCode = own.statements.filter(st => !ts.isImportDeclaration(st) && !renames(st))
  const reached = new Set<ts.Statement>()
  const from = ownCode.map((node): Declared => ({ path: testPath, node }))
  /** Everything named from some code on, the nearest first. */
  const follow = (starts: readonly Declared[], take: (d: { called: boolean }) => boolean): Declared[] => {
    const all: Declared[] = []
    for (let front = starts; front.length > 0;) {
      const next: Declared[] = []
      for (const d of front) {
        for (const n of namedIn(d.path, d.node)) {
          if (n.path === testPath || reached.has(n.node) || !take(n)) continue
          reached.add(n.node)
          next.push(n)
        }
      }
      all.push(...next)
      front = next
    }
    return all
  }
  const called = follow(from, n => n.called)
  const near = new Map([...from, ...called].flatMap(d => namedIn(d.path, d.node)).filter(n => n.path !== testPath && !reached.has(n.node) && !isFunction(n.node)).map(n => [n.node, n]))
  const code = new Map<ts.Statement, string>()
  const codeOf = (st: ts.Statement): string => {
    const text = code.get(st) ?? printed(st)
    code.set(st, text)
    return text
  }
  const constants = [...near.values()].sort((a, b) => codeOf(a.node).length - codeOf(b.node).length)
  for (const d of constants) reached.add(d.node)
  const rest = follow([...from, ...called, ...constants], () => true)

  /** What stands above a file's code: its path, and what it gives another
   * name. */
  const heading = (path: string): string => [`// ${path}`, ...(graph.sourceOf(path)?.statements ?? []).filter(st => {
    const from = ts.isImportDeclaration(st) || ts.isExportDeclaration(st) ? st.moduleSpecifier : undefined
    const to = from ? graph.resolve(path, (from as ts.StringLiteral).text) : undefined
    return renames(st) && (!to || (to.kind === 'file' && graph.sourceOf(to.path) !== null))
  }).map(codeOf)].join('\n')
  const byFile = new Map<string, string[]>([[testPath, [heading(testPath), ...ownCode.map(codeOf)]]])
  let used = byFile.get(testPath)!.reduce((n, text) => n + text.length + 1, 0)
  if (used > maxChars) return undefined
  const leftOut: string[] = []
  for (const d of [...called, ...constants, ...rest]) {
    // With the files it was found through, where one gives another name.
    const heads = [...new Set([...through.get(d.node)!, d.path])].filter(path => !byFile.has(path)).map(path => [path, heading(path)] as const)
      .filter(([path, head]) => path === d.path || head.includes('\n'))
    const more = heads.reduce((n, [, head]) => n + head.length + 2, codeOf(d.node).length + 2)
    if (used + more > maxChars) {
      leftOut.push(nameOf(d.node))
      continue
    }
    used += more
    for (const [path, head] of heads) byFile.set(path, [head])
    byFile.get(d.path)!.push(codeOf(d.node))
  }
  return { text: [...byFile.values()].map(parts => parts.join('\n')).join('\n\n'), leftOut }
}
