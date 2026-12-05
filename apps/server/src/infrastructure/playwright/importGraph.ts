/**
 * importGraph — which files a team's code files reach through their
 * imports, worked out from the files' text alone, never by running them.
 *
 * One reading of imports for everything that needs it: the import of a
 * team's suite from a zip, and the run and healing, which read the same
 * files from a run folder. It works over files in memory, so a zip and a
 * folder on disk read the same way.
 *
 * **What counts as an import.** `import`, `export ... from`, `import x =
 * require()`, `require()` and `import()` with a plain text path. A
 * type-only import (`import type`, or a list of `type` names) is left out:
 * it is gone when the code runs, so it needs neither a file nor a package.
 * That is why the imports are read from the parsed file rather than with
 * `ts.preProcessFile`, which lists type-only imports too.
 *
 * **How a path is found.** As TypeScript and Playwright find it: a
 * relative path tries the file, the usual extensions, a `.js` written for
 * a `.ts` file, and `index` files. A `#name` follows the nearest
 * `package.json`'s `imports`, as Node does. Any other name goes to the
 * importing file's nearest `tsconfig.json` or `jsconfig.json`, or to the
 * one the suite's config names (`extends` is followed inside the folder):
 * its `paths`, an exact key first, else the wildcard key with the longest
 * prefix that finds a file, read from `baseUrl` when set or else from the
 * folder of the tsconfig that sets `paths`; then `baseUrl` itself.
 *
 * **What is left: a package, or the team's own code.** A team's upload may
 * lack the tsconfig its imports rely on, so a name that isn't found above
 * is not a package by default. Taking it for one lost a suite's helpers in
 * silence. In this order:
 *
 *   - Playwright's own packages, and a name a `package.json` at or above
 *     the file lists with a version, are packages.
 *   - One a `paths` key claims is missing, before any guess: another file
 *     with that path can be the wrong one. A key that leads only to
 *     declaration files describes a package instead.
 *   - A path of two or more parts, or `@/` and `~/` ones, that finds
 *     exactly one file is that file: from each folder at or above the
 *     importing file, and from after the name of the top folder the paths
 *     leave out. Never a scoped name, which a real package can have.
 *   - The team's own code that isn't found is missing, never a package: a
 *     name no package can have, one that starts with a folder the team's
 *     files are in, a scoped name that finds a file without its `@`, and
 *     one that finds more than one file.
 *   - Anything else is taken for a package, and `listed` says it isn't
 *     backed by a `package.json`.
 *
 * Infrastructure, beside the rest of the Playwright code: it is about a
 * suite's TypeScript and JavaScript files, and knows nothing about tests
 * or variants. Its own module, apart from reading a suite's config, so the
 * run and healing can use it without that.
 */
import ts from 'typescript'
import * as path from 'node:path'
import { isBuiltin } from 'node:module'

const posix = path.posix

/** Files by their path from the folder's root, with forward slashes. */
export interface GraphFolder {
  readonly paths: ReadonlySet<string>
  /** A file's text, or null when it isn't text (or isn't there). */
  text(filePath: string): string | null
}

/** Where one import leads. `builtin` is Node's own, or another runtime's
 * (`bun:test`). A package that isn't `listed` is a guess: no
 * `package.json` in the folder names it. */
export type Resolved =
  | { kind: 'file'; path: string }
  | { kind: 'builtin' }
  | { kind: 'package'; specifier: string; listed: boolean }
  | { kind: 'missing'; specifier: string }

/** A declaration file: types only, so it never stands for the code an
 * import runs. */
const DECLARATION = /\.d\.[cm]?ts$/

/** The extensions a file is read as code with. */
export const CODE_EXTENSIONS: ReadonlySet<string> = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'])

/** Whether a file is code the graph reads imports from. Declaration files
 * hold only types. */
export function isCodeFile(filePath: string): boolean {
  return CODE_EXTENSIONS.has(posix.extname(filePath)) && !DECLARATION.test(filePath)
}

/** Extensions tried after a path that names none, in the order Playwright's
 * own resolver tries them (`kExtLookups` in playwright's `lib/util.js`), so
 * the graph keeps the file a run executes: with `helper.js` and `helper.ts`
 * side by side, `./helper` is `helper.js`. Then `.json`, which Node finds,
 * and `.d.ts` last: a declaration file holds only types, so it never wins
 * over a file that runs, and one alone is kept so its import isn't
 * reported missing. */
const TRY_EXTENSIONS = ['.js', '.ts', '.jsx', '.tsx', '.cjs', '.mjs', '.cts', '.mts', '.json', '.d.ts']

/** For a path written with one of these extensions that isn't there, the
 * files Playwright tries instead, in its order: ESM code writes `.js` for
 * a `.ts` file. Such a path is never tried with an extension added. */
const SOURCE_FOR: Record<string, string[]> = { '.js': ['.jsx', '.ts', '.tsx'], '.jsx': ['.tsx'], '.cjs': ['.cts'], '.mjs': ['.mts'] }

function scriptKindOf(filePath: string): ts.ScriptKind {
  const ext = posix.extname(filePath)
  if (ext === '.tsx') return ts.ScriptKind.TSX
  if (ext === '.jsx') return ts.ScriptKind.JSX
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return ts.ScriptKind.JS
  return ts.ScriptKind.TS
}

/** Parse one file. Never throws: a file with mistakes parses as far as it
 * can. */
export function parseCode(filePath: string, text: string): ts.SourceFile {
  return ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, scriptKindOf(filePath))
}

/** A plain text value, with `(…)`, `as` and `satisfies` taken off. */
function textValue(e: ts.Expression): string | null {
  let u = e
  while (ts.isParenthesizedExpression(u) || ts.isAsExpression(u) || ts.isSatisfiesExpression(u)) u = u.expression
  return ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u) ? u.text : null
}

/** The imports a file needs when it runs, in the order written. */
export function importsIn(sf: ts.SourceFile): string[] {
  const out: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause
      const typeOnly = !!clause && (clause.isTypeOnly || (!clause.name && !!clause.namedBindings
        && ts.isNamedImports(clause.namedBindings) && clause.namedBindings.elements.length > 0
        && clause.namedBindings.elements.every(el => el.isTypeOnly)))
      if (!typeOnly) out.push(node.moduleSpecifier.text)
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      // `export type { A } from` and `export { type A, type B } from` are
      // both gone when the code runs; a list with one value in it is not.
      const clause = node.exportClause
      const typeOnly = node.isTypeOnly || (!!clause && ts.isNamedExports(clause)
        && clause.elements.length > 0 && clause.elements.every(el => el.isTypeOnly))
      if (!typeOnly) out.push(node.moduleSpecifier.text)
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const s = textValue(node.moduleReference.expression)
      if (s !== null && !node.isTypeOnly) out.push(s)
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression
      if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require')) {
        const s = node.arguments.length > 0 ? textValue(node.arguments[0]!) : null
        if (s !== null) out.push(s)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return out
}

/** Playwright's own packages, which every suite uses. */
const PLAYWRIGHT_PACKAGES = new Set(['@playwright/test', 'playwright', 'playwright-core'])

/** The package a bare specifier names: `lodash/fp` is `lodash`'s, and
 * `@acme/kit/x` is `@acme/kit`'s. */
export function packageNameOf(specifier: string): string {
  const parts = specifier.split('/')
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!
}

/** A name npm allows for a package. Upper case is allowed: old packages
 * have it. */
const PACKAGE_NAME = /^(?:@[a-z0-9-][a-z0-9._~-]*\/)?[a-z0-9-][a-z0-9._~-]*$/i

/** A version in a `package.json` that names a folder or another of the
 * team's packages, rather than one installed from a registry. */
const LOCAL_VERSION = /^(?:workspace|file|link|portal):/

/** The parts of a `package.json` that say what is installed. */
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const

/** A path inside the folder, or null when it climbs out. `''` is the root. */
export function insideFolder(p: string): string | null {
  const n = posix.normalize(p)
  if (n === '.' || n === './') return ''
  if (n === '..' || n.startsWith('../') || n.startsWith('/')) return null
  return n.replace(/^\.\//, '').replace(/\/$/, '')
}

/** A file's folder, `''` at the root. */
export function folderOf(filePath: string): string {
  const d = posix.dirname(filePath)
  return d === '.' ? '' : d
}

/** A path under a folder, `''` being the root. */
export function underFolder(dir: string, rel: string): string {
  return dir === '' ? rel : `${dir}/${rel}`
}

/** How a `paths` or `imports` key matches a name: how much of it is
 * written out, and what its `*` stands for. An exact key beats any other. */
function patternMatch(pattern: string, specifier: string): { prefix: number; star: string } | null {
  const at = pattern.indexOf('*')
  if (at < 0) return pattern === specifier ? { prefix: Infinity, star: '' } : null
  const prefix = pattern.slice(0, at)
  const suffix = pattern.slice(at + 1)
  return specifier.length >= prefix.length + suffix.length && specifier.startsWith(prefix) && specifier.endsWith(suffix)
    ? { prefix: prefix.length, star: specifier.slice(prefix.length, specifier.length - suffix.length) }
    : null
}

/** The path settings that apply to a file, from its nearest tsconfig. */
interface TsSettings {
  /** The tsconfig and the ones it extends inside the folder, nearest first. */
  files: string[]
  baseUrl?: string
  paths?: ReadonlyArray<{ pattern: string; targets: readonly string[] }>
  /** Where `paths` targets are read from. */
  pathsBase?: string
  /** It, or one it extends, couldn't be read. */
  problem?: boolean
}

/** A folder's import graph, with what it has read kept. */
export interface ImportGraph {
  readonly folder: GraphFolder
  /** A code file, parsed once, or null when it isn't code or isn't text. */
  sourceOf(filePath: string): ts.SourceFile | null
  /** Where one import from a file leads. */
  resolve(from: string, specifier: string): Resolved
  /** Each import a code file makes, and where it leads. */
  importsOf(filePath: string): Array<{ specifier: string; resolved: Resolved }>
  /** Every file a file reaches, through imports of imports, nearest first:
   * by how many imports away, and in the order written within one step.
   * Without the file itself. */
  reachedFrom(filePath: string): string[]
  /** The files that reach this one, through any chain of helpers: only
   * the graph's specs when it was given some, else every code file.
   * Sorted, without the file itself. */
  usersOf(filePath: string): string[]
  /** The bare package specifiers the folder's code files import, sorted. */
  bareImports(): string[]
  /** The tsconfig files that apply to these files: each one's nearest,
   * with the ones it extends inside the folder. Sorted. */
  tsconfigsFor(paths: readonly string[]): string[]
  /** Whether the settings imports rely on couldn't all be read for any of
   * these files: a tsconfig that isn't valid, one that extends a file the
   * folder lacks, or the one the suite's config names, when it isn't here.
   * A parent from a package doesn't count: its `paths` are read from its
   * own folder, so they never name the team's files. */
  tsconfigProblemFor(paths: readonly string[]): boolean
  /** The `package.json` files at or above these files. Sorted. */
  packageJsonsFor(paths: readonly string[]): string[]
}

/** What a graph is asked for besides its files. `specs` are the test
 * files, the only ones `usersOf` returns when given. */
export interface ImportGraphOptions {
  specs?: readonly string[]
  /** The folder the files came in, when their paths leave it out: a zip of
   * a `tests` folder holds `e2e/a.ts`, imported as `tests/e2e/a`. */
  topFolder?: string
  /** The one tsconfig every file uses, when the suite's config names it.
   * Ignored when the folder lacks it. */
  tsconfig?: string
}

/** The import graph of files in memory. */
export function importGraphOf(
  files: ReadonlyArray<{ path: string; content: string }>,
  opts: ImportGraphOptions = {},
): ImportGraph {
  const texts = new Map(files.map(f => [f.path, f.content]))
  return importGraphOver({ paths: new Set(texts.keys()), text: p => texts.get(p) ?? null }, opts)
}

/** The import graph of a folder whose files may not all be text. */
export function importGraphOver(folder: GraphFolder, opts: ImportGraphOptions = {}): ImportGraph {
  const specs = opts.specs ? new Set(opts.specs) : null
  const has = (p: string) => folder.paths.has(p)
  const sources = new Map<string, ts.SourceFile | null>()
  const edges = new Map<string, Array<{ specifier: string; resolved: Resolved }>>()
  const tsByDir = new Map<string, TsSettings | null>()
  const tsByFile = new Map<string, TsSettings>()
  const packageJsons = new Map<string, Record<string, unknown> | null>()
  let folders: Set<string> | null = null

  const sourceOf = (p: string): ts.SourceFile | null => {
    if (!sources.has(p)) {
      const text = isCodeFile(p) ? folder.text(p) : null
      sources.set(p, text === null ? null : parseCode(p, text))
    }
    return sources.get(p)!
  }

  const loadTsconfig = (file: string, seen: Set<string>): TsSettings => {
    const cached = tsByFile.get(file)
    if (cached) return cached
    if (seen.has(file)) return { files: [] }
    seen.add(file)
    const text = folder.text(file)
    const parsed = text === null ? undefined : ts.parseConfigFileTextToJson(file, text)
    const json = parsed && !parsed.error ? parsed.config as { extends?: unknown; compilerOptions?: Record<string, unknown> } : undefined
    let problem = json === undefined
    const dir = folderOf(file)
    // What the extended configs set, later ones over earlier ones.
    let inherited: TsSettings = { files: [] }
    const parents = json ? (Array.isArray(json.extends) ? json.extends : json.extends !== undefined ? [json.extends] : []) : []
    for (const e of parents) {
      // A package's tsconfig (`@tsconfig/node20`) isn't in the folder.
      if (typeof e !== 'string' || !/^\.{1,2}\//.test(e)) continue
      const base = insideFolder(underFolder(dir, e))
      const found = base === null ? null : has(base) ? base : has(`${base}.json`) ? `${base}.json` : null
      if (found === null) {
        problem = true
        continue
      }
      const parent = loadTsconfig(found, seen)
      if (parent.problem) problem = true
      inherited = {
        files: [...inherited.files, ...parent.files],
        ...((parent.baseUrl ?? inherited.baseUrl) !== undefined ? { baseUrl: parent.baseUrl ?? inherited.baseUrl } : {}),
        ...(parent.paths ? { paths: parent.paths, pathsBase: parent.pathsBase } : inherited.paths ? { paths: inherited.paths, pathsBase: inherited.pathsBase } : {}),
      }
    }
    const opts = json?.compilerOptions ?? {}
    const baseUrl = typeof opts.baseUrl === 'string' ? insideFolder(underFolder(dir, opts.baseUrl)) ?? undefined : inherited.baseUrl
    let paths = inherited.paths
    let pathsDir = inherited.pathsBase
    if (opts.paths && typeof opts.paths === 'object') {
      paths = Object.entries(opts.paths as Record<string, unknown>).map(([pattern, targets]) => ({
        pattern,
        targets: Array.isArray(targets) ? targets.filter((t): t is string => typeof t === 'string') : [],
      }))
      pathsDir = dir
    }
    const result: TsSettings = {
      files: [file, ...inherited.files.filter(f => f !== file)],
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      // `paths` are read from `baseUrl` when one is set, else from the
      // folder of the tsconfig that set them.
      ...(paths ? { paths, pathsBase: baseUrl ?? pathsDir ?? dir } : {}),
      ...(problem ? { problem } : {}),
    }
    tsByFile.set(file, result)
    return result
  }

  const tsconfigOf = (filePath: string): TsSettings | null => {
    if (opts.tsconfig !== undefined && has(opts.tsconfig)) return loadTsconfig(opts.tsconfig, new Set())
    let dir = folderOf(filePath)
    const walked: string[] = []
    let found: TsSettings | null = null
    for (;;) {
      if (tsByDir.has(dir)) {
        found = tsByDir.get(dir)!
        break
      }
      walked.push(dir)
      // In Playwright's order: a jsconfig counts where there's no tsconfig.
      const candidate = ['tsconfig.json', 'jsconfig.json'].map(n => underFolder(dir, n)).find(has)
      if (candidate) {
        found = loadTsconfig(candidate, new Set())
        break
      }
      if (dir === '') break
      dir = folderOf(dir)
    }
    for (const d of walked) tsByDir.set(d, found)
    return found
  }

  /** A file for a path that may leave out its extension or name a folder. */
  const fileAt = (p: string | null): string | null => {
    if (p === null) return null
    if (has(p)) return p
    const ext = posix.extname(p)
    const swaps = SOURCE_FOR[ext]
    if (swaps) {
      for (const alt of swaps) {
        const swapped = p.slice(0, -ext.length) + alt
        if (has(swapped)) return swapped
      }
    } else {
      for (const e of TRY_EXTENSIONS) if (has(p + e)) return p + e
    }
    for (const e of TRY_EXTENSIONS) if (has(underFolder(p, `index${e}`))) return underFolder(p, `index${e}`)
    return null
  }

  /** A file's folder and every one above it, nearest first, `''` last. */
  const foldersAbove = (filePath: string): string[] => {
    const out: string[] = []
    for (let dir = folderOf(filePath); ; dir = folderOf(dir)) {
      out.push(dir)
      if (dir === '') return out
    }
  }

  /** Whether the folder holds any file under this one. */
  const isFolder = (dir: string): boolean => {
    if (!folders) {
      folders = new Set()
      for (const p of folder.paths) for (let d = folderOf(p); d !== ''; d = folderOf(d)) folders.add(d)
    }
    return folders.has(dir)
  }

  const packageJsonIn = (dir: string): Record<string, unknown> | null => {
    const at = underFolder(dir, 'package.json')
    if (!packageJsons.has(at)) {
      let json: unknown = null
      try {
        json = JSON.parse(folder.text(at) ?? 'null')
      } catch {
        // Not JSON: it says nothing about what is installed.
      }
      packageJsons.set(at, json !== null && typeof json === 'object' && !Array.isArray(json) ? json as Record<string, unknown> : null)
    }
    return packageJsons.get(at)!
  }

  /** Whether a `package.json` at or above the file lists a package as
   * installed from a registry. */
  const isListed = (from: string, name: string): boolean => foldersAbove(from).some((dir) => {
    const json = packageJsonIn(dir)
    return json !== null && DEPENDENCY_FIELDS.some((field) => {
      const versions = json[field]
      const version = versions !== null && typeof versions === 'object' ? (versions as Record<string, unknown>)[name] : undefined
      return typeof version === 'string' && !LOCAL_VERSION.test(version)
    })
  })

  /** Where a `#name` leads, by the nearest `package.json`'s `imports`, as
   * Node picks it: the first condition that applies decides, and a target
   * that isn't there is missing, never swapped for another condition's. */
  const resolveHash = (from: string, specifier: string): Resolved => {
    const dir = foldersAbove(from).find(d => packageJsonIn(d) !== null)
    const json = dir === undefined ? null : packageJsonIn(dir)
    const imports = json?.['imports']
    if (dir === undefined || !json || imports === null || typeof imports !== 'object') return { kind: 'missing', specifier }
    const ext = posix.extname(from)
    const esm = ext === '.mjs' || ext === '.mts' || (ext !== '.cjs' && ext !== '.cts' && json['type'] === 'module')
    const conditions = new Set(['default', 'node', 'module-sync', esm ? 'import' : 'require'])
    const at = (target: unknown, star: string): Resolved | undefined => {
      if (typeof target === 'string') {
        const path = target.replaceAll('*', star)
        if (isBuiltin(path)) return { kind: 'builtin' }
        if (!path.startsWith('./')) return { kind: 'package', specifier: path, listed: true }
        const f = fileAt(insideFolder(underFolder(dir, path)))
        return f ? { kind: 'file', path: f } : { kind: 'missing', specifier }
      }
      if (target === null || typeof target !== 'object') return { kind: 'missing', specifier }
      for (const [key, inner] of Object.entries(target)) {
        if (!Array.isArray(target) && !conditions.has(key)) continue
        const found = at(inner, star)
        if (found) return found
      }
      return undefined
    }
    let best: { target: unknown; prefix: number; star: string } | null = null
    for (const [key, target] of Object.entries(imports as Record<string, unknown>)) {
      const m = patternMatch(key, specifier)
      if (m && (!best || m.prefix > best.prefix)) best = { target, ...m }
    }
    return (best && at(best.target, best.star)) ?? { kind: 'missing', specifier }
  }

  /** The files a path written from some folder above could name: from each
   * folder at or above the importing file, and from after the top folder's
   * name where the path holds it. */
  const filesNamed = (from: string, written: string): Set<string> => {
    const out = new Set<string>()
    const add = (p: string | null) => {
      const f = fileAt(p)
      if (f !== null && !DECLARATION.test(f)) out.add(f)
    }
    for (const dir of foldersAbove(from)) add(insideFolder(underFolder(dir, written)))
    const parts = written.split('/')
    if (opts.topFolder !== undefined) {
      parts.forEach((part, i) => {
        if (part === opts.topFolder && i < parts.length - 1) add(insideFolder(parts.slice(i + 1).join('/')))
      })
    }
    return out
  }

  const resolve = (from: string, specifier: string): Resolved => {
    if (isBuiltin(specifier)) return { kind: 'builtin' }
    if (specifier === '.' || specifier === '..' || specifier.startsWith('./') || specifier.startsWith('../')) {
      const f = fileAt(insideFolder(underFolder(folderOf(from), specifier)))
      return f ? { kind: 'file', path: f } : { kind: 'missing', specifier }
    }
    if (specifier.startsWith('/')) return { kind: 'missing', specifier }
    // Another runtime's own (`bun:test`), or an address.
    if (/^[a-z][a-z0-9+.-]*:/i.test(specifier)) return { kind: 'builtin' }
    if (specifier.startsWith('#')) return resolveHash(from, specifier)

    const tsc = tsconfigOf(from)
    // The key that claims the name: the one with the most of it written
    // out, whether or not it finds a file. A lone `*` matches every package
    // too, so it claims nothing.
    let claim: { prefix: number; says: 'missing' | 'declared' | 'installed' } | null = null
    let aliased: { path: string; prefix: number } | null = null
    for (const p of tsc?.paths ?? []) {
      const m = patternMatch(p.pattern, specifier)
      if (!m) continue
      let runs: string | null = null
      // Only declaration files, or only node_modules: a package's.
      let declared = p.targets.length > 0
      const installed = p.targets.length > 0 && p.targets.every(t => t.split('/').includes('node_modules'))
      for (const target of p.targets) {
        const written = target.replace('*', m.star)
        const f = fileAt(insideFolder(underFolder(tsc!.pathsBase ?? '', written)))
        const declares = DECLARATION.test(f ?? written)
        if (!declares) declared = false
        if (f !== null && !declares) runs ??= f
      }
      if (p.pattern !== '*' && (!claim || m.prefix > claim.prefix)) {
        claim = { prefix: m.prefix, says: installed ? 'installed' : declared ? 'declared' : 'missing' }
      }
      if (runs !== null && (!aliased || m.prefix > aliased.prefix)) aliased = { path: runs, prefix: m.prefix }
    }
    if (aliased) return { kind: 'file', path: aliased.path }
    if (tsc?.baseUrl !== undefined) {
      const f = fileAt(insideFolder(underFolder(tsc.baseUrl, specifier)))
      if (f && !DECLARATION.test(f)) return { kind: 'file', path: f }
    }

    const name = packageNameOf(specifier)
    if (PLAYWRIGHT_PACKAGES.has(name) || isListed(from, name)) return { kind: 'package', specifier, listed: true }
    if (claim) return claim.says === 'missing' ? { kind: 'missing', specifier } : { kind: 'package', specifier, listed: claim.says === 'installed' }

    const missing: Resolved = { kind: 'missing', specifier }
    const marked = /^[@~]\/(.+)$/.exec(specifier)?.[1]
    const scoped = marked === undefined && specifier.startsWith('@')
    const parts = specifier.split('/')
    if (marked !== undefined || (!scoped && parts.length >= 2)) {
      const files = filesNamed(from, marked ?? specifier)
      if (files.size === 1) return { kind: 'file', path: [...files][0]! }
      if (files.size > 1) return missing
    }
    const ownCode = marked !== undefined
      || !PACKAGE_NAME.test(name)
      || (!scoped && parts.length >= 2
        && (parts[0] === opts.topFolder || foldersAbove(from).some(dir => isFolder(underFolder(dir, parts[0]!)))))
      || (scoped && parts.length >= 2 && filesNamed(from, specifier.slice(1)).size > 0)
    return ownCode ? missing : { kind: 'package', specifier, listed: false }
  }

  const importsOf = (filePath: string): Array<{ specifier: string; resolved: Resolved }> => {
    let e = edges.get(filePath)
    if (!e) {
      const sf = sourceOf(filePath)
      e = sf ? importsIn(sf).map(specifier => ({ specifier, resolved: resolve(filePath, specifier) })) : []
      edges.set(filePath, e)
    }
    return e
  }

  const reachedFrom = (filePath: string): string[] => {
    const seen = new Set<string>([filePath])
    const out: string[] = []
    const queue = [filePath]
    while (queue.length > 0) {
      for (const { resolved } of importsOf(queue.shift()!)) {
        if (resolved.kind !== 'file' || seen.has(resolved.path)) continue
        seen.add(resolved.path)
        out.push(resolved.path)
        queue.push(resolved.path)
      }
    }
    return out
  }

  let users: Map<string, Set<string>> | null = null
  const usersOf = (filePath: string): string[] => {
    if (!users) {
      // Each file's direct importers, then walked back.
      const direct = new Map<string, Set<string>>()
      for (const p of folder.paths) {
        if (!isCodeFile(p)) continue
        for (const { resolved } of importsOf(p)) {
          if (resolved.kind !== 'file') continue
          if (!direct.has(resolved.path)) direct.set(resolved.path, new Set())
          direct.get(resolved.path)!.add(p)
        }
      }
      users = direct
    }
    // Walked back through every importer, helpers included, so a spec
    // that reaches the file through a chain of helpers is found; only the
    // specs are returned when the graph has them.
    const seen = new Set<string>([filePath])
    const out: string[] = []
    const queue = [filePath]
    while (queue.length > 0) {
      for (const u of users.get(queue.shift()!) ?? []) {
        if (seen.has(u)) continue
        seen.add(u)
        if (!specs || specs.has(u)) out.push(u)
        queue.push(u)
      }
    }
    return out.sort()
  }

  return {
    folder,
    sourceOf,
    resolve,
    importsOf,
    reachedFrom,
    usersOf,
    bareImports() {
      const out = new Set<string>()
      for (const p of folder.paths) {
        if (!isCodeFile(p)) continue
        for (const { resolved } of importsOf(p)) if (resolved.kind === 'package') out.add(resolved.specifier)
      }
      return [...out].sort()
    },
    tsconfigsFor(paths) {
      const out = new Set<string>()
      for (const p of paths) for (const f of tsconfigOf(p)?.files ?? []) out.add(f)
      return [...out].sort()
    },
    tsconfigProblemFor(paths) {
      if (opts.tsconfig !== undefined && !has(opts.tsconfig)) return true
      return paths.some(p => tsconfigOf(p)?.problem === true)
    },
    packageJsonsFor(paths) {
      const out = new Set<string>()
      for (const p of paths) {
        for (const dir of foldersAbove(p)) {
          const at = underFolder(dir, 'package.json')
          if (has(at)) out.add(at)
        }
      }
      return [...out].sort()
    },
  }
}

/**
 * The bare import specifiers of a source's code files: every import taken
 * for a package. Sorted, each once. Pass the tsconfig and package.json
 * files with the code, or the team's own code may read as packages.
 */
export function bareImportsOf(files: ReadonlyArray<{ path: string; content: string }>): string[] {
  return importGraphOf(files).bareImports()
}
