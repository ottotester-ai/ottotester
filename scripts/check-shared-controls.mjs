#!/usr/bin/env node
/**
 * check-shared-controls — fail when a screen draws a control by hand
 * instead of using the shared one from `components/ui`.
 *
 * Hand-made controls passed every test for months, and each one taught the
 * next contributor to make another. AGENTS.md's shared controls table says
 * which shared control does each job; this check keeps new work on it.
 *
 * What it reads: every `.ts` and `.tsx` file under `apps/frontend/src`,
 * except test files and the shared parts themselves (`components/ui/`).
 *
 * What it fails on:
 *   - a plain `<button>`, `<select>`, `<textarea>`, `<table>` or `<details>`;
 *   - an `<input>` of a type a shared control covers, including one with no
 *     `type` (a text box) and text-like types such as `url` and `email`;
 *   - `role` set to `button`, `menu`, `menuitem`, `tab`, `switch`,
 *     `checkbox` or `radio`, in JSX or in an object of props, or a role it
 *     can't read. A choice between fixed words (`isError ? 'alert' :
 *     'status'`) is read word by word;
 *   - `aria-pressed` or `aria-expanded` set by hand;
 *   - `onClick` on the shared `Button` or `Chip`;
 *   - a link (`<a>`, or a router `Link` or `NavLink`) styled with
 *     `buttonVariants`, directly, through a local name or helper, or in a
 *     spread; and a link whose class it can't read (a prop passed on);
 *   - a spread of props onto a plain element or onto `Button` or `Chip`
 *     that it can't resolve. It reads a spread of an object written in the
 *     same file, and lets through one that comes from a shared part (the
 *     props a `components/ui` hook returns). It goes into spreads inside
 *     spreads. Any other is reported as needing a look, never passed
 *     unread.
 *
 * Each finding is kept by where it starts, so two uses on one line are
 * two findings, and each needs its own exception.
 *
 * Attributes are read whether quoted or in braces. A shared part imported
 * under another name still counts as shared. Comments and strings are
 * never read as markup, because the TypeScript parser hands over only JSX.
 *
 * The "use this instead" advice comes from AGENTS.md's shared controls
 * table, read each run, so the table stays the one list. If a control
 * family the check needs has no row there, the check fails and says so.
 *
 * Approved exceptions live in `apps/frontend/shared-controls-exceptions.json`.
 * Each entry approves one use: a file, the kind of finding (`element`), a
 * `marker` the element's source must contain, and the reason. A second use
 * the same entry could match still fails, and so does an entry that
 * matches nothing, so the list can't go stale. Only the maintainer changes
 * the list or this checker (`.github/CODEOWNERS`).
 *
 * TypeScript is loaded from the web app's own install, as in
 * `scripts/check-ui-internal-refs.mjs`.
 *
 * Local run: `pnpm check:shared-controls`.
 */

import { promises as fs, readFileSync, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')

const ts = createRequire(path.join(REPO_ROOT, 'apps/frontend/package.json'))('typescript')

const SRC = 'apps/frontend/src'
const EXCEPTIONS = 'apps/frontend/shared-controls-exceptions.json'
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', '__tests__', '__mocks__'])
const isTestFile = name => /\.(test|spec)\.tsx?$/.test(name) || name.endsWith('.d.ts')
/** The shared parts themselves are where the plain elements belong. */
const isSharedPart = rel => rel.startsWith(`${SRC}/components/ui/`)

/**
 * The control families the check sends people to, each found in AGENTS.md
 * by the name its **Use** cell starts with. `job` picks one row when
 * several start with the same name.
 */
export const FAMILIES = {
  Button: { job: /any button/i },
  Select: {},
  TextField: {},
  SearchField: {},
  NumberField: {},
  PasswordInput: {},
  DateField: {},
  TimeField: {},
  Checkbox: {},
  RadioGroup: {},
  Switch: {},
  Slider: {},
  FileTrigger: {},
  Table: {},
  Disclosure: {},
  Menu: {},
  Tabs: {},
  ToggleButton: {},
}

/** Plain elements, and the family that replaces each. */
const ELEMENTS = { button: 'Button', select: 'Select', textarea: 'TextField', table: 'Table', details: 'Disclosure' }

/** `<input>` types a shared control covers. Any other type passes. */
const INPUT_TYPES = {
  text: 'TextField', url: 'TextField', email: 'TextField', tel: 'TextField',
  search: 'SearchField', password: 'PasswordInput', number: 'NumberField',
  date: 'DateField', time: 'TimeField', checkbox: 'Checkbox', radio: 'RadioGroup',
  range: 'Slider', file: 'FileTrigger', button: 'Button', submit: 'Button', reset: 'Button',
}

/** Roles that make an element act as a control, and the family for each. */
const ROLES = {
  button: 'Button', menu: 'Menu', menuitem: 'Menu', tab: 'Tabs',
  switch: 'Switch', checkbox: 'Checkbox', radio: 'RadioGroup',
}

/** ARIA states a shared control sets itself. */
const ARIA = { 'aria-pressed': 'ToggleButton', 'aria-expanded': 'Disclosure' }

const ROUTER_LINKS = new Set(['Link', 'NavLink'])

/** React Aria's hooks that make a control out of any element. Props from
 * them on a plain element are a hand-made control; props from its other
 * hooks (`useMove`, `useFocusRing`, `mergeProps`) carry no control role. */
const ARIA_CONTROL_HOOKS = {
  useButton: 'Button', useToggleButton: 'ToggleButton', useCheckbox: 'Checkbox', useSwitch: 'Switch',
  useRadio: 'RadioGroup', useRadioGroup: 'RadioGroup', useMenu: 'Menu', useMenuItem: 'Menu',
  useMenuTrigger: 'Menu', useTab: 'Tabs', useTabList: 'Tabs', useSelect: 'Select', useListBox: 'Select',
}
const ARIA_CONTROL_HOOKS_FAMILIES = new Set(Object.values(ARIA_CONTROL_HOOKS))
const isReactAria = module => module === 'react-aria' || module === 'react-aria-components' || module.startsWith('@react-aria/')

/**
 * The shared controls table in AGENTS.md: each family's row, as its job
 * and its **Use** cell. Throws when a family has no row.
 * @returns {Record<string, { job: string, use: string }>}
 */
export function readAdvice(agentsText) {
  const rows = []
  for (const line of agentsText.split('\n')) {
    const cells = line.split('|').slice(1, -1).map(c => c.trim())
    if (cells.length === 3 && cells[1].startsWith('`')) rows.push({ job: cells[0], use: cells[1] })
  }
  const advice = {}
  const missing = []
  for (const [name, spec] of Object.entries(FAMILIES)) {
    const starts = rows.filter(r => r.use.startsWith('`' + name + '`'))
    const row = (spec.job && starts.find(r => spec.job.test(r.job))) || starts[0]
    if (row) advice[name] = row
    else missing.push(name)
  }
  if (missing.length) {
    throw new Error(
      `AGENTS.md's shared controls table has no row whose Use starts with: ${missing.map(m => '`' + m + '`').join(', ')}. ` +
        'Add the row back; the check takes its advice from there.',
    )
  }
  return advice
}

/** True when an import path points at the shared parts. */
function isSharedModule(spec, fileName) {
  if (spec === '@/components/ui' || spec.startsWith('@/components/ui/')) return true
  if (!spec.startsWith('.')) return false
  const resolved = path.resolve(path.dirname(fileName), spec).split(path.sep).join('/')
  return /\/src\/components\/ui(\/|$)/.test(resolved)
}

/** The text of a string attribute value, quoted or in braces; null when not a plain string. */
function staticText(init) {
  if (!init) return null
  if (ts.isStringLiteral(init)) return init.text
  if (ts.isJsxExpression(init) && init.expression) {
    const e = init.expression
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text
  }
  return null
}

const propName = name => (ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : null)

/**
 * Every hand-made control in one file.
 * @returns {{ line: number, element: string, what: string, family: string, source: string }[]}
 */
export function findHandMade(source, fileName = 'file.tsx') {
  const kind = fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind)
  const lineAt = node => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
  const found = []
  const add = (node, element, what, family, whole = node) =>
    found.push({ pos: node.getStart(sf), line: lineAt(node), element, what, family, source: whole.getText(sf) })

  // Imports: local name → where it came from.
  /** @type {Map<string, { shared: boolean, imported: string | null, module: string }>} */
  const imports = new Map()
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !st.importClause) continue
    const module = st.moduleSpecifier.text
    const shared = isSharedModule(module, fileName)
    const clause = st.importClause
    if (clause.name) imports.set(clause.name.text, { shared, imported: 'default', module })
    const nb = clause.namedBindings
    if (nb && ts.isNamespaceImport(nb)) imports.set(nb.name.text, { shared, imported: null, module })
    if (nb && ts.isNamedImports(nb)) {
      for (const el of nb.elements) imports.set(el.name.text, { shared, imported: (el.propertyName ?? el.name).text, module })
    }
  }

  // Declarations: name → what it was set to, for reading spreads.
  // Each value is the expression the name was set to, or a word for where
  // it came from: `shared` (a shared part made it), `param` (the component
  // passes on its own props, whose callers are checked where they set
  // them), `library` (a React Aria hook with no control role), a family
  // (a React Aria control hook), or `unknown`.
  /** @type {Map<string, ts.Node | string>} */
  const decls = new Map()
  /** Name → the expression it was set to, whatever that was. */
  const inits = new Map()
  /**
   * What a call calls: its import, and the name it has there. For a
   * namespace import (`aria.useButton`) the name is the property's.
   */
  const callee = expr => {
    if (!expr || !ts.isCallExpression(expr)) return null
    let c = expr.expression
    let last = null
    while (ts.isPropertyAccessExpression(c)) {
      last = c.name.text
      c = c.expression
    }
    if (!ts.isIdentifier(c)) return null
    const imp = imports.get(c.text)
    if (!imp) return null
    return { imp, name: imp.imported ?? last }
  }
  /** Where a call's props come from, or null for a call of anything else. */
  const callOrigin = expr => {
    const c = callee(expr)
    if (!c) return null
    if (c.imp.shared) return 'shared'
    if (isReactAria(c.imp.module)) return ARIA_CONTROL_HOOKS[c.name] ?? (c.name === 'mergeProps' ? null : 'library')
    return null
  }
  /** A destructured name takes after what it was taken from. */
  const noteNames = (name, from) => {
    if (ts.isIdentifier(name)) return decls.set(name.text, from)
    for (const el of name.elements) if (!ts.isOmittedExpression(el)) noteNames(el.name, from)
  }
  const noteBinding = (name, init) => {
    if (ts.isIdentifier(name) && init) inits.set(name.text, init)
    const origin = callOrigin(init)
    if (ts.isIdentifier(name)) decls.set(name.text, origin ?? init ?? 'unknown')
    else noteNames(name, origin ?? (init && ts.isIdentifier(init) && decls.get(init.text) === 'param' ? 'param' : 'unknown'))
  }
  const collect = node => {
    if (ts.isVariableDeclaration(node)) noteBinding(node.name, node.initializer)
    else if (ts.isFunctionDeclaration(node) && node.name) inits.set(node.name.text, node)
    else if (ts.isParameter(node)) noteNames(node.name, 'param')
    ts.forEachChild(node, collect)
  }
  collect(sf)

  /** The shared name of a JSX tag (`Button`, or `UI.Button`), or null. */
  const sharedTag = tag => {
    if (ts.isIdentifier(tag)) {
      const imp = imports.get(tag.text)
      return imp?.shared ? imp.imported : null
    }
    if (ts.isPropertyAccessExpression(tag) && ts.isIdentifier(tag.expression)) {
      const imp = imports.get(tag.expression.text)
      return imp?.shared && imp.imported === null ? tag.name.text : null
    }
    return null
  }
  const isIntrinsic = tag => ts.isIdentifier(tag) && /^[a-z]/.test(tag.text)
  const isRouterLink = tag => {
    if (!ts.isIdentifier(tag)) return false
    const imp = imports.get(tag.text)
    return !!imp && /^react-router/.test(imp.module) && ROUTER_LINKS.has(imp.imported ?? '')
  }
  /**
   * Whether a class value uses `buttonVariants`: `yes`, `no`, or `unknown`
   * when a part that holds a class is a name it can't follow (a prop, the
   * result of a local helper). It reads the parts that can hold a class:
   * strings and templates, both sides of `?:`, the right of `&&`, the
   * arguments of an imported helper (`cn`), and what a function returns
   * (`({ isActive }) => cn(...)` on a router link). A condition (`isActive`)
   * is never a class, so it isn't read. Local names are followed.
   */
  const buttonLook = (node, depth = 0) => {
    if (!node || depth > 12) return depth > 12 ? 'unknown' : 'no'
    const all = parts => (parts.includes('yes') ? 'yes' : parts.includes('unknown') ? 'unknown' : 'no')
    const n = node
    if (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n)) return buttonLook(n.expression, depth + 1)
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isNumericLiteral(n)) return 'no'
    if (n.kind === ts.SyntaxKind.NullKeyword || n.kind === ts.SyntaxKind.UndefinedKeyword || n.kind === ts.SyntaxKind.FalseKeyword || n.kind === ts.SyntaxKind.TrueKeyword) return 'no'
    if (ts.isTemplateExpression(n)) return all(n.templateSpans.map(sp => buttonLook(sp.expression, depth + 1)))
    if (ts.isConditionalExpression(n)) return all([buttonLook(n.whenTrue, depth + 1), buttonLook(n.whenFalse, depth + 1)])
    if (ts.isBinaryExpression(n)) {
      const op = n.operatorToken.kind
      if (op === ts.SyntaxKind.AmpersandAmpersandToken) return buttonLook(n.right, depth + 1)
      if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.PlusToken) return all([buttonLook(n.left, depth + 1), buttonLook(n.right, depth + 1)])
      return 'no'
    }
    if (ts.isArrayLiteralExpression(n)) return all(n.elements.map(e => buttonLook(e, depth + 1)))
    if (ts.isObjectLiteralExpression(n)) return 'no' // `cn({ 'a': on })`: keys are strings
    if (ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n)) {
      if (!n.body) return 'unknown'
      if (!ts.isBlock(n.body)) return buttonLook(n.body, depth + 1)
      const returns = []
      const findReturns = x => {
        if (ts.isReturnStatement(x)) returns.push(buttonLook(x.expression, depth + 1))
        else if (!ts.isFunctionLike(x)) ts.forEachChild(x, findReturns)
      }
      ts.forEachChild(n.body, findReturns)
      return all(returns)
    }
    if (ts.isCallExpression(n)) {
      const c = callee(n)
      if (c?.imp.shared && c.name === 'buttonVariants') return 'yes'
      if (c) return all(n.arguments.map(a => buttonLook(a, depth + 1)))
      // A local helper: follow it when it's a function set in this file.
      if (ts.isIdentifier(n.expression) && inits.has(n.expression.text)) return buttonLook(inits.get(n.expression.text), depth + 1)
      return 'unknown'
    }
    if (ts.isIdentifier(n)) {
      const init = inits.get(n.text)
      if (init) return buttonLook(init, depth + 1)
      const imp = imports.get(n.text)
      if (imp) return imp.shared && imp.imported === 'buttonVariants' ? 'yes' : 'no'
      return 'unknown'
    }
    return 'unknown'
  }
  /** Reports a link's class when it uses `buttonVariants`, or can't be read. */
  const checkLinkClass = (value, node, whole) => {
    if (!value) return
    const r = buttonLook(value)
    if (r === 'yes') add(node, 'link buttonVariants', 'a link styled with buttonVariants', 'Button', whole)
    else if (r === 'unknown') add(node, 'link class', `a link whose className it can't read (\`${value.getText(sf).slice(0, 60)}\`)`, 'Button', whole)
  }

  /**
   * The words a role can be, when it's a fixed word or a choice between
   * fixed words (`isError ? 'alert' : 'status'`), following local names;
   * null when some part can't be read.
   */
  const roleWords = (n, depth = 0) => {
    if (!n || depth > 8) return null
    if (ts.isJsxExpression(n)) return roleWords(n.expression, depth + 1)
    if (ts.isParenthesizedExpression(n) || ts.isAsExpression(n)) return roleWords(n.expression, depth + 1)
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return [n.text]
    if (n.kind === ts.SyntaxKind.UndefinedKeyword || n.kind === ts.SyntaxKind.NullKeyword) return []
    if (ts.isConditionalExpression(n)) {
      const a = roleWords(n.whenTrue, depth + 1)
      const b = roleWords(n.whenFalse, depth + 1)
      return a && b ? [...a, ...b] : null
    }
    if (ts.isIdentifier(n) && n.text === 'undefined') return []
    if (ts.isIdentifier(n) && inits.has(n.text)) return roleWords(inits.get(n.text), depth + 1)
    return null
  }
  /** Reports a role set by hand, or one it can't read. */
  const checkRole = (value, node, whole, how, shown = node) => {
    const words = roleWords(value)
    if (words === null) {
      add(node, 'role', `a role it can't read (\`${shown.getText(sf).slice(0, 60)}\`)`, 'Button', whole)
      return
    }
    for (const w of words) if (ROLES[w]) add(node, `role=${w}`, how(w), ROLES[w], whole)
  }

  /** Checks one `role`, `aria-*` or `onClick` setting, from JSX or an object. */
  const checkProp = (name, valueText, node, whole, ctx) => {
    if (name === 'role' && valueText && ROLES[valueText]) add(node, `role=${valueText}`, `role="${valueText}" set by hand`, ROLES[valueText], whole)
    else if (ARIA[name]) add(node, name, `${name} set by hand`, ARIA[name], whole)
    else if (name === 'onClick' && ctx.onClickFamily) add(node, 'onClick', `onClick on the shared ${ctx.onClickFamily}`, 'Button', whole)
  }

  /**
   * What a spread expression carries: a list of object literals to read,
   * plus the control families React Aria hooks gave it, or `unknown`.
   * @returns {{ objects: ts.ObjectLiteralExpression[], families: string[] } | 'unknown'}
   */
  const resolve = (expr, depth = 0) => {
    if (depth > 8) return 'unknown'
    while (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr) || ts.isSatisfiesExpression?.(expr)) expr = expr.expression
    const none = { objects: [], families: [] }
    const join = parts => (parts.some(p => p === 'unknown') ? 'unknown' : { objects: parts.flatMap(p => p.objects), families: parts.flatMap(p => p.families) })
    if (ts.isObjectLiteralExpression(expr)) return { objects: [expr], families: [] }
    if (ts.isConditionalExpression(expr)) return join([resolve(expr.whenTrue, depth + 1), resolve(expr.whenFalse, depth + 1)])
    if (ts.isBinaryExpression(expr) && (expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || expr.operatorToken.kind === ts.SyntaxKind.BarBarToken || expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) {
      return join([resolve(expr.right, depth + 1), expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ? none : resolve(expr.left, depth + 1)])
    }
    if (ts.isCallExpression(expr)) {
      const c = callee(expr)
      if (c && c.name === 'mergeProps' && isReactAria(c.imp.module)) {
        return join(expr.arguments.map(a => resolve(a, depth + 1)))
      }
      const origin = callOrigin(expr)
      if (origin === 'shared' || origin === 'library') return none
      if (origin) return { objects: [], families: [origin] }
      return 'unknown'
    }
    // A name, or a property of one (`details.triggerProps`).
    let root = expr
    while (ts.isPropertyAccessExpression(root)) root = root.expression
    if (!ts.isIdentifier(root)) return 'unknown'
    const d = decls.get(root.text)
    if (d === 'shared' || d === 'param' || d === 'library') return none
    if (typeof d === 'string' && ARIA_CONTROL_HOOKS_FAMILIES.has(d)) return { objects: [], families: [d] }
    if (d && typeof d !== 'string') return root === expr ? resolve(d, depth + 1) : (callOrigin(d) ? resolve(d, depth + 1) : 'unknown')
    return 'unknown'
  }

  /** Reads a spread; reports what it carries, or that it needs a look. */
  const checkSpread = (attr, el, ctx) => checkCarried(resolve(attr.expression), attr.expression, attr, el, ctx, 0)

  /** Checks what a spread carries, going into the spreads inside it. */
  const checkCarried = (r, expr, attr, el, ctx, depth) => {
    if (r === 'unknown' || depth > 8) {
      add(attr, 'spread', `props spread from \`${expr.getText(sf)}\`, which it can't read`, ctx.family, el)
      return
    }
    for (const family of r.families) add(attr, `hook ${family}`, `a control made with a React Aria hook on a plain element`, family, el)
    for (const obj of r.objects) {
      for (const p of obj.properties) {
        if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) {
          const name = propName(p.name)
          if (!name) continue
          const init = ts.isPropertyAssignment(p) ? p.initializer : null
          const v = init && (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init)) ? init.text : null
          if (name === 'role') {
            // A literal role in an object is caught where it's written; any
            // other is read here, through a choice of words or a local name.
            if (v === null) checkRole(init ?? p.name, attr, el, w => `role: '${w}' set by hand`, p)
          } else if (name === 'className' && ctx.isLink) {
            checkLinkClass(init ?? p.name, attr, el)
          } else checkProp(name, v, attr, el, ctx)
        } else if (ts.isSpreadAssignment(p)) {
          checkCarried(resolve(p.expression), p.expression, attr, el, ctx, depth + 1)
        }
      }
    }
  }

  const visitElement = (opening, whole) => {
    const tag = opening.tagName
    const attrs = opening.attributes.properties
    const attr = name => attrs.find(a => ts.isJsxAttribute(a) && propName(a.name) === name)
    const shared = sharedTag(tag)
    const intrinsic = isIntrinsic(tag)
    const isLink = (intrinsic && tag.text === 'a') || isRouterLink(tag)
    const ctx = {
      onClickFamily: shared === 'Button' || shared === 'Chip' ? shared : null,
      family: intrinsic && ELEMENTS[tag.text] ? ELEMENTS[tag.text] : 'Button',
      isLink,
    }

    if (intrinsic && ELEMENTS[tag.text]) {
      add(opening, tag.text, `a plain <${tag.text}>`, ELEMENTS[tag.text], whole)
    }
    if (intrinsic && tag.text === 'input') {
      const typeAttr = attr('type')
      if (!typeAttr) add(opening, 'input', 'an <input> with no type, which is a text box', 'TextField', whole)
      else {
        const t = staticText(typeAttr.initializer)
        if (t === null) add(opening, 'input', 'an <input> whose type it can\'t read', 'TextField', whole)
        else if (INPUT_TYPES[t.toLowerCase()]) add(opening, `input type=${t.toLowerCase()}`, `an <input type="${t}">`, INPUT_TYPES[t.toLowerCase()], whole)
      }
    }
    for (const a of attrs) {
      if (ts.isJsxSpreadAttribute(a)) {
        if (intrinsic || ctx.onClickFamily || isLink) checkSpread(a, whole, ctx)
        continue
      }
      const name = propName(a.name)
      if (!name) continue
      if (name === 'className' && isLink) {
        const v = a.initializer
        checkLinkClass(v && ts.isJsxExpression(v) ? v.expression : v, opening, whole)
      } else if (name === 'role') {
        checkRole(a.initializer, a, whole, w => `role="${w}" set by hand`)
      } else checkProp(name, staticText(a.initializer), a, whole, ctx)
    }
  }

  const visit = node => {
    if (ts.isJsxElement(node)) visitElement(node.openingElement, node)
    else if (ts.isJsxSelfClosingElement(node)) visitElement(node, node)
    else if (ts.isPropertyAssignment(node) && propName(node.name) === 'role' && !ts.isJsxAttributes(node.parent)) {
      // `role: 'button'` in an object of props.
      const v = node.initializer
      if ((ts.isStringLiteral(v) || ts.isNoSubstitutionTemplateLiteral(v)) && ROLES[v.text]) {
        add(node, `role=${v.text}`, `role: '${v.text}' set by hand`, ROLES[v.text])
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  // A spread checked twice (as JSX and as an object) reports once. Keyed
  // by where it starts, so two uses on one line stay two.
  const seen = new Set()
  return found.filter(f => {
    const k = `${f.pos}|${f.element}|${f.what}`
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}

async function* walk(dir) {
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
      if (!SKIP_DIRS.has(entry.name)) yield* walk(full)
    } else if (/\.tsx?$/.test(entry.name) && !isTestFile(entry.name)) {
      yield full
    }
  }
}

/**
 * Every finding under `root` the exceptions list doesn't approve, and
 * every list entry that approved nothing.
 */
export async function scan(root = REPO_ROOT) {
  const agentsPath = path.join(root, 'AGENTS.md')
  const advice = readAdvice(readFileSync(existsSync(agentsPath) ? agentsPath : path.join(REPO_ROOT, 'AGENTS.md'), 'utf8'))
  const listPath = path.join(root, EXCEPTIONS)
  const entries = existsSync(listPath) ? JSON.parse(readFileSync(listPath, 'utf8')).exceptions : []
  const used = new Set()
  const findings = []
  for await (const file of walk(path.join(root, SRC))) {
    const rel = path.relative(root, file).split(path.sep).join('/')
    if (isSharedPart(rel)) continue
    for (const f of findHandMade(await fs.readFile(file, 'utf8'), file)) {
      // The longest marker wins, so a broad entry can't take a use a
      // narrower one was written for.
      const match = entries
        .map((e, i) => ({ e, i }))
        .filter(({ e, i }) => !used.has(i) && e.file === rel && e.element === f.element && f.source.includes(e.marker))
        .sort((a, b) => b.e.marker.length - a.e.marker.length)[0]
      if (match) {
        used.add(match.i)
        continue
      }
      findings.push({ file: rel, line: f.line, what: f.what, use: advice[f.family] })
    }
  }
  const unused = entries.filter((_, i) => !used.has(i))
  return { findings, unused }
}

/** A table cell, with its Markdown backticks dropped, for a terminal. */
const plain = s => s.replace(/`/g, '')

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const root = process.argv[2] ? path.resolve(process.argv[2]) : REPO_ROOT
  let result
  try {
    result = await scan(root)
  } catch (e) {
    console.error(`\n${e.message}\n`)
    process.exit(1)
  }
  const { findings, unused } = result
  if (findings.length > 0) {
    console.error('\nA screen draws a control by hand. Use the shared one instead:\n')
    for (const f of findings) console.error(`  ${f.file}:${f.line}  ${f.what}\n    Use ${plain(f.use.use)} (AGENTS.md: "${plain(f.use.job)}")`)
    console.error(`\nAn approved exception goes in ${EXCEPTIONS}, with the maintainer's approval.\n`)
  }
  if (unused.length > 0) {
    console.error(`\nThese entries in ${EXCEPTIONS} approve nothing; remove them or fix their marker:\n`)
    for (const e of unused) console.error(`  ${e.file}  ${e.element}  "${e.marker}"`)
    console.error('')
  }
  if (findings.length > 0 || unused.length > 0) process.exit(1)
  console.log('Shared controls: OK (no hand-made controls outside the approved exceptions).')
}
