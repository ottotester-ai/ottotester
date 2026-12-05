/**
 * The role-as-tag selector rewrite.
 *
 * `locator('definition')` is the author meaning the ARIA role and reaching
 * for the wrong API — `definition` is the role for `<dd>`, there is no
 * such tag, so the CSS selector matches nothing. The rewrite changes only
 * the call, never the word.
 *
 * The decline cases carry the weight: "a declined selector is left
 * byte-for-byte" matters more than catching every rewritable shape
 * (decision 3). Each declined shape has its own case here.
 */
import { describe, it, expect } from 'vitest'
import { rewriteRoleAsTagSelectors } from '../rewriteRoleAsTagSelectors.js'

/** Convenience: the rewritten source only. */
const rw = (s: string) => rewriteRoleAsTagSelectors(s).code

describe('rewriteRoleAsTagSelectors — rewrites a role-meant-as-role', () => {
  it('rewrites page.locator(role) to getByRole(role)', () => {
    const out = rewriteRoleAsTagSelectors("await page.locator('definition').click()")
    expect(out.code).toBe("await page.getByRole('definition').click()")
    expect(out.count).toBe(1)
  })

  it('rewrites a chained locator too', () => {
    expect(rw("await section.locator('listitem').first().click()"))
      .toBe("await section.getByRole('listitem').first().click()")
  })

  it('preserves the original quote character', () => {
    expect(rw('await page.locator("navigation").isVisible()'))
      .toBe('await page.getByRole("navigation").isVisible()')
  })

  it('rewrites every role-meant-as-role occurrence and counts them', () => {
    const out = rewriteRoleAsTagSelectors(
      "page.locator('definition'); page.locator('term'); page.locator('definition')",
    )
    expect(out.count).toBe(3)
    // Per-role counts, safe to log (AC8): the role names, not the selector.
    expect(out.byRole).toEqual({ definition: 2, term: 1 })
    expect(out.code).toBe(
      "page.getByRole('definition'); page.getByRole('term'); page.getByRole('definition')",
    )
  })

  it('rewrites heading — a valid role with no tag, no mapping needed', () => {
    // The XPath exclusion is about role->tag mapping (heading -> h1..h6).
    // getByRole('heading') needs no mapping and is a real call, so the CSS
    // form is safe to rewrite.
    expect(rw("page.locator('heading')")).toBe("page.getByRole('heading')")
  })
})

describe('rewriteRoleAsTagSelectors — declines, leaving the source byte-for-byte', () => {
  const unchanged = (s: string) => {
    const out = rewriteRoleAsTagSelectors(s)
    expect(out.code).toBe(s)
    expect(out.count).toBe(0)
  }

  it('a name that is also a valid HTML tag (button, main, table, form, article, dialog, figure)', () => {
    for (const tag of ['button', 'main', 'table', 'form', 'article', 'dialog', 'figure']) {
      unchanged(`page.locator('${tag}')`)
    }
  })

  it('a name that is neither a role nor a tag', () => {
    unchanged("page.locator('flibbertigibbet')")
    unchanged("page.locator('submit-btn')")
  })

  it('a combinator or whitespace', () => {
    unchanged("page.locator('term + definition')")
    unchanged("page.locator('definition listitem')")
  })

  it('CSS punctuation — class, attribute, id', () => {
    unchanged("page.locator('.definition')")
    unchanged("page.locator('[role=definition]')")
    unchanged("page.locator('#definition')")
  })

  it('a second argument', () => {
    unchanged("page.locator('definition', { hasText: 'x' })")
  })

  it('a non-literal argument — variable or template literal', () => {
    unchanged('page.locator(roleName)')
    unchanged('page.locator(`definition`)')
  })

  it('an empty or whitespace-only argument', () => {
    unchanged("page.locator('')")
    unchanged("page.locator('   ')")
  })

  it('the same text inside a line or block comment', () => {
    // Rewriting a comment would be harmless, but the scanner declines it
    // anyway — the rule is "code only".
    unchanged(`// page.locator('definition') is the old wrong way
const x = 1`)
    unchanged("/* see page.locator('definition') */ const y = 2")
  })

  it('the same text inside a string or template literal', () => {
    // The real hazard: a role name inside a string must not be rewritten,
    // or an assertion on that text would silently change.
    unchanged('await expect(el).toHaveText("page.locator(\'definition\')")')
    unchanged('const s = "page.locator(\'definition\')"')
    unchanged('const t = `see page.locator(\'definition\')`')
  })

  it('a role that is also a real element — math, marquee', () => {
    // Both are ARIA roles AND HTML tags, so the element selector is
    // legitimate and must be left.
    unchanged("page.locator('math')")
    unchanged("page.locator('marquee')")
  })

  it('any XPath, including a node test naming a role', () => {
    unchanged("page.locator('xpath=//definition')")
    unchanged("page.locator('//definition')")
    unchanged("page.locator('following-sibling::definition[1]')")
  })
})
