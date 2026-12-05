/**
 * The shared source-rewrite seam both agents call.
 *
 * The point of the helper is that a transform added here reaches the
 * generator AND the healer without either being remembered separately.
 * These prove the seam's own contract — the chain runs, the result shape
 * holds, a no-op is reported as unchanged — with the real transforms, no
 * mocks.
 */
import { describe, it, expect } from 'vitest'
import { applySourceRewrites, saveAppAddressesAsPaths } from '../applySourceRewrites.js'
import { injectDownloadWatch } from '@server/infrastructure/playwright/downloadWatch.js'
import { injectInterTestPause, INTER_TEST_PAUSE_MARKER } from '@server/infrastructure/playwright/interTestPause.js'

describe('applySourceRewrites', () => {
  it('runs the role-as-tag rewrite and reports it in stats', () => {
    const out = applySourceRewrites("await page.locator('definition').click()", {
      file: 'tests/a.spec.ts',
    })
    expect(out.code).toBe("await page.getByRole('definition').click()")
    expect(out.changed).toBe(true)
    expect(out.stats['role:definition']).toBe(1)
  })

  it('returns the source unchanged, with empty stats, when nothing applies', () => {
    const src = "await page.getByRole('button').click()\n"
    const out = applySourceRewrites(src, { file: 'tests/a.spec.ts' })
    expect(out.code).toBe(src)
    expect(out.changed).toBe(false)
    expect(out.stats).toEqual({})
  })

  it('turns a typed value into a field, adds the read and its import, and reports the field', () => {
    const src = `import { test, expect } from '@playwright/test'
test('leave', async ({ page }) => {
  await page.goto('/leave')
  await page.getByLabel('Days').fill('10')
  await expect(page.getByRole('status')).toHaveText('Annual')
})
`
    const out = applySourceRewrites(src, {
      file: 'tests/leave.spec.ts',
      testCaseId: 'tc-1',
      plannedDataFields: [{ key: 'leaveType', value: 'Annual', source: 'assertion' }],
    })
    expect(out.addedDataFields).toEqual([{ key: 'days', value: '10', source: 'fill' }])
    expect(out.code).toContain("const data = await readData('tc-1')")
    expect(out.code).toMatch(/import \{ readData \} from '\.\/shared-set'/)
    expect(out.code).toContain('.fill(data.days)')
    // The planned value the first swap skipped for want of a read.
    expect(out.code).toContain('toHaveText(data.leaveType)')
    expect(out.stats.typedValues).toBe(1)
  })

  it("swaps a found value only where it is typed, picked or checked, never in the test's or a step's title", () => {
    const src = `import { test, expect } from '@playwright/test'
import { readData } from './shared-set'
test('Pat Kim', async ({ page }) => {
  const data = await readData('tc-1')
  await test.step('Pat Kim', async () => {
    await page.getByLabel('Employee Name').fill('Pat Kim')
    await expect(page.getByText('Pat Kim')).toBeVisible()
  })
})
`
    // First attempt: the value becomes a field.
    const first = applySourceRewrites(src, { file: 'tests/a.spec.ts', testCaseId: 'tc-1' })
    expect(first.addedDataFields).toEqual([{ key: 'employeeName', value: 'Pat Kim', source: 'fill' }])
    // A later attempt that types it again, with the field already found.
    const again = applySourceRewrites(src, { file: 'tests/a.spec.ts', testCaseId: 'tc-1', foundDataFields: first.addedDataFields })
    expect(again.addedDataFields).toEqual([])
    for (const out of [first, again]) {
      expect(out.code).toContain("test('Pat Kim', async")
      expect(out.code).toContain("test.step('Pat Kim', async")
      expect(out.code).toContain('.fill(data.employeeName)')
      expect(out.code).toContain('getByText(data.employeeName)')
    }
  })

  it('leaves typed values alone without a test id, as for a sign-in helper', () => {
    const src = "test('a', async ({ page }) => {\n  await page.getByLabel('Tenant').fill('acme')\n})\n"
    const out = applySourceRewrites(src, { file: 'tests/_fixtures/a.spec.ts' })
    expect(out.code).toBe(src)
    expect(out.addedDataFields).toEqual([])
  })

  it('always returns the current source, so a caller never null-checks', () => {
    // The contract that keeps the two call sites from diverging: `code` is
    // present whether or not anything changed (parameterizePlannedValues,
    // wrapped inside, returns null for a no-op — the helper absorbs that).
    const src = 'const x = 1\n'
    expect(applySourceRewrites(src, { file: 'tests/a.spec.ts' }).code).toBe(src)
  })

  it('adds the shared-set import and reports it', () => {
    const out = applySourceRewrites("test('x', async () => { await claimRow('s', 'c') })\n", {
      file: 'tests/deep/a.spec.ts',
    })
    expect(out.code).toContain("import { claimRow } from")
    expect(out.changed).toBe(true)
    expect(out.stats.sharedSetImport).toBe(1)
  })
})

describe('applySourceRewrites — what a run adds to its copy', () => {
  const stored = "// testCaseId=tc-1\nimport { test } from '@playwright/test'\ntest('a', async () => {})\n"

  it('takes off the watcher a run copy carries, so no agent saves it', () => {
    const out = applySourceRewrites(injectDownloadWatch(stored, 'forms/a.spec.ts'), { file: 'tests/forms/a.spec.ts' })
    expect(out.code).toBe(stored)
    expect(out.stats.runOnlyCodeRemoved).toBe(1)
  })

  it('takes off the pause and the watcher a paced run copy carries, in the order the run added them', () => {
    // The executor adds the pause, then the watcher.
    const runCopy = injectDownloadWatch(injectInterTestPause(stored, 2000), 'forms/a.spec.ts')
    const out = applySourceRewrites(runCopy, { file: 'tests/forms/a.spec.ts' })
    expect(out.code).toBe(stored)
    expect(out.code).not.toContain(INTER_TEST_PAUSE_MARKER)
    expect(out.stats.runOnlyCodeRemoved).toBe(1)
  })
})

describe('applySourceRewrites — the first goto', () => {
  it('points it at the plan URL and saves it as appUrl, counting both without logging the URL', () => {
    const out = applySourceRewrites("test('t', async ({ page }) => { await page.goto('/') })", {
      file: 'tests/a.spec.ts',
      planStartUrl: 'https://ppubs.uspto.gov/basic/search',
      baseUrl: 'https://ppubs.uspto.gov/basic/',
    })
    expect(out.code).toContain("page.goto(appUrl('/search'))")
    expect(out.code).toContain("import { appUrl } from './app'")
    expect(out.changed).toBe(true)
    expect(out.stats).toEqual({ firstGoto: 1, appAddress: 1 })
  })

  it('skips the check when no base URL is given', () => {
    const src = "test('t', async ({ page }) => { await page.goto('/') })"
    expect(applySourceRewrites(src, { file: 'tests/a.spec.ts' }).code).toBe(src)
  })
})

describe("applySourceRewrites — the app's address", () => {
  const VARIANT = 'https://site/basic/'
  const DEPLOYED = 'https://dev.site/basic/'

  it('saves a full address under the variant as appUrl, with its import (criterion 1)', () => {
    const out = applySourceRewrites("test('t', async ({ page }) => {\n  await page.goto('https://site/basic/login')\n})\n", {
      file: 'tests/a.spec.ts',
      baseUrl: VARIANT,
      variantAddress: VARIANT,
    })
    expect(out.code).toBe("import { appUrl } from './app'\ntest('t', async ({ page }) => {\n  await page.goto(appUrl('/login'))\n})\n")
    expect(out.stats.appAddress).toBe(1)
  })

  it('saves the deployment and the variant address as the same path on a CI run (criterion 3)', () => {
    const src = [
      "test('t', async ({ page }) => {",
      "  await page.goto('https://dev.site/basic/login')",
      "  await expect(page).toHaveURL('https://site/basic/login')",
      '})',
      '',
    ].join('\n')
    const out = applySourceRewrites(src, { file: 'tests/a.spec.ts', baseUrl: DEPLOYED, variantAddress: VARIANT })
    expect(out.code).toContain("page.goto(appUrl('/login'))")
    expect(out.code).toContain("toHaveURL(appUrl('/login'))")
    expect(out.code).not.toContain('site/basic')
  })

  it('leaves another site alone, and changes nothing on a second pass', () => {
    const src = "test('t', async ({ page }) => {\n  await page.goto('https://secure.login.gov/')\n})\n"
    const ctx = { file: 'tests/a.spec.ts', baseUrl: VARIANT, variantAddress: VARIANT }
    expect(applySourceRewrites(src, ctx).changed).toBe(false)
    const once = applySourceRewrites("test('t', async ({ page }) => { await page.goto('https://site/basic/x') })", ctx).code
    expect(applySourceRewrites(once, ctx).changed).toBe(false)
  })
})

describe('saveAppAddressesAsPaths', () => {
  it('is the same step the rewrite chain runs, so the startup pass saves the same thing', () => {
    const src = "test('t', async ({ page }) => {\n  await page.goto('https://site/basic/login')\n})\n"
    const chain = applySourceRewrites(src, { file: 'tests/deep/a.spec.ts', baseUrl: 'https://site/basic/' }).code
    expect(saveAppAddressesAsPaths(src, 'tests/deep/a.spec.ts', ['https://site/basic/']).code).toBe(chain)
  })

  it('returns the source untouched, with a count of 0, when nothing is under the address', () => {
    const src = "await page.goto('https://other.site/')"
    expect(saveAppAddressesAsPaths(src, 'tests/a.spec.ts', ['https://site/'])).toEqual({ code: src, count: 0 })
  })
})

describe('applySourceRewrites — a Test Data value in a check on the address', () => {
  const ctx = {
    file: 'tests/shop/search.spec.ts',
    testCaseId: 'tc-1',
    baseUrl: 'https://site/basic/',
    variantAddress: 'https://site/basic/',
    plannedDataFields: [{ key: 'searchKeyword', value: 'laptops', source: 'fill' as const }],
  }
  const spec = (check: string, typed = 'data.searchKeyword') => `import { test, expect } from '@playwright/test'
import { appUrl } from '../app'
import { readData } from '../shared-set'
test('finds laptops', async ({ page }) => {
  await page.goto(appUrl('/'))
  const data = await readData('tc-1')
  await page.getByLabel('Search').fill(${typed})
  ${check}
})
`

  it("reads the field in an address the address rewrite first turned into appUrl, and adds the helper's import (criterion 6)", () => {
    const out = applySourceRewrites(spec("await expect(page).toHaveURL('https://site/basic/search?query=laptops')"), ctx)
    expect(out.code).toContain("await expectUrl(page, { exactly: appUrl('/search'), params: { query: data.searchKeyword } })")
    expect(out.code).toContain("import { expectUrl } from '../app'\n")
    expect(out.code).toContain("test('finds laptops'")
    expect(out.stats).toEqual({ appAddress: 1, urlValues: 1 })
    expect(applySourceRewrites(out.code, ctx).changed).toBe(false)
  })

  it('reads a field the typed-value rewrite found in the same pass, and leaves other text with its value (criterion 18)', () => {
    const check = "await expect(page).toHaveURL(/\\/search\\?query=laptops/)\n  await page.getByTitle('laptops').click()"
    const out = applySourceRewrites(spec(check, "'laptops'"), { ...ctx, plannedDataFields: [] })
    expect(out.addedDataFields).toEqual([{ key: 'search', value: 'laptops', source: 'fill' }])
    expect(out.code).toContain('await expectUrl(page, { matches: /\\/search\\?/, params: { query: data.search } })')
    expect(out.code).toContain("getByTitle('laptops')")
  })

  it('reads a field found on an earlier pass, in a value quoted in the helper too', () => {
    const out = applySourceRewrites(spec("await expectUrl(page, { params: { query: 'laptops' } })", 'data.search'), {
      ...ctx, plannedDataFields: [], foundDataFields: [{ key: 'search', value: 'laptops', source: 'fill' }],
    })
    expect(out.code).toContain('await expectUrl(page, { params: { query: data.search } })')
  })

  it('leaves a script with no URL check, and one whose checks hold no data, byte for byte (criterion 15)', () => {
    for (const check of ["await expect(page.getByRole('list')).toBeVisible()", "await expect(page).toHaveURL(appUrl('/search?tab=all'))", 'await expect(page).toHaveURL(/\\/search/)']) {
      expect(applySourceRewrites(spec(check), ctx)).toMatchObject({ code: spec(check), changed: false, stats: {} })
    }
  })
})

describe('applySourceRewrites — an address and a data value in one regex', () => {
  it('takes the address out and reads the field, and saving it again changes nothing', () => {
    const ctx = { file: 'tests/search.spec.ts', testCaseId: 'tc-1', baseUrl: 'https://site.example/basic/', variantAddress: 'https://site.example/basic/', plannedDataFields: [{ key: 'searchKeyword', value: 'laptops', source: 'fill' as const }] }
    const code = [
      "import { test, expect } from '@playwright/test'",
      "test('search', async ({ page }) => {",
      "  await page.goto('/basic/search')",
      "  const data = await readData('tc-1')",
      "  await page.getByLabel('Search').fill(data.searchKeyword)",
      String.raw`  await expect(page).toHaveURL(/https:\/\/site\.example\/basic\/search\?query=laptops/)`,
      String.raw`  await page.waitForURL(/^https:\/\/site\.example\/basic\/search\?query=laptops/)`,
      '})',
      '',
    ].join('\n')
    const once = applySourceRewrites(code, ctx)
    expect(once.code).toContain(String.raw`await expectUrl(page, { matches: appUrl(/\/search\?/), params: { query: data.searchKeyword } })`)
    expect(once.code).toContain(String.raw`await page.waitForURL(appUrl(/^\/search\?/))`)
    expect(once.code).not.toContain('laptops')
    expect(once.code).not.toContain('site')
    expect(once.code).toMatch(/import \{[^}]*appUrl[^}]*\} from '\.\/app'/)
    expect(applySourceRewrites(once.code, ctx).code).toBe(once.code)
  })
})
