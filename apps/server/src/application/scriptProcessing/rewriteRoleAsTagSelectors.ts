/**
 * Rewrite `locator('<aria-role>')` to `getByRole('<aria-role>')`.
 *
 * The incident: a heal wrote `page.locator('definition')`. `definition`
 * is the ARIA role for `<dd>`; there is no such tag, so the CSS selector
 * matched nothing and the test timed out. The author meant the role and
 * reached for the wrong API.
 *
 * The fix needs no translation table, which is what makes it safe: if the
 * name is a valid ARIA role, the author meant the role, so only the call
 * changes — same word.
 *
 *   page.locator('definition')  ->  page.getByRole('definition')
 *
 * It rewrites ONLY when the argument is a single string literal whose
 * whole content is a valid ARIA role that is NOT also a valid HTML tag,
 * with no second argument, AND the call sits in real code — not inside a
 * comment or a string/template literal. Everything
 * else is left byte-for-byte:
 *
 *   - a name that is also a tag (`button`, `main`, `table`, `form`,
 *     `article`, `dialog`, `figure`, `math`, `marquee`) — the element
 *     selector is legitimate
 *   - a name that is neither a role nor a tag — not ours to interpret
 *   - any combinator, whitespace, comma, or CSS punctuation
 *   - a second argument (`{ hasText: … }`) — the target shape changes
 *   - a template literal, variable, or any non-literal argument
 *   - an empty or whitespace-only argument
 *   - ALL XPath, including node tests
 *   - the same text appearing in a comment or a string literal
 *
 * XPath is excluded on purpose. A general XPath rewrite needs a role→tag
 * table, and some mappings are one-to-many (`heading` → h1…h6); a wrong
 * rewrite silently retargets a selector that would otherwise fail loudly.
 * The prompt rule teaches XPath meanwhile.
 *
 * Posture, shared with the rest of this module: never has to be complete,
 * only never wrong. A role missing below just declines — safe. The tag
 * list, by contrast, must be complete for the role/tag overlap or a real
 * tag selector could be rewritten, so it errs long. And the scanner errs
 * toward "this is not code," so a mis-read can only DECLINE, never rewrite
 * inside a string.
 */

/**
 * Valid ARIA role tokens (WAI-ARIA 1.2). Not exhaustive, and it need not
 * be: an absent role declines, which is safe. Canonical for the rewrite;
 * the prompt carries only illustrative examples.
 */
const ARIA_ROLES: ReadonlySet<string> = new Set([
  'alert', 'alertdialog', 'application', 'article', 'banner', 'button',
  'cell', 'checkbox', 'columnheader', 'combobox', 'complementary',
  'contentinfo', 'definition', 'dialog', 'directory', 'document', 'feed',
  'figure', 'form', 'grid', 'gridcell', 'group', 'heading', 'img', 'link',
  'list', 'listbox', 'listitem', 'log', 'main', 'marquee', 'math', 'menu',
  'menubar', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'navigation',
  'note', 'option', 'paragraph', 'presentation', 'progressbar', 'radio',
  'radiogroup', 'region', 'row', 'rowgroup', 'rowheader', 'scrollbar',
  'search', 'searchbox', 'separator', 'slider', 'spinbutton', 'status',
  'switch', 'tab', 'table', 'tablist', 'tabpanel', 'term', 'textbox',
  'timer', 'toolbar', 'tooltip', 'tree', 'treegrid', 'treeitem',
])

/**
 * Valid HTML tag names. A name in BOTH sets is left alone —
 * `locator('button')` targets the element. This set must stay complete
 * for the role/tag overlap or a real tag selector could be rewritten;
 * `math` and `marquee` are here because both are roles AND real elements.
 * Erring long is safe — an extra tag only
 * declines more.
 */
const HTML_TAGS: ReadonlySet<string> = new Set([
  'a', 'abbr', 'address', 'area', 'article', 'aside', 'audio', 'b', 'base',
  'bdi', 'bdo', 'blockquote', 'body', 'br', 'button', 'canvas', 'caption',
  'cite', 'code', 'col', 'colgroup', 'data', 'datalist', 'dd', 'del',
  'details', 'dfn', 'dialog', 'div', 'dl', 'dt', 'em', 'embed', 'fieldset',
  'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5',
  'h6', 'head', 'header', 'hgroup', 'hr', 'html', 'i', 'iframe', 'img',
  'input', 'ins', 'kbd', 'label', 'legend', 'li', 'link', 'main', 'map',
  'mark', 'marquee', 'math', 'menu', 'meta', 'meter', 'nav', 'noscript',
  'object', 'ol', 'optgroup', 'option', 'output', 'p', 'param', 'picture',
  'pre', 'progress', 'q', 'rp', 'rt', 'ruby', 's', 'samp', 'script',
  'section', 'select', 'slot', 'small', 'source', 'span', 'strong',
  'style', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'template',
  'textarea', 'tfoot', 'th', 'thead', 'time', 'title', 'tr', 'track', 'u',
  'ul', 'var', 'video', 'wbr',
])

/** True when a `.locator('X')` argument is a bare ARIA role the author
 * almost certainly meant as a role — alpha-only (so no combinator,
 * whitespace, or CSS punctuation), a known role, and not also a tag. */
function isRoleMeantAsRole(name: string): boolean {
  return /^[a-z]+$/.test(name) && ARIA_ROLES.has(name) && !HTML_TAGS.has(name)
}

// Anchored at a `.locator(` position: whole-string argument, matching
// quotes, nothing after but the close paren. A second argument leaves a
// comma before `)` and declines; a backtick is not in the quote class, so
// a template literal declines.
const LOCATOR_AT = /^\.locator\(\s*(['"])([^'"\\]*)\1\s*\)/

export interface RoleAsTagRewriteResult {
  code: string
  /** Total rewrites — the quick "did anything happen" number. */
  count: number
  /** Per-role rewrite counts, e.g. `{ definition: 2 }`. Safe to log: ARIA
   * role tokens are a bounded vocabulary, never a selector, a predicate,
   * or page text. */
  byRole: Record<string, number>
}

/**
 * Rewrite in CODE only. A single left-to-right scan tracks whether we are
 * in a line comment, block comment, or a `'` / `"` / `` ` `` literal, and
 * applies the rewrite only outside all of them. Escapes are honored so a
 * string's end is never mis-read; a template literal is treated as opaque
 * (its `${…}` interpolations are skipped, not re-entered as code). Every
 * mis-classification therefore DECLINES rather than rewriting inside a
 * non-code span — the direction the "never wrong" rule requires.
 */
export function rewriteRoleAsTagSelectors(source: string): RoleAsTagRewriteResult {
  const byRole: Record<string, number> = {}
  let out = ''
  let i = 0
  const n = source.length

  while (i < n) {
    const c = source[i]
    const two = source.slice(i, i + 2)

    // Comments — copy verbatim to their end, never rewriting inside.
    if (two === '//') {
      const end = source.indexOf('\n', i)
      const stop = end === -1 ? n : end
      out += source.slice(i, stop)
      i = stop
      continue
    }
    if (two === '/*') {
      const end = source.indexOf('*/', i + 2)
      const stop = end === -1 ? n : end + 2
      out += source.slice(i, stop)
      i = stop
      continue
    }

    // String / template literals — copy verbatim, honoring `\` escapes so
    // the closing quote is found correctly.
    if (c === "'" || c === '"' || c === '`') {
      const quote = c
      out += c
      i++
      while (i < n) {
        const d = source[i]
        out += d
        i++
        if (d === '\\') { // escape: copy the next char raw
          if (i < n) { out += source[i]; i++ }
          continue
        }
        if (d === quote) break
      }
      continue
    }

    // Code: try the rewrite at a `.locator(` boundary.
    if (source.startsWith('.locator(', i)) {
      const m = LOCATOR_AT.exec(source.slice(i))
      if (m && isRoleMeantAsRole(m[2])) {
        const [whole, q, name] = m
        out += `.getByRole(${q}${name}${q})`
        byRole[name] = (byRole[name] ?? 0) + 1
        i += whole.length
        continue
      }
    }

    out += c
    i++
  }

  const count = Object.values(byRole).reduce((a, b) => a + b, 0)
  return { code: out, count, byRole }
}
