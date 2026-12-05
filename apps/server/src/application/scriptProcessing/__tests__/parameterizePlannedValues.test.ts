/**
 * parameterizePlannedValues — unit tests.
 *
 * The deterministic swap that rewrites a planned data value the generator
 * left hardcoded inline (in a locator / assertion / fill) to a
 * `data.<key>` reference, so the contract gate passes on the current
 * attempt instead of burning the retry budget. Every skip degrades to the
 * current retry behavior, so the tests pin BOTH what it rewrites and what
 * it deliberately declines.
 */
import { describe, it, expect } from 'vitest'
import { parameterizePlannedValues } from '@server/application/scriptProcessing/parameterizePlannedValues.js'
import { findLegacyTestDataViolations } from '@server/application/scriptProcessing/validation.js'
import type { IPlannedDataField } from '@server/db/models/plannedDataField.js'

function pf(key: string, value: string, extra: Partial<IPlannedDataField> = {}): IPlannedDataField {
  return { key, value, source: 'fill', ...extra }
}

/** A spec that already reads its data (the swap's precondition) with a
 * body inserted verbatim. */
const spec = (body: string) => `import { test, expect } from '@playwright/test'
import { readData } from './shared-set'
test('search', async ({ page }) => {
  await page.goto('/admin')
  const data = await readData('tc-1')
${body}
})
`

describe('parameterizePlannedValues', () => {
  it('rewrites a planned value in locator, fill, and assertion to data.<key>', () => {
    const s = spec(`  await page.getByRole('option', { name: 'ESS' }).click()
  await page.fill('#role', 'ESS')
  await expect(cell).toContainText('ESS')`)
    const out = parameterizePlannedValues(s, [pf('userRole', 'ESS')])
    expect(out).not.toBeNull()
    expect(out).toContain('{ name: data.userRole }')
    expect(out).toContain("await page.fill('#role', data.userRole)")
    expect(out).toContain('toContainText(data.userRole)')
    expect(out).not.toContain("'ESS'")
    // The rewritten spec now honors the contract gate — no retry needed.
    expect(findLegacyTestDataViolations(out!, 'tc-1', [pf('userRole', 'ESS')])).toEqual([])
  })

  it('leaves a substring / embedded occurrence untouched (whole-quoted only)', () => {
    const s = spec(`  await page.fill('#country', 'ADDRESS')
  await page.getByText('search ESS users')`)
    // Neither 'ADDRESS' (contains ESS) nor the embedded title is a
    // whole-quoted 'ESS', so there is nothing to swap.
    expect(parameterizePlannedValues(s, [pf('userRole', 'ESS')])).toBeNull()
  })

  it('leaves a title that quotes the value, and swaps the value itself', () => {
    const title = `await test.step('The URL parameter "query" is "grants"', async () => {`
    const s = spec(`  ${title}
    await page.fill('#q', 'grants'); await page.fill("#r", "grants")
    await expect(page).toHaveTitle(\`grants\`)
  })`)
    expect(parameterizePlannedValues(s, [pf('term', 'grants')])).toBe(spec(`  ${title}
    await page.fill('#q', data.term); await page.fill("#r", data.term)
    await expect(page).toHaveTitle(data.term)
  })`))
  })

  it('returns null when the spec has no readData data binding', () => {
    const s = `test('x', async ({ page }) => { await page.fill('#r', 'ESS') })`
    expect(parameterizePlannedValues(s, [pf('userRole', 'ESS')])).toBeNull()
  })

  it('skips an ambiguous value but still fixes an unambiguous one', () => {
    const s = spec(`  await page.fill('#a', 'ESS')
  await page.fill('#scope', 'Admin')`)
    const out = parameterizePlannedValues(s, [pf('roleA', 'ESS'), pf('roleB', 'ESS'), pf('scope', 'Admin')])
    expect(out).not.toBeNull()
    // 'ESS' maps to two keys → ambiguous → left as-is (gate re-flags → retry).
    expect(out).toContain("await page.fill('#a', 'ESS')")
    // 'Admin' maps to one key → rewritten.
    expect(out).toContain("await page.fill('#scope', data.scope)")
  })

  it('skips a field whose key is not identifier-safe', () => {
    const s = spec(`  await page.fill('#r', 'ESS')`)
    // 'user-role' fails isValidDataFieldKey → nothing swapped → null.
    expect(parameterizePlannedValues(s, [pf('user-role', 'ESS')])).toBeNull()
  })

  it('ignores short values and file fields', () => {
    const s = spec(`  await page.fill('#flag', 'Y')
  await page.setInputFiles('#doc', 'resume.pdf')`)
    const out = parameterizePlannedValues(s, [
      pf('flag', 'Y'), // <2 chars
      pf('doc', 'resume.pdf', { kind: 'file' }), // file field, no string hardcode
    ])
    expect(out).toBeNull()
  })

  it('does not rewrite a value in an import specifier or an object-literal key', () => {
    const s = `import { test } from 'ESS'
import { readData } from './shared-set'
test('x', async ({ page }) => {
  const data = await readData('tc-1')
  const cfg = { 'ESS': 1 }
  await page.getByRole('option', { name: 'ESS' }).click()
})
`
    const out = parameterizePlannedValues(s, [pf('userRole', 'ESS')])
    expect(out).not.toBeNull()
    expect(out).toContain("from 'ESS'") // module specifier — untouched
    expect(out).toContain("{ 'ESS': 1 }") // object key — untouched
    expect(out).toContain('{ name: data.userRole }') // real locator value — swapped
  })

  it('does not rewrite a module specifier split across newlines', () => {
    const s = `import { readData } from './shared-set'
test('x', async ({ page }) => {
  const data = await readData('tc-1')
  const mod = await import(
    'ESS'
  )
  await page.getByRole('option', { name: 'ESS' }).click()
})
`
    const out = parameterizePlannedValues(s, [pf('userRole', 'ESS')])
    expect(out).not.toBeNull()
    // The multi-line dynamic-import path stays a string literal…
    expect(out).toContain("'ESS'\n  )")
    // …while the real locator value is swapped.
    expect(out).toContain('{ name: data.userRole }')
  })

  it('does not treat a commented-out readData as the data binding', () => {
    const s = `import { readData } from './shared-set'
test('x', async ({ page }) => {
  // const data = await readData('tc-1')
  await page.fill('#role', 'ESS')
})
`
    // No REAL binding → emitting data.<key> would be unbound → decline.
    expect(parameterizePlannedValues(s, [pf('userRole', 'ESS')])).toBeNull()
  })

  it('returns null when there is nothing to swap', () => {
    const clean = spec(`  await page.getByLabel('Org').fill(data.userRole)`)
    expect(parameterizePlannedValues(clean, [pf('userRole', 'ESS')])).toBeNull()
    expect(parameterizePlannedValues(clean, [])).toBeNull()
    expect(parameterizePlannedValues(clean, undefined)).toBeNull()
  })

  it('rewrites a metacharacter-laden value correctly', () => {
    const s = spec(`  await el.fill('$1,000.00 (USD)')`)
    const out = parameterizePlannedValues(s, [pf('amount', '$1,000.00 (USD)')])
    expect(out).not.toBeNull()
    expect(out).toContain('await el.fill(data.amount)')
    expect(out).not.toContain("'$1,000.00 (USD)'")
  })
})
