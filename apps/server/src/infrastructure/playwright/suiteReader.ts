/**
 * suiteReader — read a team's own Playwright suite without running any of
 * it: its config's projects, the test files each project finds, and what
 * every file reaches through its imports.
 *
 * **Why it never runs their code.** The import happens on the server, and
 * a team's config can run anything when it loads. So the config is read
 * with the TypeScript compiler's parser, as text. Only the parts that pick
 * files must be plain values: a project's `name`, and `testDir`,
 * `testMatch`, `testIgnore`, `dependencies` and `teardown`, at the top
 * level or on a project. Anything else in one of those, such as a variable,
 * a function call or a condition, refuses the config with the field's name
 * ({@link SuiteConfigRefused}), because guessing would import other files
 * than the ones the run then picks. Other settings, such as `use`, may be
 * anything: only the run reads them, inside the run folder.
 *
 * **What a file reaches.** Through the import graph (`importGraph.ts`),
 * the one reading of imports the zip's read and each round of the proposer
 * share. On top of the graph, this reads what
 * each reached file does that decides whether a test can run here: the
 * settings it reads (`process.env.NAME`, `process.env['NAME']`, and names
 * taken from `process.env` at once), a screenshot or snapshot comparison,
 * and a read from the working folder (`process.cwd()`, or an `fs` read of
 * a relative path), which is the run's folder rather than the suite's.
 *
 * **Matching files to a project.** As Playwright does: under the project's
 * test folder, never inside `node_modules`, with a test file extension,
 * not ignored, and matched. Its default pattern is
 * `**\/*.@(spec|test).?(c|m)[jt]s?(x)`. Globs are matched with Node's own
 * `path.matchesGlob` (no glob package is a dependency of the server), with
 * no case and with names that start with a dot included, which is how
 * Playwright calls its matcher. A regular expression is tested against the
 * file's path from the folder's root, with a leading `/`, where Playwright
 * tests the full path on disk; an unanchored pattern, which is the usual
 * kind, reads the same either way.
 *
 * Infrastructure, beside the config generator: reading a Playwright suite
 * is Playwright knowledge, and nothing here knows about tests, variants or
 * imports. The proposer's reader of a suite (`readSuiteForProposals`)
 * decides what to keep. The rejected alternative, loading the config with
 * Playwright's own loader, runs the team's code on the server.
 */
import ts from 'typescript'
import * as path from 'node:path'
import {
  folderOf,
  importGraphOver,
  insideFolder,
  isCodeFile,
  parseCode,
  underFolder,
  type GraphFolder,
  type ImportGraph,
} from './importGraph.js'

export { bareImportsOf, isCodeFile } from './importGraph.js'

const posix = path.posix

// ── The folder ─────────────────────────────────────────────────────────

/** A suite's files, by their path from its root with forward slashes. */
export type SuiteFolder = GraphFolder

/** A folder from its files. `content` is null for a file that isn't text. */
export function suiteFolder(files: Iterable<{ path: string; content: string | null }>): SuiteFolder {
  const texts = new Map<string, string | null>()
  for (const f of files) texts.set(f.path, f.content)
  return { paths: new Set(texts.keys()), text: p => texts.get(p) ?? null }
}

/** A Playwright config's file name, in any folder. */
export const CONFIG_FILE = /(?:^|\/)playwright\.config\.(?:ts|js|mts|mjs|cts|cjs)$/

/** The Playwright configs in a folder, nearest the root first, then by
 * name. Never one inside `node_modules`. */
export function findConfigs(paths: Iterable<string>): string[] {
  return [...paths]
    .filter(p => CONFIG_FILE.test(p) && !p.split('/').includes('node_modules'))
    .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))
}

// ── The config ─────────────────────────────────────────────────────────

/** A `testMatch` or `testIgnore` entry: a glob, or a regular expression. */
export type FilePattern = { glob: string } | { regex: { source: string; flags: string } }

export interface SuiteProject {
  name: string
  /** As written, relative to the config's folder. */
  testDir?: string
  testMatch?: FilePattern[]
  testIgnore?: FilePattern[]
  dependencies: string[]
  teardown?: string
}

export interface SuiteConfig {
  /** The config's path in the folder. */
  path: string
  testDir?: string
  testMatch?: FilePattern[]
  testIgnore?: FilePattern[]
  projects: SuiteProject[]
  /** Top-level settings a run of the suite's project leaves out, in this
   * order, when the config sets them: `webServer`, `globalSetup`,
   * `globalTeardown`, `reporter`. */
  unusedSettings: string[]
}

/** The top-level settings a run leaves out, in the order they're named. */
const UNUSED_SETTINGS = ['webServer', 'globalSetup', 'globalTeardown', 'reporter'] as const

/** The packages Playwright's own `test` comes from. */
const PLAYWRIGHT_TEST = new Set(['@playwright/test', 'playwright/test'])

/** Other tools whose `test` a file can import. Their tests are never the
 * suite's. */
const OTHER_TEST_TOOLS = new Set(['@jest/globals', 'vitest', 'node:test', 'bun:test'])

/** What a file takes from one of them to write its tests. */
const OTHER_TOOLS_OWN = new Set(['test', 'it', 'describe', 'suite'])

/** A config that can't be read without running it. The message is plain,
 * names the field, and says what to write instead. */
export class SuiteConfigRefused extends Error {
  constructor(message: string, readonly field?: string) {
    super(message)
    this.name = 'SuiteConfigRefused'
  }
}

/** The forms a config may take, in words, for a refusal. */
const CONFIG_FORMS = 'export default defineConfig({ ... }), export default { ... } or module.exports = { ... }'

/** Playwright's own default test file pattern. */
export const DEFAULT_TEST_MATCH = '**/*.@(spec|test).?(c|m)[jt]s?(x)'

/** The extensions Playwright collects test files with. */
const TEST_EXTENSIONS = new Set(['.js', '.ts', '.mjs', '.mts', '.cjs', '.cts', '.jsx', '.tsx', '.mjsx', '.mtsx', '.cjsx', '.ctsx'])

/** An expression with `(…)`, `as`, `satisfies` and `<T>` taken off. */
function unwrap(e: ts.Expression): ts.Expression {
  for (;;) {
    if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isTypeAssertionExpression(e)) e = e.expression
    else return e
  }
}

/** The object a config file exports, or a refusal. */
function exportedObject(sf: ts.SourceFile): ts.ObjectLiteralExpression {
  let exported: ts.Expression | undefined
  for (const s of sf.statements) {
    if (ts.isExportAssignment(s)) exported = s.expression
    else if (ts.isExpressionStatement(s) && ts.isBinaryExpression(s.expression)
      && s.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isPropertyAccessExpression(s.expression.left)
      && ts.isIdentifier(s.expression.left.expression) && s.expression.left.expression.text === 'module'
      && s.expression.left.name.text === 'exports') {
      exported = s.expression.right
    }
  }
  if (!exported) throw new SuiteConfigRefused(`Its config exports nothing OttoTester can read. Write it as ${CONFIG_FORMS}.`)
  let e = unwrap(exported)
  // `const config = defineConfig({...}); export default config` is the same
  // config, named first.
  if (ts.isIdentifier(e)) {
    const name = e.text
    const decl = sf.statements
      .filter(ts.isVariableStatement)
      .filter(v => (v.declarationList.flags & ts.NodeFlags.Const) !== 0)
      .flatMap(v => [...v.declarationList.declarations])
      .find(d => ts.isIdentifier(d.name) && d.name.text === name)
    if (decl?.initializer) e = unwrap(decl.initializer)
  }
  if (ts.isCallExpression(e)) {
    const callee = e.expression
    const isDefine = (ts.isIdentifier(callee) && callee.text === 'defineConfig')
      || (ts.isPropertyAccessExpression(callee) && callee.name.text === 'defineConfig')
    const arg = e.arguments.length === 1 ? unwrap(e.arguments[0]!) : undefined
    if (isDefine && arg && ts.isObjectLiteralExpression(arg)) return arg
  }
  if (ts.isObjectLiteralExpression(e)) return e
  throw new SuiteConfigRefused(`OttoTester can't read its config without running it. Write it as ${CONFIG_FORMS}.`)
}

/** A property's plain name, or null for a computed one. */
function propertyName(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name) || ts.isNumericLiteral(name)) return name.text
  return null
}

/** Each named property of an object, with its value. A spread or a
 * computed name could set a field that picks files, so it refuses. */
function propertiesOf(obj: ts.ObjectLiteralExpression, where: string): Map<string, ts.Expression | 'shorthand' | 'method'> {
  const out = new Map<string, ts.Expression | 'shorthand' | 'method'>()
  for (const p of obj.properties) {
    if (ts.isSpreadAssignment(p)) {
      throw new SuiteConfigRefused(`${where} copies in other settings with "...", which could set its test folder or patterns, so OttoTester can't read it without running it. Write its settings out instead.`)
    }
    const name = p.name ? propertyName(p.name) : null
    if (name === null) {
      throw new SuiteConfigRefused(`${where} has a setting whose name is worked out when the config runs, so OttoTester can't read it without running it. Write its name out instead.`)
    }
    if (ts.isPropertyAssignment(p)) out.set(name, p.initializer)
    else if (ts.isShorthandPropertyAssignment(p)) out.set(name, 'shorthand')
    else out.set(name, 'method')
  }
  return out
}

function stringOf(e: ts.Expression): string | null {
  const u = unwrap(e)
  return ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u) ? u.text : null
}

function patternOf(e: ts.Expression): FilePattern | null {
  const s = stringOf(e)
  if (s !== null) return { glob: s }
  const u = unwrap(e)
  if (u.kind !== ts.SyntaxKind.RegularExpressionLiteral) return null
  const literal = (u as ts.RegularExpressionLiteral).text
  const end = literal.lastIndexOf('/')
  const source = literal.slice(1, end)
  const flags = literal.slice(end + 1)
  try {
    new RegExp(source, flags)
  } catch {
    return null
  }
  return { regex: { source, flags } }
}

/** One value, or a list of values, each read by `one`. Null when any of
 * it isn't a plain value. */
function listOf<T>(e: ts.Expression, one: (e: ts.Expression) => T | null): T[] | null {
  const u = unwrap(e)
  if (ts.isArrayLiteralExpression(u)) {
    const out: T[] = []
    for (const el of u.elements) {
      const v = ts.isSpreadElement(el) ? null : one(el)
      if (v === null) return null
      out.push(v)
    }
    return out
  }
  const v = one(u)
  return v === null ? null : [v]
}

/** How each field that picks files is written, for a refusal. */
const FIELD_HELP: Record<string, string> = {
  name: "plain text, such as name: 'chromium'",
  testDir: "plain text, such as testDir: './e2e'",
  testMatch: "plain text, a pattern such as /.*\\.spec\\.ts/, or a list of those",
  testIgnore: "plain text, a pattern such as /.*\\.skip\\.ts/, or a list of those",
  dependencies: "a list of project names, such as dependencies: ['setup']",
  teardown: "plain text, such as teardown: 'cleanup'",
}

/** The fields that pick files, read from one object (the top level or a
 * project). `where` names it in a refusal. */
function fileFields(props: Map<string, ts.Expression | 'shorthand' | 'method'>, where: string): {
  name?: string
  testDir?: string
  testMatch?: FilePattern[]
  testIgnore?: FilePattern[]
  dependencies?: string[]
  teardown?: string
} {
  const refuse = (field: string): never => {
    throw new SuiteConfigRefused(
      `${where} sets ${field} in a way OttoTester can't read without running the config. Write it as ${FIELD_HELP[field]}.`,
      field,
    )
  }
  const read = <T>(field: string, reader: (e: ts.Expression) => T | null): T | undefined => {
    const v = props.get(field)
    if (v === undefined) return undefined
    if (v === 'shorthand' || v === 'method') return refuse(field)
    const out = reader(v)
    return out === null ? refuse(field) : out
  }
  return {
    name: read('name', stringOf),
    testDir: read('testDir', stringOf),
    testMatch: read('testMatch', e => listOf(e, patternOf)),
    testIgnore: read('testIgnore', e => listOf(e, patternOf)),
    dependencies: read('dependencies', e => {
      const u = unwrap(e)
      return ts.isArrayLiteralExpression(u) ? listOf(u, stringOf) : null
    }),
    teardown: read('teardown', stringOf),
  }
}

/**
 * Read a config's projects and the fields that pick files, without running
 * it. Throws {@link SuiteConfigRefused} for a config in another form, a
 * file-picking field that isn't a plain value, a config with no projects,
 * or two projects with one name.
 */
export function readSuiteConfig(folder: SuiteFolder, configPath: string): SuiteConfig {
  const text = folder.text(configPath)
  if (text === null) throw new SuiteConfigRefused(`Its config, ${configPath}, can't be read.`)
  const problem = syntaxProblem(configPath, text)
  if (problem) throw new SuiteConfigRefused(`Its config, ${configPath}, has a mistake on line ${problem.line}, so it can't be read.`)
  const top = propertiesOf(exportedObject(parseCode(configPath, text)), 'Its config')
  const own = fileFields(top, 'Its config')

  const projectsValue = top.get('projects')
  if (projectsValue === undefined) {
    throw new SuiteConfigRefused("Its config has no projects. OttoTester runs a suite's tests in one of its projects, so add one, such as projects: [{ name: 'chromium' }].")
  }
  const list = typeof projectsValue === 'string' ? null : unwrap(projectsValue)
  if (!list || !ts.isArrayLiteralExpression(list)) {
    throw new SuiteConfigRefused(`Its config sets projects in a way OttoTester can't read without running the config. Write it as a list, such as projects: [{ name: 'chromium' }].`, 'projects')
  }
  const projects: SuiteProject[] = []
  list.elements.forEach((el, i) => {
    const obj = ts.isSpreadElement(el) ? null : unwrap(el)
    if (!obj || !ts.isObjectLiteralExpression(obj)) {
      throw new SuiteConfigRefused(`Project ${i + 1} in its config isn't written out, so OttoTester can't read it without running the config. Write it as { name: '...', ... }.`, 'projects')
    }
    const where = `Project ${i + 1} in its config`
    const props = propertiesOf(obj, where)
    // Its name first, so a refusal of its other fields can name it.
    const named = fileFields(new Map([...props].filter(([k]) => k === 'name')), where)
    if (named.name === undefined) {
      throw new SuiteConfigRefused(`${where} has no name. Give it one, such as name: 'chromium'.`, 'name')
    }
    const fields = fileFields(props, `The project "${named.name}" in its config`)
    if (projects.some(p => p.name === named.name)) {
      throw new SuiteConfigRefused(`Its config has two projects named "${named.name}". Give each its own name.`, 'name')
    }
    projects.push({
      name: named.name,
      ...(fields.testDir !== undefined ? { testDir: fields.testDir } : {}),
      ...(fields.testMatch !== undefined ? { testMatch: fields.testMatch } : {}),
      ...(fields.testIgnore !== undefined ? { testIgnore: fields.testIgnore } : {}),
      dependencies: fields.dependencies ?? [],
      ...(fields.teardown !== undefined ? { teardown: fields.teardown } : {}),
    })
  })
  if (projects.length === 0) {
    throw new SuiteConfigRefused("Its config has no projects. OttoTester runs a suite's tests in one of its projects, so add one, such as projects: [{ name: 'chromium' }].")
  }
  // A run keeps each source in its own folder, so every test must be in
  // the folder that holds package.json.
  const outside = (testDir: string | undefined) =>
    testDir !== undefined && insideFolder(underFolder(folderOf(configPath), testDir)) === null
  const leaves = (where: string, testDir: string) => new SuiteConfigRefused(
    `${where} sets testDir to "${testDir}", which is outside the folder that holds package.json. Zip a folder that holds every test, with its package.json, and import that.`,
    'testDir',
  )
  if (outside(own.testDir)) throw leaves('Its config', own.testDir!)
  for (const p of projects) if (outside(p.testDir)) throw leaves(`The project "${p.name}" in its config`, p.testDir!)
  return {
    path: configPath,
    ...(own.testDir !== undefined ? { testDir: own.testDir } : {}),
    ...(own.testMatch !== undefined ? { testMatch: own.testMatch } : {}),
    ...(own.testIgnore !== undefined ? { testIgnore: own.testIgnore } : {}),
    projects,
    unusedSettings: UNUSED_SETTINGS.filter(s => top.has(s)),
  }
}

/** The top-level fields of a config that pick files. */
type TopLevelFields = Pick<SuiteConfig, 'testDir' | 'testMatch' | 'testIgnore'>

/**
 * The top-level fields that pick files (`testDir`, `testMatch`,
 * `testIgnore`) a config sets as plain values, each read on its own, for
 * when the rest of the config can't be read without running it. A field
 * that isn't plain, or a test folder outside the suite, is left out; a
 * config in a form the reader doesn't take gives none. `pickAll` says they
 * are all that picks its files: every one was read, and it sets no
 * projects, which a run needs and finding its tests doesn't.
 */
export function readConfigTopLevel(folder: SuiteFolder, configPath: string): { fields: TopLevelFields; pickAll: boolean } {
  const text = folder.text(configPath)
  if (text === null || syntaxProblem(configPath, text)) return { fields: {}, pickAll: false }
  let top: Map<string, ts.Expression | 'shorthand' | 'method'>
  try {
    top = propertiesOf(exportedObject(parseCode(configPath, text)), 'Its config')
  } catch {
    return { fields: {}, pickAll: false }
  }
  const out: TopLevelFields = {}
  for (const field of ['testDir', 'testMatch', 'testIgnore'] as const) {
    const value = top.get(field)
    if (value === undefined) continue
    try {
      const read = fileFields(new Map([[field, value]]), 'Its config')
      if (field === 'testDir' && read.testDir !== undefined) {
        if (insideFolder(underFolder(folderOf(configPath), read.testDir)) !== null) out.testDir = read.testDir
      } else if (field === 'testMatch' && read.testMatch) out.testMatch = read.testMatch
      else if (field === 'testIgnore' && read.testIgnore) out.testIgnore = read.testIgnore
    } catch {
      // Not a plain value: left out, so the default applies.
    }
  }
  const pickAll = !top.has('projects')
    && (['testDir', 'testMatch', 'testIgnore'] as const).every(field => !top.has(field) || out[field] !== undefined)
  return { fields: out, pickAll }
}

/** The tsconfig a config's own `tsconfig` setting names, which every file
 * then uses: its path, or null when it can't be read as plain text.
 * Undefined when the config doesn't set one, as far as can be read. */
export function configTsconfig(folder: SuiteFolder, configPath: string): string | null | undefined {
  const text = folder.text(configPath)
  if (text === null) return undefined
  let obj: ts.ObjectLiteralExpression
  try {
    obj = exportedObject(parseCode(configPath, text))
  } catch {
    return undefined
  }
  for (const p of obj.properties) {
    if (!p.name || propertyName(p.name) !== 'tsconfig') continue
    const named = ts.isPropertyAssignment(p) ? stringOf(p.initializer) : null
    return named === null ? null : insideFolder(underFolder(folderOf(configPath), named))
  }
  return undefined
}

/** The names of the projects `name` depends on, then those they depend
 * on, nearest first, without `name` itself. A name the config lacks is
 * left out; the run refuses it. */
export function setupChainOf(config: SuiteConfig, name: string): string[] {
  const byName = new Map(config.projects.map(p => [p.name, p]))
  const out: string[] = []
  const queue = [...(byName.get(name)?.dependencies ?? [])]
  while (queue.length > 0) {
    const n = queue.shift()!
    if (n === name || out.includes(n) || !byName.has(n)) continue
    out.push(n)
    queue.push(...byName.get(n)!.dependencies)
  }
  return out
}

// ── Matching files to a project ────────────────────────────────────────

/** A path with each name that starts with a dot marked, so the glob
 * matcher, which skips such names, treats them like any other. Done to
 * the pattern too, so a pattern that names a dotted folder still matches. */
function withDotsMarked(p: string): string {
  return p.replace(/(^|\/)\./g, '$1\u0001')
}

function matcherOf(patterns: readonly FilePattern[]): (filePath: string) => boolean {
  const globs = patterns.flatMap(p => 'glob' in p ? [withDotsMarked(p.glob.startsWith('**/') ? p.glob : `**/${p.glob}`).toLowerCase()] : [])
  const regexes = patterns.flatMap(p => 'regex' in p ? [new RegExp(p.regex.source, p.regex.flags)] : [])
  return (filePath) => {
    const rooted = `/${filePath}`
    for (const re of regexes) {
      re.lastIndex = 0
      if (re.test(rooted)) return true
    }
    const marked = withDotsMarked(rooted).toLowerCase()
    return globs.some(g => posix.matchesGlob(marked, g))
  }
}

/** A project's test folder in the folder, or null when it is outside. */
export function testDirOf(config: SuiteConfig, project: SuiteProject): string | null {
  return insideFolder(underFolder(folderOf(config.path), project.testDir ?? config.testDir ?? '.'))
}

/** The test files a project finds in the folder, as Playwright would. */
export function projectTestFiles(paths: Iterable<string>, config: SuiteConfig, projectName: string): string[] {
  const project = config.projects.find(p => p.name === projectName)
  if (!project) return []
  const dir = testDirOf(config, project)
  if (dir === null) return []
  const match = matcherOf(project.testMatch ?? config.testMatch ?? [{ glob: DEFAULT_TEST_MATCH }])
  const ignore = matcherOf(project.testIgnore ?? config.testIgnore ?? [])
  return [...paths]
    .filter(p => (dir === '' || p.startsWith(`${dir}/`))
      && !p.split('/').includes('node_modules')
      && TEST_EXTENSIONS.has(posix.extname(p))
      && !ignore(p) && match(p))
    .sort()
}

// ── Reading code ───────────────────────────────────────────────────────

/** What one code file does that decides whether its test runs here. */
interface CodeFacts {
  envReads: string[]
  usesScreenshots: boolean
  readsWorkingFolder: boolean
  syntaxError?: { line: number }
}

/** The first syntax mistake in a file, by line, or null. */
function syntaxProblem(filePath: string, text: string): { line: number } | null {
  const out = ts.transpileModule(text, {
    fileName: filePath,
    reportDiagnostics: true,
    compilerOptions: { allowJs: true, jsx: ts.JsxEmit.Preserve },
  })
  const d = (out.diagnostics ?? []).find(x => x.category === ts.DiagnosticCategory.Error && x.file && x.start !== undefined)
  if (!d) return null
  return { line: d.file!.getLineAndCharacterOfPosition(d.start!).line + 1 }
}

const FS_MODULES = new Set(['fs', 'node:fs', 'fs/promises', 'node:fs/promises'])

/** The `fs` calls that read a path. A relative path in one is read from
 * the working folder. */
const FS_READS = new Set([
  'readFileSync', 'readFile', 'createReadStream', 'existsSync', 'readdirSync', 'readdir',
  'statSync', 'stat', 'lstatSync', 'lstat', 'accessSync', 'access', 'openSync', 'open',
  'opendirSync', 'opendir',
])

/** Matchers that compare against a file saved beside the test, which an
 * import doesn't keep. */
const SCREENSHOT_MATCHERS = new Set(['toHaveScreenshot', 'toMatchSnapshot'])

function isProcessEnv(e: ts.Expression): boolean {
  return ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === 'process' && e.name.text === 'env'
}

function requireOf(e: ts.Expression | undefined): string | null {
  if (!e) return null
  const u = unwrap(e)
  if (ts.isCallExpression(u) && ts.isIdentifier(u.expression) && u.expression.text === 'require' && u.arguments.length === 1) {
    return stringOf(u.arguments[0]!)
  }
  return null
}

/** A plain path that is read from the working folder: text that isn't a
 * full path or an address. */
function isRelativePath(e: ts.Expression | undefined): boolean {
  if (!e) return false
  const s = stringOf(e)
  return s !== null && s !== '' && !/^(?:[\\/]|[A-Za-z]:|[a-z]+:)/.test(s)
}

/** The names `fs` and its read functions go by in one file. */
function fsNamesIn(sf: ts.SourceFile): { objects: Set<string>; functions: Set<string> } {
  const objects = new Set<string>()
  const functions = new Set<string>()
  const named = (imported: string, local: string) => {
    if (imported === 'promises' || imported === 'default') objects.add(local)
    else if (FS_READS.has(imported)) functions.add(local)
  }
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && FS_MODULES.has(node.moduleSpecifier.text)) {
      const clause = node.importClause
      if (clause?.name) objects.add(clause.name.text)
      const nb = clause?.namedBindings
      if (nb && ts.isNamespaceImport(nb)) objects.add(nb.name.text)
      if (nb && ts.isNamedImports(nb)) for (const el of nb.elements) named((el.propertyName ?? el.name).text, el.name.text)
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const s = stringOf(node.moduleReference.expression)
      if (s !== null && FS_MODULES.has(s)) objects.add(node.name.text)
    } else if (ts.isVariableDeclaration(node)) {
      const from = requireOf(node.initializer)
      if (from !== null && FS_MODULES.has(from)) {
        if (ts.isIdentifier(node.name)) objects.add(node.name.text)
        else if (ts.isObjectBindingPattern(node.name)) {
          for (const el of node.name.elements) {
            const imported = el.propertyName ? propertyName(el.propertyName) : ts.isIdentifier(el.name) ? el.name.text : null
            if (imported && ts.isIdentifier(el.name)) named(imported, el.name.text)
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return { objects, functions }
}

function factsOf(filePath: string, sf: ts.SourceFile): CodeFacts {
  const problem = syntaxProblem(filePath, sf.text)
  const fs = fsNamesIn(sf)
  const envReads = new Set<string>()
  let usesScreenshots = false
  let readsWorkingFolder = false
  const isFsRead = (callee: ts.Expression): boolean => {
    if (ts.isIdentifier(callee)) return fs.functions.has(callee.text)
    if (!ts.isPropertyAccessExpression(callee) || !FS_READS.has(callee.name.text)) return false
    const on = callee.expression
    if (ts.isIdentifier(on)) return fs.objects.has(on.text)
    // `fs.promises.readFile(...)`
    return ts.isPropertyAccessExpression(on) && on.name.text === 'promises' && ts.isIdentifier(on.expression) && fs.objects.has(on.expression.text)
  }
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer && isProcessEnv(unwrap(node.initializer)) && ts.isObjectBindingPattern(node.name)) {
      // `const { A, B } = process.env` reads A and B.
      for (const el of node.name.elements) {
        const name = el.propertyName ? propertyName(el.propertyName) : ts.isIdentifier(el.name) ? el.name.text : null
        if (name) envReads.add(name)
      }
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression
      if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)
        && callee.expression.text === 'process' && callee.name.text === 'cwd') {
        readsWorkingFolder = true
      }
      if (isFsRead(callee) && isRelativePath(node.arguments[0])) readsWorkingFolder = true
    } else if (ts.isPropertyAccessExpression(node)) {
      if (isProcessEnv(node.expression)) envReads.add(node.name.text)
      if (SCREENSHOT_MATCHERS.has(node.name.text)) usesScreenshots = true
    } else if (ts.isElementAccessExpression(node) && isProcessEnv(node.expression)) {
      const s = stringOf(node.argumentExpression)
      if (s !== null) envReads.add(s)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return {
    envReads: [...envReads].sort(),
    usesScreenshots,
    readsWorkingFolder,
    ...(problem ? { syntaxError: problem } : {}),
  }
}

/** The text after each `@scenario` in a file's comments, in order. */
function scenariosIn(sf: ts.SourceFile): string[] {
  const text = sf.text
  const seen = new Set<number>()
  const out: string[] = []
  const take = (ranges: readonly ts.CommentRange[] | undefined) => {
    for (const r of ranges ?? []) {
      if (seen.has(r.pos)) continue
      seen.add(r.pos)
      const body = text.slice(r.pos, r.end).replace(/^\/\/|^\/\*+|\*+\/$/g, '')
      for (const line of body.split(/\r?\n/)) {
        const m = /@scenario\b:?\s*(.*)$/.exec(line.replace(/^\s*\*?/, ''))
        const name = m?.[1]?.replace(/\*+\/\s*$/, '').trim()
        if (name) out.push(name)
      }
    }
  }
  // Every token, so a comment just before a closing brace is found too.
  const walk = (node: ts.Node): void => {
    take(ts.getLeadingCommentRanges(text, node.getFullStart()))
    take(ts.getTrailingCommentRanges(text, node.getEnd()))
    for (const child of node.getChildren(sf)) walk(child)
  }
  walk(sf)
  return out
}

// ── A test file's tests ────────────────────────────────────────────────

/** One `test()` in a test file, as `testBlocksIn` finds it. */
export interface TestBlock {
  /** Its place among the file's tests, from 0, in the order they're written. */
  index: number
  /** Its title as written: a plain title's text, or the code of a title
   * worked out when it runs (`` `signs in as ${role}` `` reads
   * "signs in as ${role}"). At most `TEST_TITLE_MAX` characters. */
  title: string
  /** Written inside a loop, so it runs once for each item. Still one test. */
  inLoop: boolean
}

/** Longest test title kept. */
export const TEST_TITLE_MAX = 200

/** Playwright's modifiers on `test` and `test.describe`. */
const BLOCK_MODIFIERS = new Set(['only', 'skip', 'fixme', 'fail', 'serial', 'parallel'])

/** Methods on `test` that aren't tests: hooks, settings and helpers. Their
 * bodies hold no tests. */
const NOT_TESTS = new Set(['beforeEach', 'afterEach', 'beforeAll', 'afterAll', 'use', 'configure', 'setTimeout', 'slow', 'step', 'extend', 'info', 'expect'])

/** List methods that run a function once per item: a test inside one is
 * written in a loop. */
const LOOP_METHODS = new Set(['forEach', 'map', 'flatMap', 'each'])

function isLoopStatement(n: ts.Node): boolean {
  return ts.isForStatement(n) || ts.isForOfStatement(n) || ts.isForInStatement(n) || ts.isWhileStatement(n) || ts.isDoStatement(n)
}

/** A title argument as written. */
function titleText(e: ts.Expression, sf: ts.SourceFile): string {
  const u = unwrap(e)
  const plain = stringOf(u)
  const text = plain ?? (ts.isTemplateExpression(u) ? u.getText(sf).slice(1, -1) : u.getText(sf))
  return text.replace(/\s+/g, ' ').trim().slice(0, TEST_TITLE_MAX)
}

/** Methods only Playwright's test function has, so a name imported from
 * the team's own files that is called with one is their test function
 * (a fixture file's `export const test = base.extend(...)`). */
const TEST_API_MEMBERS = new Set(['describe', 'beforeEach', 'afterEach', 'beforeAll', 'afterAll', 'use', 'step', 'skip', 'only', 'fixme', 'fail', 'slow', 'extend', 'info', 'setTimeout'])

/** `const { test } = require('x')`, under any name: where `test` is taken
 * from, and the name it gets. */
function testTakenWithRequire(d: ts.VariableDeclaration): { from: string; name: string } | null {
  const init = d.initializer ? unwrap(d.initializer) : undefined
  if (!init || !ts.isCallExpression(init) || !ts.isIdentifier(init.expression) || init.expression.text !== 'require'
    || !init.arguments[0] || !ts.isStringLiteral(init.arguments[0]) || !ts.isObjectBindingPattern(d.name)) return null
  for (const el of d.name.elements) {
    const imported = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : ts.isIdentifier(el.name) ? el.name.text : ''
    if (imported === 'test' && ts.isIdentifier(el.name)) return { from: init.arguments[0].text, name: el.name.text }
  }
  return null
}

/** A call of one of those methods, as text. */
const TEST_API_CALL = `\\.\\s*(?:${[...TEST_API_MEMBERS].join('|')})\\b`

/** Text with neither the word nor such a call holds no test of a
 * `testFunctionNames` name. */
const MENTIONS_TESTS = new RegExp(`\\btest\\b|${TEST_API_CALL}`)

/** The names an import lists. */
const IMPORT_LIST = /\bimport\b\s*(?:type\b\s*)?(?:[\w$]+\s*,\s*)?\{([^{}]*)\}\s*from\b/g

/** Whether a file's text could hold a name `testFunctionNames` finds:
 * Playwright's package, an imported `test`, or an imported name with one of
 * the test function's methods called on it. Told from the text alone, so
 * a whole app's files are passed over and only a few are parsed. */
function mayHoldTests(text: string): boolean {
  if (!MENTIONS_TESTS.test(text)) return false
  if (text.includes('playwright/test')) return true
  const names = [...text.matchAll(IMPORT_LIST)].flatMap(m => m[1]!.match(/[\w$]+/g) ?? [])
  if (names.length === 0) return false
  return names.includes('test')
    || new RegExp(`(?<![\\w$])(?:${names.map(n => n.replaceAll('$', '\\$')).join('|')})\\s*${TEST_API_CALL}`).test(text)
}

/**
 * The names a file calls Playwright's test function by: `test` imported
 * from Playwright under any name (`import { test as setup }`), or
 * taken from it with `require`; a `const` made from one of those with
 * `.extend(...)`; and a name imported from the team's own files that is
 * either `test` or called with one of the test function's own methods.
 * Any other function, such as a helper that takes a title and a callback,
 * is not a test function, so its calls are never tests. A package's own
 * `test`, such as Jest's or Vitest's, is not Playwright's.
 *
 * `isTeamFile` says whether an import names one of the team's own files;
 * without it, a relative import does.
 */
export function testFunctionNames(sf: ts.SourceFile, isTeamFile?: (specifier: string) => boolean): Set<string> {
  return new Set(testFunctionsIn(sf, isTeamFile).keys())
}

/** Those names, each with the import it comes from. */
function testFunctionsIn(sf: ts.SourceFile, isTeamFile: (specifier: string) => boolean = s => s.startsWith('.')): Map<string, string> {
  const names = new Map<string, string>()
  const local = new Map<string, string>()
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
      const from = st.moduleSpecifier.text
      const bindings = st.importClause?.namedBindings
      if (!bindings || !ts.isNamedImports(bindings)) continue
      for (const el of bindings.elements) {
        const imported = (el.propertyName ?? el.name).text
        if (PLAYWRIGHT_TEST.has(from)) {
          if (imported === 'test') names.set(el.name.text, from)
        } else if (isTeamFile(from)) {
          local.set(el.name.text, from)
        }
      }
    }
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        const taken = testTakenWithRequire(d)
        if (taken !== null && PLAYWRIGHT_TEST.has(taken.from)) names.set(taken.name, taken.from)
      }
    }
  }
  // A local name is a test function when it is `test`, or the file calls one
  // of the test function's own methods on it.
  const calledWithTestApi = new Set<string>()
  const visit = (n: ts.Node): void => {
    if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && TEST_API_MEMBERS.has(n.name.text)) {
      calledWithTestApi.add(n.expression.text)
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  for (const [name, from] of local) if (name === 'test' || calledWithTestApi.has(name)) names.set(name, from)
  // const test = base.extend(...), as often as it's chained.
  for (let grew = true; grew;) {
    grew = false
    for (const st of sf.statements) {
      if (!ts.isVariableStatement(st)) continue
      for (const d of st.declarationList.declarations) {
        const init = d.initializer ? unwrap(d.initializer) : undefined
        if (!ts.isIdentifier(d.name) || names.has(d.name.text) || !init || !ts.isCallExpression(init)) continue
        const callee = unwrap(init.expression)
        const base = ts.isPropertyAccessExpression(callee) && callee.name.text === 'extend' && ts.isIdentifier(callee.expression)
          ? names.get(callee.expression.text)
          : undefined
        if (base !== undefined) {
          names.set(d.name.text, base)
          grew = true
        }
      }
    }
  }
  return names
}

/** Whether a file takes Playwright's own `test` to use or to pass on: by
 * name, or with the whole package. One that takes only something else, such
 * as the `Page` type a component test's fixtures name, doesn't. */
function takesPlaywrightTest(sf: ts.SourceFile | null): boolean {
  return sf !== null && sf.statements.some((st) => {
    if (ts.isImportDeclaration(st) || ts.isExportDeclaration(st)) {
      if (!st.moduleSpecifier || !ts.isStringLiteral(st.moduleSpecifier) || !PLAYWRIGHT_TEST.has(st.moduleSpecifier.text)) return false
      const what = ts.isImportDeclaration(st) ? st.importClause : st
      if (!what || what.isTypeOnly) return false
      const list = ts.isExportDeclaration(what) ? what.exportClause : what.namedBindings
      return !list || (!ts.isNamedImports(list) && !ts.isNamedExports(list))
        || [...list.elements].some(el => !el.isTypeOnly && (el.propertyName ?? el.name).text === 'test')
    }
    return ts.isVariableStatement(st) && st.declarationList.declarations.some((d) => {
      const from = requireOf(d.initializer)
      return from !== null && PLAYWRIGHT_TEST.has(from) && (!ts.isObjectBindingPattern(d.name) || testTakenWithRequire(d) !== null)
    })
  })
}

/** Whether a file takes what it writes its tests with from another tool. */
function takesOtherToolsTest(sf: ts.SourceFile): boolean {
  return sf.statements.some((st) => {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier) || !OTHER_TEST_TOOLS.has(st.moduleSpecifier.text)) return false
    const list = st.importClause?.namedBindings
    // Node's is also its default.
    return st.importClause?.name !== undefined
      || (list !== undefined && ts.isNamedImports(list) && list.elements.some(el => OTHER_TOOLS_OWN.has((el.propertyName ?? el.name).text)))
  })
}

/**
 * The package a file takes a `test` from that may be Playwright's, such as
 * a company's own test kit, or null. What's inside a package isn't read, so
 * its `test` can't be told from another tool's, and a file that uses it
 * can't be proposed from; but it can't be left out without a word either.
 * The tools that are known not to be Playwright are left out, as is
 * anything that isn't a package.
 */
export function packageTestFunction(sf: ts.SourceFile, isPackage: (specifier: string) => boolean): string | null {
  const mayBe = (from: string) => !OTHER_TEST_TOOLS.has(from) && !PLAYWRIGHT_TEST.has(from) && isPackage(from)
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
      const bindings = st.importClause?.namedBindings
      if (bindings && ts.isNamedImports(bindings) && mayBe(st.moduleSpecifier.text)
        && bindings.elements.some(el => !el.isTypeOnly && (el.propertyName ?? el.name).text === 'test')) return st.moduleSpecifier.text
    }
    if (!ts.isVariableStatement(st)) continue
    for (const d of st.declarationList.declarations) {
      const taken = testTakenWithRequire(d)
      if (taken !== null && mayBe(taken.from)) return taken.from
    }
  }
  return null
}

/**
 * Every test a file holds, read without running it: each `test(title, fn)`
 * call, with any of Playwright's modifiers, on the file's own test
 * function under whatever name it uses (`testFunctionNames`), at the top
 * of the file, inside `test.describe` blocks, inside a loop, or inside a
 * helper's callback. A test inside a loop is one test, marked `inLoop`. A
 * hook's or a test's own body is not searched, so `test.step` and the like
 * are never tests, and a helper that merely takes a title and a callback
 * is never one either.
 */
export function testBlocksIn(sf: ts.SourceFile, isTeamFile?: (specifier: string) => boolean): TestBlock[] {
  return testCallsIn(sf, testFunctionNames(sf, isTeamFile))
    .map(({ title, inLoop }, index) => ({ index, title: titleText(title, sf), inLoop }))
}

/**
 * Each test's title and the code of its body, in `testBlocksIn`'s order,
 * for a reviewer to read test by test. The title is exactly as written,
 * neither trimmed nor shortened, since a review's scores are saved under
 * it and two titles that differ only in spacing are two tests. The test
 * function is Playwright's under any name, the team's own, or a test kit's
 * (`kitTestNames`), so a kit's `test` beside Playwright's `base` is read
 * too; a file with none of these (a bare snippet) is read for calls to
 * `test` itself. A body written as a block is given without its braces.
 */
export function testBodiesIn(sf: ts.SourceFile, isTeamFile?: (specifier: string) => boolean): Array<{ title: string; body: string }> {
  const names = new Set([...testFunctionNames(sf, isTeamFile), ...kitTestNames(sf)])
  return testCallsIn(sf, names.size > 0 ? names : new Set(['test'])).map(({ call, title }) => {
    // A declared function found here always has a body (`testFunctionOf`).
    const fnBody = testFunctionOf(call.arguments[call.arguments.length - 1]!, sf)!.body!
    const body = ts.isBlock(fnBody) ? sf.text.slice(fnBody.getStart(sf) + 1, fnBody.getEnd() - 1) : fnBody.getText(sf)
    return { title: literalTitle(title, sf), body }
  })
}

/** A title argument exactly as written: a plain title's text, or the code
 * of one worked out when it runs, with nothing trimmed or shortened. */
function literalTitle(e: ts.Expression, sf: ts.SourceFile): string {
  const u = unwrap(e)
  return stringOf(u) ?? (ts.isTemplateExpression(u) ? u.getText(sf).slice(1, -1) : u.getText(sf))
}

/** The names a file gives a `test` it imports from a package that isn't
 * Playwright, such as a company's own test kit, by name
 * (`import { test } from '@acme/kit'`). Another test tool's `test` is left
 * out. */
function kitTestNames(sf: ts.SourceFile): Set<string> {
  const out = new Set<string>()
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue
    const from = st.moduleSpecifier.text
    const bindings = st.importClause?.namedBindings
    if (OTHER_TEST_TOOLS.has(from) || PLAYWRIGHT_TEST.has(from) || !bindings || !ts.isNamedImports(bindings)) continue
    for (const el of bindings.elements) if (!el.isTypeOnly && (el.propertyName ?? el.name).text === 'test') out.add(el.name.text)
  }
  return out
}

/** Where each of a file's tests is written, in `testBlocksIn`'s order. */
export function testRangesIn(sf: ts.SourceFile, isTeamFile?: (specifier: string) => boolean): Array<{ start: number; end: number }> {
  return testCallsIn(sf, testFunctionNames(sf, isTeamFile)).map(({ call }) => ({ start: call.getStart(sf), end: call.getEnd() }))
}

/** One test as `testBlocksIn` finds it: the call, the name it calls, and
 * its title. */
interface TestCall {
  call: ts.CallExpression
  name: string
  title: ts.Expression
  inLoop: boolean
}

/** The function a call is given to run: one written in place, or one the
 * file declares by name at its top level (`test('named', check)`), which
 * Playwright runs the same way. Undefined for anything else. */
function testFunctionOf(arg: ts.Expression, sf: ts.SourceFile): ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration | undefined {
  const e = unwrap(arg)
  if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return e
  if (!ts.isIdentifier(e)) return undefined
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name?.text === e.text && st.body) return st
    if (!ts.isVariableStatement(st)) continue
    for (const d of st.declarationList.declarations) {
      if (!ts.isIdentifier(d.name) || d.name.text !== e.text || !d.initializer) continue
      const init = unwrap(d.initializer)
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) return init
    }
  }
  return undefined
}

function testCallsIn(sf: ts.SourceFile, testNames: ReadonlySet<string>): TestCall[] {
  const out: TestCall[] = []
  const visit = (n: ts.Node, inLoop: boolean): void => {
    if (isLoopStatement(n)) {
      ts.forEachChild(n, c => visit(c, true))
      return
    }
    if (ts.isCallExpression(n)) {
      const last = n.arguments[n.arguments.length - 1]
      const fn = last !== undefined ? testFunctionOf(last, sf) : undefined
      const runs = fn !== undefined
      const members: string[] = []
      let callee = unwrap(n.expression)
      while (ts.isPropertyAccessExpression(callee)) {
        members.unshift(callee.name.text)
        callee = unwrap(callee.expression)
      }
      if (runs && ts.isIdentifier(callee) && testNames.has(callee.text)) {
        if (members.some(m => NOT_TESTS.has(m))) return
        const isDescribe = members[0] === 'describe'
        const modifiers = isDescribe ? members.slice(1) : members
        const first = n.arguments[0]!
        const titled = n.arguments.length >= 2 && !ts.isArrowFunction(unwrap(first)) && !ts.isFunctionExpression(unwrap(first))
        if (modifiers.every(m => BLOCK_MODIFIERS.has(m))) {
          if (isDescribe) {
            // A describe's own function, not a named one written elsewhere.
            if (ts.isFunctionDeclaration(fn)) return
            visit(fn.body!, inLoop)
            return
          }
          if (titled) {
            out.push({ call: n, name: callee.text, title: first, inLoop })
            return
          }
        }
      }
      if (runs && members.length > 0 && LOOP_METHODS.has(members[members.length - 1]!)) {
        ts.forEachChild(n, c => visit(c, true))
        return
      }
    }
    ts.forEachChild(n, c => visit(c, inLoop))
  }
  visit(sf, false)
  return out
}

/**
 * Which of a file's nodes run when it loads: those in no function, or only
 * in ones the file itself runs. Those are a function passed to a call (a
 * describe's, a loop's), one called where it's written, and a named one
 * the file calls or passes on as it loads. A function the file only
 * exports runs where it's imported, if at all, which is how a helper that
 * makes tests is told from a test file.
 */
function runsOnLoad(sf: ts.SourceFile): (node: ts.Node) => boolean {
  // The nearest function around a node that runs only when it's called by
  // its name, or null when the node runs with the file.
  const ownerOf = (node: ts.Node): { name?: string } | null => {
    for (let n = node.parent; n; n = n.parent) {
      if (!ts.isFunctionLike(n)) continue
      let outer: ts.Node = n.parent
      while (ts.isParenthesizedExpression(outer) || ts.isAsExpression(outer) || ts.isSatisfiesExpression(outer)) outer = outer.parent
      if (ts.isCallExpression(outer)) continue
      const named = ts.isFunctionDeclaration(n) ? n.name : ts.isVariableDeclaration(outer) ? outer.name : undefined
      return named && ts.isIdentifier(named) ? { name: named.text } : {}
    }
    return null
  }
  // Every name called, or passed to a call, by the function it's in.
  const used = new Map<string | null, Set<string>>()
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const names = [n.expression, ...n.arguments].filter(ts.isIdentifier)
      const owner = names.length > 0 ? ownerOf(n) : null
      if (names.length > 0 && (owner === null || owner.name !== undefined)) {
        const by = owner?.name ?? null
        if (!used.has(by)) used.set(by, new Set())
        for (const name of names) used.get(by)!.add(name.text)
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  const called = new Set<string>()
  const queue: Array<string | null> = [null]
  while (queue.length > 0) {
    for (const name of used.get(queue.shift()!) ?? []) {
      if (called.has(name)) continue
      called.add(name)
      queue.push(name)
    }
  }
  return (node) => {
    const owner = ownerOf(node)
    return owner === null || (owner.name !== undefined && called.has(owner.name))
  }
}

/** Whether a folder is one tools write built code to: a usual name, or one
 * that starts with a dot. playwright-bdd's is the exception, since a suite's
 * only test files are there. */
function isBuiltFolder(folder: string): boolean {
  return ['dist', 'build', 'out', 'coverage'].includes(folder) || (folder.startsWith('.') && folder !== '.features-gen')
}

/** The folder Playwright's installer puts its own example tests in. */
const EXAMPLES_FOLDER = 'tests-examples'

/** Tells the files of a suite that repeat another or aren't the team's:
 * JavaScript in a built folder whose TypeScript is here too, and
 * Playwright's own examples. A built folder keeps its sources' paths, so a
 * source beside that folder ends as the copy does. `testDir` is the folder a
 * config names its tests in: what is in that is meant, whatever its name. */
function copiesAndExamples(paths: readonly string[]): (filePath: string, testDir?: string) => boolean {
  const bare = (p: string) => p.slice(0, -posix.extname(p).length)
  const sources = new Map<string, string[]>()
  for (const p of paths) {
    if (!isCodeFile(p) || !/\.[cm]?tsx?$/.test(p) || p.split('/').some(isBuiltFolder)) continue
    const name = posix.basename(bare(p))
    if (!sources.has(name)) sources.set(name, [])
    sources.get(name)!.push(bare(p))
  }
  return (filePath, testDir = '') => {
    const folders = filePath.slice(testDir.length).split('/').slice(0, -1)
    if (folders.includes(EXAMPLES_FOLDER)) return true
    const built = /\.[cm]?jsx?$/.test(filePath) ? folders.findIndex(isBuiltFolder) : -1
    if (built < 0) return false
    const beside = testDir + folders.slice(0, built).map(f => f + '/').join('')
    const tail = bare(filePath).slice(beside.length + folders[built]!.length + 1)
    return (sources.get(posix.basename(tail)) ?? []).some(s => s.startsWith(beside) && `/${s.slice(beside.length)}`.endsWith(`/${tail}`))
  }
}

// ── A suite from a zip ─────────────────────────────────────────────────

/** Names a zip tool adds that are never part of a suite. */
export function isZipToolLitter(name: string): boolean {
  return name.startsWith('__MACOSX/') || posix.basename(name) === '.DS_Store'
}

/** A file named like an environment file: `.env` or `.env.<anything>`. */
export const ENV_FILE = /^\.env(?:\..+)?$/

const utf8 = new TextDecoder('utf-8', { fatal: true })

/** A file's text, or null when it isn't UTF-8 text. */
export function textOf(body: Buffer): string | null {
  try {
    return utf8.decode(body)
  } catch {
    return null
  }
}

/** Whether a zip's file names look like a Playwright suite: a config, or
 * a file Playwright's default pattern collects. Read from the names
 * alone, so a locked zip needs no passphrase. */
export function looksLikePlaywrightSuite(names: readonly string[]): boolean {
  const files = names.filter(n => !n.endsWith('/') && !isZipToolLitter(n) && !n.split('/').includes('node_modules'))
  if (findConfigs(files).length > 0) return true
  const collected = matcherOf([{ glob: DEFAULT_TEST_MATCH }])
  return files.some(collected)
}

/** The folder at the top of a zip that holds every file, as zipping one
 * folder makes, or null when the files sit at its top or in several. */
export function zipTopFolder(names: readonly string[]): string | null {
  const tops = new Set(names.map(n => n.split('/')[0]!))
  return tops.size === 1 && names.every(n => n.includes('/')) ? [...tops][0]! : null
}

/** A suite's files from a zip, by their path from `root` (a folder in the
 * zip ending in `/`, or `''`): without zip-tool litter, installed
 * packages, git's own folder or `.env` files, which are listed apart. */
export function suiteFilesFrom(zipFiles: ReadonlyMap<string, Buffer>, root: string): {
  bodies: Map<string, Buffer>
  texts: Map<string, string | null>
  envFilesLeftOut: string[]
} {
  const envFilesLeftOut: string[] = []
  const bodies = new Map<string, Buffer>()
  for (const [n, body] of zipFiles) {
    if (isZipToolLitter(n) || n.endsWith('/') || !n.startsWith(root)) continue
    const rel = n.slice(root.length)
    const parts = rel.split('/')
    if (parts.includes('node_modules') || parts.includes('.git')) continue
    if (ENV_FILE.test(parts[parts.length - 1]!)) {
      envFilesLeftOut.push(rel)
      continue
    }
    bodies.set(rel, body)
  }
  const texts = new Map<string, string | null>([...bodies].map(([p, b]) => [p, textOf(b)]))
  return { bodies, texts, envFilesLeftOut: envFilesLeftOut.sort() }
}

/** Where an import that names a file the zip lacks says it looked: the
 * folder path for a relative import, else the name as written. */
export function missingInWords(m: Reach['missing'][number]): string {
  if (m.specifier.startsWith('.')) {
    const at = posix.normalize(posix.join(posix.dirname(m.from), m.specifier))
    return at.startsWith('..') ? m.specifier : at
  }
  return m.specifier
}

/** Why a test that needs a file can't be read, as words that follow "it".
 * A relative import says where it looked, so the file isn't there. Any
 * other may be there under a name only a tsconfig explains. */
export function missingReason(m: Reach['missing'][number]): string {
  return m.specifier.startsWith('.')
    ? `uses ${missingInWords(m)}, which isn't in the zip.`
    : `uses ${m.specifier}, which couldn't be found in the zip.`
}

/** One test file a suite holds, as `readSuiteForProposals` finds it. */
export interface FoundTestFile {
  path: string
  /** Its tests, in order. Empty when it can't be read, or when a helper
   * it imports makes its tests, so they can't be told apart. */
  blocks: TestBlock[]
  /** Why its tests can't be read, as words that follow "it": "uses
   * helpers/x.ts, which isn't in the zip." Absent when they can. */
  unreadable?: string
  /** The import it couldn't be read for, when that is why. */
  missingImport?: string
}

/** A saved file of a suite: its text, or its bytes in base64. */
export interface SuiteFile {
  path: string
  content: string
  encoding: 'utf8' | 'base64'
}

/** What a suite's zip holds for proposing tests from it. */
export interface SuiteForProposals {
  /** The folder at the zip's top that holds the suite, when there is one. */
  topFolder: string | null
  /** The config's path in the suite, when it has one. */
  config: string | null
  /** The test files, by path, each with its tests, the unreadable ones
   * included. A file found by its name that doesn't use Playwright's test
   * function, itself or through a file it imports, isn't listed. */
  testFiles: FoundTestFile[]
  /** The files kept: the test files, every file they and the config
   * reach, the settings that say where an import leads (the tsconfig,
   * jsconfig and `package.json` files that apply), the config, and every
   * `.feature` file. `.env` files are never kept. */
  files: SuiteFile[]
  /** Set when an import a test reaches may have been read wrongly: it was
   * taken for a package no `package.json` lists, or a tsconfig that
   * applies couldn't all be read. */
  importsUnsure?: true
  envFilesLeftOut: string[]
}

/** A zip that holds nothing to propose tests from. The message is plain. */
export class SuiteReadRefused extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SuiteReadRefused'
  }
}

/** What to say when a zip holds no tests. */
export const NO_TESTS_IN_ZIP = "This zip has no Playwright tests: no test files named like *.spec.ts or *.test.ts, and no playwright.config that finds any. Zip the folder that holds your tests."

/**
 * Read a suite's zip to propose tests from it, without running any of
 * it. Pure: reads only `zipFiles` (each path in the zip with its bytes),
 * so any caller can use it, the upload route, a preview, or a tool.
 *
 * The suite's root is the folder at the zip's top that holds everything,
 * else the zip's top. Its tests are the files its config's projects find,
 * all of them, since a migration keeps every test whatever project runs
 * it. When the config can't all be read without running it, or there is
 * none, they are the files in its test folder named as Playwright names
 * tests by default, and then every other file that defines tests of
 * Playwright's, whatever its name or folder: a project only the config
 * could name may find it. Left out are files whose tests a test file
 * already stands for, copies and Playwright's own examples. So what can't
 * be read hides no test, at the price of
 * proposing one the config may skip on purpose. A test file that can't be
 * read is listed with the reason, and the rest are kept. Throws
 * {@link SuiteReadRefused} for a zip with no tests at all.
 */
export function readSuiteForProposals(zipFiles: ReadonlyMap<string, Buffer>): SuiteForProposals {
  const names = [...zipFiles.keys()].filter(n => !isZipToolLitter(n) && !n.endsWith('/'))
  const topFolder = zipTopFolder(names)
  const { bodies, texts, envFilesLeftOut } = suiteFilesFrom(zipFiles, topFolder ? `${topFolder}/` : '')
  const folder = suiteFolder([...texts].map(([p, content]) => ({ path: p, content })))
  const reader = openSuite(folder, topFolder ?? undefined)
  const paths = [...bodies.keys()]

  const config = findConfigs(paths)[0] ?? null
  // Set when something that picks files couldn't be read, so any other file
  // may hold tests: the patterns the config still says to leave out.
  let lookElsewhere: FilePattern[] | null = null
  let candidates: string[]
  // The files a project with no settings of its own finds: under the
  // top-level test folder, matched by the top-level patterns, else
  // Playwright's own default names (*.spec.* and *.test.*), anywhere.
  const byFolderAndNames = (top: TopLevelFields = {}) =>
    projectTestFiles(paths, { path: config ?? 'playwright.config.ts', ...top, projects: [{ name: '', dependencies: [] }], unusedSettings: [] }, '')
  let copies: ReturnType<typeof copiesAndExamples> | null = null
  const leftOut = (p: string, testDir?: string): boolean => (copies ??= copiesAndExamples(paths))(p, testDir)
  if (config === null) {
    candidates = byFolderAndNames().filter(p => !leftOut(p))
    lookElsewhere = []
  } else {
    try {
      const read = reader.readConfig(config)
      candidates = [...new Set(read.projects.flatMap(p => reader.projectTestFiles(read, p.name)))].sort()
    } catch (err) {
      if (!(err instanceof SuiteConfigRefused)) throw err
      // What can still be read at the config's top level picks the files,
      // so a suite under ./e2e isn't mixed with the app's own unit tests.
      const { fields, pickAll } = readConfigTopLevel(folder, config)
      candidates = byFolderAndNames(fields)
      if (!pickAll) {
        const testDir = insideFolder(underFolder(folderOf(config), fields.testDir ?? '.')) ?? ''
        candidates = candidates.filter(p => !leftOut(p, fields.testDir === undefined ? '' : testDir))
        lookElsewhere = fields.testIgnore ?? []
      }
    }
  }

  // Whether a file uses Playwright's test function itself, each file read once.
  const usesTest = new Map<string, boolean>()
  const usesPlaywrightTest = (p: string): boolean => {
    let uses = usesTest.get(p)
    if (uses === undefined) {
      const text = texts.get(p)
      uses = typeof text === 'string' && testFunctionNames(parseCode(p, text), s => reader.importsTeamFile(p, s)).size > 0
      usesTest.set(p, uses)
    }
    return uses
  }

  const testFiles: FoundTestFile[] = []
  const consider = (p: string): void => {
    const text = texts.get(p)
    const parsed = typeof text === 'string' ? parseCode(p, text) : null
    const isTeamFile = (specifier: string) => reader.importsTeamFile(p, specifier)
    // Another tool's test, whatever else it uses isn't here.
    if (parsed && takesOtherToolsTest(parsed) && !usesPlaywrightTest(p)) return
    const read = reader.readTest(p)
    // A test file uses Playwright's test function, itself or through a file
    // it imports, such as a shared helper that sets up its tests. A file
    // named like a test that doesn't, such as a Jest unit test, isn't one
    // of the suite's. One that can't be checked, because it isn't text or
    // uses a file the zip doesn't hold, is listed with its reason, so no
    // test is left out without a word.
    if (parsed && read.missing.length === 0 && !usesPlaywrightTest(p) && !read.files.some(f => f !== p && usesPlaywrightTest(f))) {
      const kit = packageTestFunction(parsed, specifier => reader.importsPackage(p, specifier))
      if (kit !== null) testFiles.push({ path: p, blocks: [], unreadable: `gets its test function from ${kit}, which OttoTester can't read.` })
      return
    }
    const own = read.unreadable.find(u => u.path === p)
    const blocks = own || !parsed ? [] : testBlocksIn(parsed, isTeamFile)
    const helper = read.unreadable.find(u => u.path !== p)
    const unreadable = own
      ? (own.why === 'notText' ? "isn't a text file." : `can't be read: line ${own.line} isn't valid ${/\.(?:[cm]?js|jsx)$/.test(p) ? 'JavaScript' : 'TypeScript'}.`)
      : read.missing[0]
        ? missingReason(read.missing[0])
        : helper
          ? `uses ${helper.path}, which can't be read.`
          : undefined
    testFiles.push({
      path: p,
      blocks,
      ...(unreadable ? { unreadable } : {}),
      ...(unreadable && !own && read.missing[0] ? { missingImport: missingInWords(read.missing[0]) } : {}),
    })
  }
  candidates.forEach(consider)

  if (lookElsewhere) {
    const ignored = matcherOf(lookElsewhere)
    // A file whose tests a helper sets up is read as one, its helper's
    // tests with it. Any other test file holds only its own.
    const standIns = testFiles.filter(t => t.blocks.length === 0 && !t.unreadable).map(t => t.path)
    const looked = new Set([...candidates, ...reader.reach(standIns).files])
    for (const p of paths) {
      if (!looked.has(p) && isCodeFile(p) && !ignored(p) && reader.definesTests(p) && !leftOut(p)) consider(p)
    }
    testFiles.sort((a, b) => (a.path < b.path ? -1 : 1))
  }
  if (testFiles.length === 0) throw new SuiteReadRefused(NO_TESTS_IN_ZIP)

  const reached = reader.reach([...testFiles.map(t => t.path), ...(config ? [config] : [])])
  // With the settings imports rely on, so a round over these files alone
  // reads every import as it is read here.
  const keep = new Set<string>([
    ...reached.files,
    ...reader.tsconfigsFor(reached.files),
    ...reader.packageJsonsFor(reached.files),
    ...(config ? [config] : []),
  ])
  for (const p of paths) if (p.endsWith('.feature')) keep.add(p)
  const files: SuiteFile[] = [...keep].filter(p => bodies.has(p)).sort().map(p => {
    const text = texts.get(p)
    return text === null || text === undefined
      ? { path: p, content: bodies.get(p)!.toString('base64'), encoding: 'base64' as const }
      : { path: p, content: text, encoding: 'utf8' as const }
  })

  // The tests' own imports only: what the config imports runs no check.
  const tests = reader.reach(testFiles.filter(t => !t.unreadable).map(t => t.path))
  const importsUnsure = tests.unlistedPackages.length > 0 || reader.tsconfigProblemFor(tests.files)

  return {
    topFolder,
    config,
    testFiles,
    files,
    ...(importsUnsure ? { importsUnsure } : {}),
    envFilesLeftOut,
  }
}

// ── What files reach ───────────────────────────────────────────────────

/** What some files reach through their imports, together. */
export interface Reach {
  /** Every file reached, the starting files first. */
  files: string[]
  /** Imports of files the folder doesn't hold. */
  missing: Array<{ from: string; specifier: string }>
  /** Reached code files that can't be read, and why. */
  unreadable: Array<{ path: string; why: 'notText' | 'mistake'; line?: number }>
  /** Bare package specifiers, sorted. Node built-ins are left out. */
  packages: string[]
  /** The ones no `package.json` lists, so they were only taken for
   * packages. Sorted. */
  unlistedPackages: string[]
  /** Every `process.env` name read, sorted. */
  envReads: string[]
  /** Any reached file compares against a saved screenshot or snapshot. */
  usesScreenshots: boolean
  /** The reached files that call `process.cwd()` or read a relative path
   * with `fs`, which is read from the run's working folder. */
  readsWorkingFolder: string[]
}

/** What one test file is, as the import needs it. */
export interface TestRead extends Reach {
  path: string
  /** The `@scenario` names in the file's own comments. */
  scenarios: string[]
  /** A spec playwright-bdd wrote from a `.feature` file. */
  generatedFromFeature: boolean
}

/** A suite opened for reading, with what it has read kept, so each file
 * is read once however many tests reach it. */
export interface SuiteReader {
  readonly folder: SuiteFolder
  /** How its files import each other. */
  readonly graph: ImportGraph
  readConfig(configPath: string): SuiteConfig
  projectTestFiles(config: SuiteConfig, projectName: string): string[]
  /** What these files reach, together. */
  reach(starts: readonly string[]): Reach
  readTest(testPath: string): TestRead
  /** Where each of a test file's tests is written, by its place in the file. */
  testRanges(testPath: string): Array<{ start: number; end: number }>
  /** The tsconfig files that apply to these files: each one's nearest,
   * with the ones it extends inside the folder. */
  tsconfigsFor(paths: readonly string[]): string[]
  /** Whether a tsconfig that applies to any of these couldn't all be read. */
  tsconfigProblemFor(paths: readonly string[]): boolean
  /** The `package.json` files at or above these files. */
  packageJsonsFor(paths: readonly string[]): string[]
  /** Whether an import a file makes names one of the team's own files
   * (found in the folder, or missing from it), rather than a package or a
   * Node built-in. */
  importsTeamFile(filePath: string, specifier: string): boolean
  /** Whether an import a file makes was taken for a package. */
  importsPackage(filePath: string, specifier: string): boolean
  /** Whether loading a file defines tests of Playwright's, whatever its
   * name: it calls a test function that comes from Playwright, through the
   * team's own files or not, outside the functions it only exports. One
   * taken from a file that isn't in the folder counts too, so the file is
   * listed rather than dropped. */
  definesTests(filePath: string): boolean
}

/** Open a suite's files for reading. `topFolder` is the folder they came
 * in when their paths leave it out, since an import may still write it. The
 * config's own `tsconfig` setting is read from the folder, so reading the
 * saved files again finds the same one. */
export function openSuite(folder: SuiteFolder, topFolder?: string): SuiteReader {
  const config = findConfigs(folder.paths)[0]
  const tsconfig = config === undefined ? undefined : configTsconfig(folder, config)
  const graph = importGraphOver(folder, {
    ...(topFolder !== undefined ? { topFolder } : {}),
    ...(typeof tsconfig === 'string' ? { tsconfig } : {}),
  })
  const facts = new Map<string, CodeFacts | 'notText'>()
  const factsFor = (p: string): CodeFacts | 'notText' => {
    let f = facts.get(p)
    if (!f) {
      const sf = graph.sourceOf(p)
      f = sf ? factsOf(p, sf) : 'notText'
      facts.set(p, f)
    }
    return f
  }

  const reach = (starts: readonly string[]): Reach => {
    const files: string[] = []
    const seen = new Set<string>()
    const missing: Reach['missing'] = []
    const unreadable: Reach['unreadable'] = []
    const packages = new Set<string>()
    const unlistedPackages = new Set<string>()
    const envReads = new Set<string>()
    const workingFolder: string[] = []
    let usesScreenshots = false
    for (const s of starts) if (!folder.paths.has(s)) missing.push({ from: s, specifier: s })
    const queue = starts.filter(s => folder.paths.has(s))
    while (queue.length > 0) {
      const p = queue.shift()!
      if (seen.has(p)) continue
      seen.add(p)
      files.push(p)
      if (!isCodeFile(p)) continue
      const f = factsFor(p)
      if (f === 'notText') {
        unreadable.push({ path: p, why: 'notText' })
        continue
      }
      if (f.syntaxError) unreadable.push({ path: p, why: 'mistake', line: f.syntaxError.line })
      for (const e of f.envReads) envReads.add(e)
      if (f.usesScreenshots) usesScreenshots = true
      if (f.readsWorkingFolder) workingFolder.push(p)
      for (const { resolved } of graph.importsOf(p)) {
        if (resolved.kind === 'file') queue.push(resolved.path)
        else if (resolved.kind === 'package') {
          packages.add(resolved.specifier)
          if (!resolved.listed) unlistedPackages.add(resolved.specifier)
        } else if (resolved.kind === 'missing') missing.push({ from: p, specifier: resolved.specifier })
      }
    }
    return {
      files,
      missing,
      unreadable,
      packages: [...packages].sort(),
      unlistedPackages: [...unlistedPackages].sort(),
      envReads: [...envReads].sort(),
      usesScreenshots,
      readsWorkingFolder: workingFolder,
    }
  }

  const leadsTo = (filePath: string, specifier: string) =>
    graph.importsOf(filePath).find(i => i.specifier === specifier)?.resolved
  const importsTeamFile = (filePath: string, specifier: string): boolean => {
    const kind = leadsTo(filePath, specifier)?.kind
    return kind === 'file' || kind === 'missing'
  }

  // Whether a test function a file imports comes from Playwright, or can't
  // be told because the file it comes from isn't here. Not from any other
  // file the zip lacks: an app's own code often imports one it generates.
  const givesPlaywrights = new Map<string, boolean>()
  const isPlaywrights = (filePath: string, from: string): boolean => {
    if (PLAYWRIGHT_TEST.has(from)) return true
    const resolved = leadsTo(filePath, from)
    if (resolved?.kind !== 'file') return resolved?.kind === 'missing'
    const at = resolved.path
    const known = givesPlaywrights.get(at)
    if (known !== undefined) return known
    // Two files that take theirs from each other end here.
    givesPlaywrights.set(at, false)
    const sf = graph.sourceOf(at)
    const gives = [at, ...graph.reachedFrom(at)].some(p => takesPlaywrightTest(graph.sourceOf(p)))
      || (sf !== null && [...testFunctionsIn(sf, s => importsTeamFile(at, s)).values()].some(s => isPlaywrights(at, s)))
    givesPlaywrights.set(at, gives)
    return gives
  }

  return {
    folder,
    graph,
    readConfig: configPath => readSuiteConfig(folder, configPath),
    projectTestFiles: (config, name) => projectTestFiles(folder.paths, config, name),
    reach,
    readTest(testPath) {
      const r = reach([testPath])
      const sf = graph.sourceOf(testPath)
      const specifiers = graph.importsOf(testPath).map(i => i.specifier)
      return {
        ...r,
        path: testPath,
        scenarios: sf ? scenariosIn(sf) : [],
        generatedFromFeature: testPath.split('/').includes('.features-gen')
          || specifiers.some(s => s === 'playwright-bdd' || s.startsWith('playwright-bdd/'))
          || (sf !== null && /^\s*\/\/\s*Generated from:/.test(sf.text)),
      }
    },
    testRanges(testPath) {
      const sf = graph.sourceOf(testPath)
      return sf ? testRangesIn(sf, specifier => importsTeamFile(testPath, specifier)) : []
    },
    tsconfigsFor: paths => graph.tsconfigsFor(paths),
    tsconfigProblemFor: paths => tsconfig === null || graph.tsconfigProblemFor(paths),
    packageJsonsFor: paths => graph.packageJsonsFor(paths),
    importsTeamFile,
    importsPackage: (filePath, specifier) => leadsTo(filePath, specifier)?.kind === 'package',
    definesTests(filePath) {
      const text = folder.text(filePath)
      const sf = text !== null && mayHoldTests(text) ? graph.sourceOf(filePath) : null
      if (!sf) return false
      const functions = testFunctionsIn(sf, specifier => importsTeamFile(filePath, specifier))
      const calls = testCallsIn(sf, new Set(functions.keys()))
      if (calls.length === 0) return false
      const runs = runsOnLoad(sf)
      return calls.some(t => runs(t.call) && isPlaywrights(filePath, functions.get(t.name)!))
    },
  }
}
