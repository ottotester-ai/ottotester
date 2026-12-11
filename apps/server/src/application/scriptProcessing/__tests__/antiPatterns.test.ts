/**
 * Anti-pattern detector unit tests.
 *
 * Each detector gets a positive case (pattern present → matched=true
 * with at least one location) and a negative case (a similar-looking
 * but distinct pattern → matched=false). The detector is pure TS-AST
 * based so the tests just feed in source strings.
 */
import { describe, it, expect } from 'vitest'

import ts from 'typescript'
import { findAntiPatterns, scanAntiPatterns, isWholePageLocator } from '@server/application/scriptProcessing/antiPatterns.js'

describe('scanAntiPatterns — emptyAssertion', () => {
  it('matches bare `await expect(X)` with no matcher chained', () => {
    const code = `
import { test, expect } from '@playwright/test';
test('x', async ({ page }) => {
  await expect(page.getByRole('heading'));
});
`
    const scan = scanAntiPatterns(code)
    expect(scan.emptyAssertion.matched).toBe(true)
    expect(scan.emptyAssertion.locations.length).toBeGreaterThan(0)
    expect(scan.emptyAssertion.locations[0].line).toBeGreaterThan(0)
  })

  it('does NOT match a properly-chained `expect(X).toBeVisible()` call', () => {
    const code = `
import { test, expect } from '@playwright/test';
test('x', async ({ page }) => {
  await expect(page.getByRole('heading')).toBeVisible();
});
`
    expect(scanAntiPatterns(code).emptyAssertion.matched).toBe(false)
  })

  it('reports a line number that points at the offending expect call', () => {
    const code = `import { test, expect } from '@playwright/test';
test('x', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading'));
});
`
    const loc = scanAntiPatterns(code).emptyAssertion.locations[0]
    // The bare expect is on line 4 (1-indexed: import=1, test=2, goto=3, expect=4).
    expect(loc.line).toBe(4)
    expect(loc.snippet).toContain('expect(page.getByRole')
  })
})

describe('scanAntiPatterns — urlRegexOr', () => {
  it('matches `toHaveURL` with unescaped pipe alternation', () => {
    const code = `
import { test, expect } from '@playwright/test';
test('x', async ({ page }) => {
  await expect(page).toHaveURL(/dashboard|account/);
});
`
    expect(scanAntiPatterns(code).urlRegexOr.matched).toBe(true)
  })

  it('does NOT match `toHaveURL` with a plain string literal', () => {
    const code = `
import { test, expect } from '@playwright/test';
test('x', async ({ page }) => {
  await expect(page).toHaveURL('/dashboard');
});
`
    expect(scanAntiPatterns(code).urlRegexOr.matched).toBe(false)
  })

  it('does NOT match `toHaveURL` with a regex that has no alternation', () => {
    const code = `
import { test, expect } from '@playwright/test';
test('x', async ({ page }) => {
  await expect(page).toHaveURL(/\\/dashboard\\/[0-9]+/);
});
`
    expect(scanAntiPatterns(code).urlRegexOr.matched).toBe(false)
  })

  it('does NOT match a regex whose pipe is escaped (literal pipe character)', () => {
    const code = `
import { test, expect } from '@playwright/test';
test('x', async ({ page }) => {
  await expect(page).toHaveURL(/foo\\|bar/);
});
`
    expect(scanAntiPatterns(code).urlRegexOr.matched).toBe(false)
  })

  it('matches when a pipe is preceded by an EVEN number of backslashes (alternation, not escape)', () => {
    // Source-level \`/\\\\|bar/\` is a regex literal: "literal backslash,
    // then alternation pipe" — the first \`\\\\\` is the regex literal's
    // own escape for a backslash, and the \`|\` is unescaped. The
    // detector has to count consecutive backslashes (not just check the
    // immediately-preceding character), otherwise this case is silently
    // missed.
    const code = `
import { test, expect } from '@playwright/test';
test('x', async ({ page }) => {
  await expect(page).toHaveURL(/\\\\|bar/);
});
`
    expect(scanAntiPatterns(code).urlRegexOr.matched).toBe(true)
  })

  it('does NOT match when a pipe is preceded by an ODD number of backslashes (escaped pipe)', () => {
    // Source-level \`/\\\\\\|bar/\` is "literal backslash, then escaped
    // pipe" — three backslashes before the pipe = odd count = the pipe
    // is literal, not alternation. Must NOT flag.
    const code = `
import { test, expect } from '@playwright/test';
test('x', async ({ page }) => {
  await expect(page).toHaveURL(/\\\\\\|bar/);
});
`
    expect(scanAntiPatterns(code).urlRegexOr.matched).toBe(false)
  })
})

describe('scanAntiPatterns — silentSkipGuard', () => {
  it('matches `if (await x.count()) { ... fill(...) }`', () => {
    const code = `
import { test, expect } from '@playwright/test';
test('x', async ({ page }) => {
  if (await page.getByLabel('Amount').count()) {
    await page.getByLabel('Amount').fill('100');
  }
});
`
    expect(scanAntiPatterns(code).silentSkipGuard.matched).toBe(true)
  })

  it('matches the `(await x.count()) > 0` comparison form', () => {
    const code = `
import { test, expect } from '@playwright/test';
test('x', async ({ page }) => {
  if ((await page.getByLabel('Amount').count()) > 0) {
    await page.getByLabel('Amount').click();
  }
});
`
    expect(scanAntiPatterns(code).silentSkipGuard.matched).toBe(true)
  })

  it('matches when the guarded body contains an `expect` call', () => {
    const code = `
import { test, expect } from '@playwright/test';
test('x', async ({ page }) => {
  if (await page.getByText('Welcome').count()) {
    await expect(page.getByText('Welcome')).toBeVisible();
  }
});
`
    expect(scanAntiPatterns(code).silentSkipGuard.matched).toBe(true)
  })

  it('does NOT match a count check whose body has no user action', () => {
    // Pure observation — no fill/click/expect inside. Not a silent skip
    // because no test intent is being conditionally bypassed.
    const code = `
import { test, expect } from '@playwright/test';
test('x', async ({ page }) => {
  if (await page.getByLabel('Amount').count()) {
    console.log('Amount field exists');
  }
});
`
    expect(scanAntiPatterns(code).silentSkipGuard.matched).toBe(false)
  })

  it('does NOT match an unconditional fill (no surrounding count guard)', () => {
    const code = `
import { test, expect } from '@playwright/test';
test('x', async ({ page }) => {
  await page.getByLabel('Amount').fill('100');
});
`
    expect(scanAntiPatterns(code).silentSkipGuard.matched).toBe(false)
  })
})

describe('scanAntiPatterns — multiple matches + clean script', () => {
  it('returns matched=false with empty locations for all three on clean code', () => {
    const code = `
import { test, expect } from '@playwright/test';
test('clean', async ({ page }) => {
  await page.goto('/dashboard');
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
});
`
    const scan = scanAntiPatterns(code)
    expect(scan.emptyAssertion.matched).toBe(false)
    expect(scan.emptyAssertion.locations).toEqual([])
    expect(scan.urlRegexOr.matched).toBe(false)
    expect(scan.urlRegexOr.locations).toEqual([])
    expect(scan.silentSkipGuard.matched).toBe(false)
    expect(scan.silentSkipGuard.locations).toEqual([])
    expect(scan.wholePageVisible.matched).toBe(false)
    expect(scan.wholePageVisible.locations).toEqual([])
  })

  it('collects all instances when a pattern occurs multiple times in one script', () => {
    const code = `
import { test, expect } from '@playwright/test';
test('x', async ({ page }) => {
  await expect(page.getByRole('heading'));
  await page.click('button');
  await expect(page.getByText('Done'));
});
`
    const scan = scanAntiPatterns(code)
    expect(scan.emptyAssertion.matched).toBe(true)
    expect(scan.emptyAssertion.locations.length).toBe(2)
  })

  it('degrades to no-matches when the script cannot be parsed (no throw)', () => {
    // Mangled source — TypeScript parser will create a tree with diagnostics
    // but the AST walker should still complete without throwing. Detectors
    // simply find nothing matching their shape.
    const code = `this is not valid typescript $$ @@ !!`
    const scan = scanAntiPatterns(code)
    expect(scan.emptyAssertion.matched).toBe(false)
    expect(scan.urlRegexOr.matched).toBe(false)
    expect(scan.silentSkipGuard.matched).toBe(false)
  })
})

describe('urlRegexOr in the expectUrl helper', () => {
  const matched = (check: string) => scanAntiPatterns(`test('t', async ({ page }) => { await expectUrl(page, ${check}) })`).urlRegexOr.matched

  it('is found in matches, as it is in toHaveURL, and nowhere else', () => {
    expect(matched('{ matches: /login|home/, params: { query: data.q } }')).toBe(true)
    expect(matched('{ matches: /\\/search\\?/, params: { query: "a|b" } }')).toBe(false)
    expect(matched("{ exactly: appUrl('/a|b') }")).toBe(false)
    expect(matched('check')).toBe(false)
  })
})

describe('scanAntiPatterns — wholePageVisible', () => {
  const body = (line: string) => `import { test, expect } from '@playwright/test';
test('t', async ({ page }) => {
  await page.goto('/checkout');
  ${line}
});
`

  it('fires on a visible check on the page body, with its line', () => {
    const scan = scanAntiPatterns(body("await expect(page.locator('body')).toBeVisible();"))
    expect(scan.wholePageVisible).toEqual({
      matched: true,
      locations: [{ line: 4, snippet: "await expect(page.locator('body')).toBeVisible();" }],
    })
  })

  it('fires on html and :root too', () => {
    expect(scanAntiPatterns(body("await expect(page.locator('html')).toBeVisible();")).wholePageVisible.matched).toBe(true)
    expect(scanAntiPatterns(body("await expect(page.locator(':root')).toBeVisible();")).wholePageVisible.matched).toBe(true)
  })

  it('does not fire on a text check on the body, or a visible check on a real element', () => {
    expect(scanAntiPatterns(body("await expect(page.locator('body')).toContainText('Order placed');")).wholePageVisible.matched).toBe(false)
    expect(scanAntiPatterns(body("await expect(page.getByRole('button', { name: 'Pay' })).toBeVisible();")).wholePageVisible.matched).toBe(false)
  })

  it('does not fire on a "not visible" check on the body', () => {
    expect(scanAntiPatterns(body("await expect(page.locator('body')).not.toBeVisible();")).wholePageVisible.matched).toBe(false)
  })
})

describe('isWholePageLocator', () => {
  /** The first `page.locator(...)` call in an expression. */
  const locatorIn = (expr: string): ts.Node => {
    const sf = ts.createSourceFile('x.ts', expr, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    let found: ts.Node | undefined
    const walk = (n: ts.Node) => {
      if (!found && ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'locator') found = n
      ts.forEachChild(n, walk)
    }
    walk(sf)
    if (!found) throw new Error(`no locator call in ${expr}`)
    return found
  }

  it('accepts exactly body, html and :root on page', () => {
    for (const sel of ['body', 'html', ':root']) {
      expect(isWholePageLocator(locatorIn(`page.locator('${sel}')`))).toBe(true)
    }
    expect(isWholePageLocator(locatorIn('page.locator(`body`)'))).toBe(true)
  })

  it('matches the selector as written: no trim, no case folding, no "the"', () => {
    for (const sel of [' body', 'body ', 'BODY', 'Html', 'the body', ' :root ']) {
      expect(isWholePageLocator(locatorIn(`page.locator('${sel}')`))).toBe(false)
    }
  })

  it('never reads a selector as a whole-page word', () => {
    for (const sel of ['screen', 'page', 'page body', 'whole page']) {
      expect(isWholePageLocator(locatorIn(`page.locator('${sel}')`))).toBe(false)
    }
  })

  it('rejects a narrowed locator, a locator inside an element, and a non-literal selector', () => {
    expect(isWholePageLocator(locatorIn("page.locator('body', { hasText: 'Paid' })"))).toBe(false)
    expect(isWholePageLocator(locatorIn("dialog.locator('body')"))).toBe(false)
    expect(isWholePageLocator(locatorIn('page.locator(sel)'))).toBe(false)
  })

  it('says nothing about the matcher: a bare whole-page locator is still recognized', () => {
    // A count of every whole-page check, whatever the matcher, reuses
    // this recognizer, so it must not depend on `toBeVisible`.
    expect(isWholePageLocator(locatorIn("expect(page.locator('body')).toHaveText('x')"))).toBe(true)
  })
})

describe("an app's shell as the whole page", () => {
  // The shell (`#root`, `#app`, `#__next`, `main`) is on every page an app
  // draws, the sign-in page included, so finding it visible proves nothing.
  const scan = (line: string) => scanAntiPatterns(`test('t', async ({ page }) => {\n  ${line}\n})`).wholePageVisible.matched

  it.each(['main', '#root', '#app', '#__next'])('flags page.locator(%j) visible', (sel) => {
    expect(scan(`await expect(page.locator('${sel}')).toBeVisible();`)).toBe(true)
  })

  it('flags a direct, unnarrowed page.getByRole("main") visible', () => {
    expect(scan("await expect(page.getByRole('main')).toBeVisible();")).toBe(true)
  })

  it.each([
    "await expect(page.locator('main table')).toBeVisible();",
    "await expect(page.getByRole('main', { name: 'Results' })).toBeVisible();",
    "await expect(page.getByRole('main').getByRole('table')).toBeVisible();",
    "await expect(page.getByRole('navigation')).toBeVisible();",
    "await expect(dialog.getByRole('main')).toBeVisible();",
  ])('leaves a narrowed or other target alone: %s', (line) => {
    expect(scan(line)).toBe(false)
  })
})

describe('checks that prove nothing: cantFail, caughtCheck and a wider silentSkipGuard', () => {
  const found = (line: string) => {
    const scan = scanAntiPatterns(`test('t', async ({ page }) => {\n  const rows = page.getByRole('row')\n  const balance = await readBalance()\n  ${line}\n})`)
    return (['cantFail', 'caughtCheck', 'silentSkipGuard'] as const).filter(id => scan[id].matched)
  }

  it.each([
    'await expect(true).toBe(true)',
    'await expect(page).toHaveURL(/.*/)',
    'await expect(page).toHaveURL(/^.*$/)',
    'await expectUrl(page, { matches: /.*/ })',
    "expect(page.url()).toContain('')",
    'expect(await rows.count()).toBeGreaterThanOrEqual(0)',
  ])('finds %s as a check that can\'t fail', (line) => {
    expect(found(line)).toEqual(['cantFail'])
  })

  it.each([
    'expect(3).toBe(await rows.count())',
    'await expect(page).toHaveURL(/.*/i)',
    'await expect(page).toHaveTitle(/.+/)',
    "expect(await rows.allInnerTexts()).toContain('')",
    'expect(balance).toBeGreaterThanOrEqual(0)',
    'await expect(true).toBe(false)',
  ])('leaves %s alone', (line) => {
    expect(found(line)).toEqual([])
  })

  it.each([
    'try { await expect(rows).toBeVisible() } catch {}',
    'try { await expect(rows).toBeVisible() } catch (e) { if (retry) throw e }',
    'await expect(rows).toBeVisible().catch(() => {})',
    'try { try { await expect(rows).toBeVisible() } catch (e) { throw e } } catch {}',
  ])('finds %s as a caught check', (line) => {
    expect(found(line)).toEqual(['caughtCheck'])
  })

  it('leaves a check whose catch always throws it again', () => {
    expect(found('try { await expect(rows).toBeVisible() } catch (e) { await page.screenshot(); throw e }')).toEqual([])
  })

  it('leaves a .catch() with no handler, which passes the failure on', () => {
    expect(found('await expect(rows).toBeVisible().catch()')).toEqual([])
  })

  it.each(['isVisible', 'isEnabled', 'isChecked'])('finds a %s() guard as a silent skip', (state) => {
    expect(found(`if (await rows.${state}()) { await rows.first().click() }`)).toEqual(['silentSkipGuard'])
  })
})

describe('emptyAssertion is unchanged by the whole-page check', () => {
  // Each line paired with whether emptyAssertion fired on it before the
  // whole-page check existed. A bare `expect(page.locator('body'))` is
  // still an empty assertion and is not a whole-page visible check.
  const cases: Array<[string, boolean, boolean]> = [
    ["await expect(page.locator('body'));", true, false],
    ["await expect(page.locator('body')).toBeVisible();", false, true],
    ["await expect(page.locator('html')).toBeVisible();", false, true],
    ["await expect(page.locator('body')).toContainText('Paid');", false, false],
    ["await expect(page.getByRole('heading'));", true, false],
    ["await expect(page.getByRole('heading')).toBeVisible();", false, false],
  ]
  it.each(cases)('%s', (line, empty, whole) => {
    const scan = scanAntiPatterns(`test('t', async ({ page }) => {\n  ${line}\n})`)
    expect(scan.emptyAssertion.matched).toBe(empty)
    expect(scan.wholePageVisible.matched).toBe(whole)
  })
})

describe('scanAntiPatterns — yesNoCheck', () => {
  // A script with a function of its own that answers yes or no, and one
  // that is imported, as the helpers and a team's own utilities are.
  const found = (line: string) => {
    const scan = scanAntiPatterns(`import { expectSorted } from './sorting'
import { rowsMatch } from '../utils/rows'
const isOrdered = (values: string[]) => values.every((v, i) => i === 0 || values[i - 1]! <= v)
async function readKeys(page: any): Promise<string[]> { return page.getByRole('cell').allInnerTexts() }
test('t', async ({ page }) => {
  const rows = page.getByRole('row')
  ${line}
})`)
    return scan.yesNoCheck.locations.length
  }

  it.each([
    'await expect.poll(async () => isOrdered(await readKeys(page))).toBe(true)',
    'await expect.poll(async () => { const keys = await readKeys(page); return isOrdered(keys) }).toBe(true)',
    'expect(isOrdered(await readKeys(page))).toBe(true)',
    'expect(!isOrdered(await readKeys(page))).toBe(false)',
    'expect(isOrdered(await readKeys(page))).toBeTruthy()',
    'expect(isOrdered(await readKeys(page))).toEqual(true)',
    'const ok = isOrdered(await readKeys(page))\n  expect(ok).toBe(true)',
    "expect(isOrdered(await readKeys(page)), 'the rows are in date order').toBe(true)",
    "await expect.poll(async () => isOrdered(await readKeys(page)), { message: 'sorted by date' }).toBe(true)",
  ])('finds %s', (line) => {
    expect(found(line)).toBe(1)
  })

  it.each([
    // A whole-value comparison prints both values when it fails.
    'await expect.poll(() => readKeys(page)).toEqual([...expected])',
    "expect(await readKeys(page)).toEqual(['a', 'b'])",
    // Our sort helper, and Playwright's own reads, are not the script's own.
    "await expectSorted(rows.locator('td:nth-child(2)'), { by: 'date', direction: 'descending' })",
    'expect(await rows.first().isVisible()).toBe(true)',
    // A team's imported function: not proven to say nothing.
    'expect(rowsMatch(await readKeys(page))).toBe(true)',
    // A message built from what it read says what it saw.
    'const keys = await readKeys(page)\n  expect(isOrdered(keys), `rows in date order: ${keys.join(", ")}`).toBe(true)',
    'const keys = await readKeys(page)\n  expect(isOrdered(keys), "rows: " + keys.join(", ")).toBe(true)',
    'await expect.poll(async () => isOrdered(await readKeys(page)), { message: `rows: ${await readKeys(page)}` }).toBe(true)',
    // A yes-or-no matcher on something other than true or false.
    'expect(isOrdered(await readKeys(page))).toBe(3)',
    // A message that may come from a spread can't be read, so it may say
    // what it saw.
    'const details = { message: `rows: ${rows}` }\n  await expect.poll(async () => isOrdered(await readKeys(page)), { ...details, timeout: 1000 }).toBe(true)',
  ])('leaves %s alone', (line) => {
    expect(found(line)).toBe(0)
  })

  /** Whether each yes-or-no match is proven: sure to print only true or false. */
  const proven = (line: string) => findAntiPatterns(`const isOrdered = (values: string[]) => values.every((v, i) => i === 0 || values[i - 1]! <= v)
function hasRows(n: number): boolean { if (n < 0) throw new Error('no'); return n > 0 }
function maybe(n: number) { if (n > 0) return true; return n }
async function readKeys(page: any): Promise<string[]> { return page.getByRole('cell').allInnerTexts() }
test('t', async ({ page }) => {
  ${line}
})`).filter(m => m.id === 'yesNoCheck').map(m => m.proven)

  it('proves a function that answers true or false on every path', () => {
    expect(proven('expect(isOrdered(await readKeys(page))).toBe(true)')).toEqual([true])
    expect(proven('expect(hasRows(3)).toBeTruthy()')).toEqual([true])
  })

  it("doesn't prove a function that may return something else, whose value a failure would print", () => {
    // Playwright prints the list it received when it isn't false.
    expect(proven('expect(await readKeys(page)).toEqual(false)')).toEqual([false])
    expect(proven('expect(maybe(3)).toBe(true)')).toEqual([false])
  })
})
