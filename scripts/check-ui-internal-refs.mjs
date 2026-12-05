#!/usr/bin/env node
/**
 * check-ui-internal-refs — fail when text a user can read cites our own
 * build process: a design record ("ADR 0014"), a slice, a follow-up, an
 * issue or pull request number, or a source path.
 *
 * `AGENTS.md` bans these in screen text ("Never leak internal development
 * artifacts into a user-facing string"). A reader can't open an ADR, can't
 * tell what a slice is, and a promise of later work goes stale unseen.
 *
 * What it reads:
 *   - every `.ts` and `.tsx` file under `apps/frontend/src`: JSX text and
 *     string and template literals;
 *   - every `.ts` file under `apps/server/src/routes`: string and template
 *     literals, which is where the server's error messages are written.
 * Test files are skipped, and so are import paths and literal types.
 * Strings joined with `+` are checked as one text, and so is JSX text split
 * by tags (`See ADR <strong>0014</strong>`). A finding is reported on the
 * line where its match starts.
 *
 * Its limit: only text written in those folders is read. A message a route
 * passes on from a helper elsewhere (a cron or time-zone error from
 * `application/scheduling`, for one) is not traced.
 *
 * Our issue and PR numbers (a `#` and digits) are caught by the public-refs rule in
 * `scripts/public-refs/rules.json`, read from there so the two checks keep
 * one rule. Like that rule, it leaves out a number with no `#` (`PR 3762`)
 * and a full link to the tracker.
 *
 * Why the TypeScript parser and not a line scan: comments must be skipped,
 * and a line scan can't tell a comment from JSX text that holds `//` (a web
 * address, for one). The parser hands over only strings and JSX text, so a
 * comment never reaches the patterns. TypeScript is loaded from the web
 * app's own install; the repo root has none.
 *
 * Local run: `pnpm check:ui-refs`.
 */

import { promises as fs, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')

const ts = createRequire(path.join(REPO_ROOT, 'apps/frontend/package.json'))('typescript')

/** Folders read, and the file endings read in each. */
const SCAN = [
  { dir: 'apps/frontend/src', exts: ['.ts', '.tsx'] },
  { dir: 'apps/server/src/routes', exts: ['.ts'] },
]
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', '__tests__', '__mocks__'])
const isTestFile = name => /\.(test|spec)\.tsx?$/.test(name) || name.endsWith('.d.ts')

/** The public-refs issue-number rule, compiled the way that check does. */
const issueRule = JSON.parse(
  readFileSync(path.join(REPO_ROOT, 'scripts/public-refs/rules.json'), 'utf8'),
).rules.find(r => r.name === 'issue-number')
if (!issueRule) throw new Error('scripts/public-refs/rules.json has no issue-number rule')

/** Each rule names what it found, so the failure says what to fix. */
export const RULES = [
  { name: 'cites an ADR', pattern: /\bADRs?[\s-]?\d+/i },
  { name: 'mentions a slice', pattern: /\bslices?\b/i },
  { name: 'promises a follow-up', pattern: /\bfollow[\s-]?ups?\b/i },
  // Tells a color (`'#666'`, `color: #1234`) from a number by its
  // surroundings, quotes included, so it reads the source as written;
  // the rule's own tests list each case.
  { name: 'cites an issue or pull request number', pattern: new RegExp(issueRule.pattern, 'i'), asWritten: true },
  {
    name: 'names a source path',
    pattern: /\b(?:apps|packages)\/[\w.-]+\/|\bsrc\/[\w./-]*|\b[\w-]+\.(?:tsx|mjs|mts)\b/,
  },
]

/** True when the literal is an import path, not text. */
function isModulePath(node) {
  const parent = node.parent
  if (!parent) return false
  if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) return parent.moduleSpecifier === node
  if (ts.isExternalModuleReference(parent)) return true
  if (ts.isLiteralTypeNode(parent) || ts.isImportTypeNode(parent)) return true
  if (ts.isCallExpression(parent)) {
    const callee = parent.expression
    if (callee.kind === ts.SyntaxKind.ImportKeyword) return true
    if (ts.isIdentifier(callee) && callee.text === 'require') return true
    // vi.mock('…') and friends in non-test helpers
    if (ts.isPropertyAccessExpression(callee) && /^(mock|doMock|importActual)$/.test(callee.name.text)) return true
  }
  return false
}

/**
 * Every finding in one file's text. Comments are never read: only JSX text
 * and string and template literals are visited.
 * @returns {{ line: number, rule: string, text: string }[]}
 */
export function findInternalRefs(source, fileName = 'file.tsx') {
  const kind = fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind)
  const found = []
  const lineAt = pos => sf.getLineAndCharacterOfPosition(pos).line + 1

  /**
   * A piece of text and where it starts in the file. `raw` is the source
   * as written (a string keeps its quotes), for the rule that needs it.
   */
  const piece = node =>
    ts.isJsxText(node)
      ? { text: node.getText(sf), at: node.getStart(sf), raw: node.getText(sf), rawAt: node.getStart(sf) }
      : { text: node.text, at: node.getStart(sf) + 1, raw: node.getText(sf), rawAt: node.getStart(sf) }

  /**
   * Check pieces read as one text: a `+` chain, or a run of JSX text split
   * by tags. Each finding is reported on the line where its match starts.
   */
  const check = pieces => {
    if (pieces.length === 0) return
    const text = pieces.map(p => p.text).join('')
    const shown = text.trim().replace(/\s+/g, ' ').slice(0, 120)
    for (const rule of RULES) {
      if (rule.asWritten) {
        // The public-refs rule reads a line as written, one piece at a time.
        for (const p of pieces) {
          const m = rule.pattern.exec(p.raw)
          if (m) found.push({ line: lineAt(p.rawAt + m.index), rule: rule.name, text: shown })
        }
        continue
      }
      const m = rule.pattern.exec(text)
      if (!m) continue
      let offset = m.index
      const p = pieces.find(q => (offset < q.text.length ? true : ((offset -= q.text.length), false)))
      found.push({ line: lineAt(p.at + offset), rule: rule.name, text: shown })
    }
  }

  /** The literals of a `'a' + 'b' + …` chain, or null when any part is
   * not a plain string. */
  const concatParts = node => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [node]
    if (ts.isParenthesizedExpression(node)) return concatParts(node.expression)
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = concatParts(node.left)
      const right = left && concatParts(node.right)
      return right ? [...left, ...right] : null
    }
    return null
  }

  const isStringExpr = child =>
    ts.isJsxExpression(child) && (!child.expression || ts.isStringLiteral(child.expression) || ts.isNoSubstitutionTemplateLiteral(child.expression))

  /** The text of an element whose content is all fixed text (such as
   * `<strong>0014</strong>`), or null when any part is worked out at run time. */
  const staticPieces = el => {
    const out = []
    for (const child of el.children) {
      if (ts.isJsxText(child)) out.push(piece(child))
      else if (isStringExpr(child)) child.expression && out.push(piece(child.expression))
      else if (ts.isJsxSelfClosingElement(child)) continue
      else if (ts.isJsxElement(child) || ts.isJsxFragment(child)) {
        const inner = staticPieces(child)
        if (!inner) return null
        out.push(...inner)
      } else return null
    }
    return out
  }

  /** JSX children: runs of fixed text, across tags like `<strong>`, are
   * checked as one text. Anything worked out at run time ends a run. */
  const visitJsxChildren = el => {
    let run = []
    const flush = () => {
      check(run)
      run = []
    }
    for (const child of el.children) {
      if (ts.isJsxText(child)) run.push(piece(child))
      else if (isStringExpr(child)) child.expression && run.push(piece(child.expression))
      else if (ts.isJsxSelfClosingElement(child)) visit(child)
      else if (ts.isJsxElement(child) || ts.isJsxFragment(child)) {
        const inner = staticPieces(child)
        if (inner) {
          run.push(...inner)
          visitAttributes(child)
        } else {
          flush()
          visit(child)
        }
      } else {
        flush()
        visit(child)
      }
    }
    flush()
  }

  /** The attributes of an element and of every element inside it. */
  const visitAttributes = el => {
    if (ts.isJsxElement(el)) {
      visit(el.openingElement)
      for (const child of el.children) if (ts.isJsxElement(child) || ts.isJsxFragment(child) || ts.isJsxSelfClosingElement(child)) visitAttributes(child)
    } else if (ts.isJsxFragment(el)) {
      for (const child of el.children) if (ts.isJsxElement(child) || ts.isJsxFragment(child) || ts.isJsxSelfClosingElement(child)) visitAttributes(child)
    } else visit(el)
  }

  const visit = node => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const parts = concatParts(node)
      if (parts) return check(parts.map(piece))
    }
    if (ts.isJsxElement(node)) {
      visit(node.openingElement)
      return visitJsxChildren(node)
    }
    if (ts.isJsxFragment(node)) return visitJsxChildren(node)
    switch (node.kind) {
      case ts.SyntaxKind.StringLiteral:
      case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
      case ts.SyntaxKind.TemplateHead:
      case ts.SyntaxKind.TemplateMiddle:
      case ts.SyntaxKind.TemplateTail:
        if (!isModulePath(node)) check([piece(node)])
        break
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found
}

async function* walk(dir, exts) {
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch (e) {
    if (e.code === 'ENOENT') return
    throw e
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) yield* walk(full, exts)
    } else if (exts.some(ext => entry.name.endsWith(ext)) && !isTestFile(entry.name)) {
      yield full
    }
  }
}

/** Every finding under `root`, with paths relative to it. */
export async function scan(root = REPO_ROOT) {
  const findings = []
  for (const { dir, exts } of SCAN) {
    for await (const file of walk(path.join(root, dir), exts)) {
      const rel = path.relative(root, file).split(path.sep).join('/')
      for (const f of findInternalRefs(await fs.readFile(file, 'utf8'), file)) findings.push({ file: rel, ...f })
    }
  }
  return findings
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const root = process.argv[2] ? path.resolve(process.argv[2]) : REPO_ROOT
  const findings = await scan(root)
  if (findings.length > 0) {
    console.error('\nScreen text cites our own build process. Say what the screen does today instead:\n')
    for (const f of findings) console.error(`  ${f.file}:${f.line}  ${f.rule}\n    ${f.text}`)
    console.error('\nSee "Plain language in every user-facing surface" in AGENTS.md.\n')
    process.exit(1)
  }
  console.log('UI internal references: OK (no ADRs, slices, follow-ups, issue numbers or source paths in screen text).')
}
