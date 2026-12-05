/**
 * The seed spec `generateDefaultSeed` writes: the variant's plain seed, and
 * the setup seed the generator writes at a test's own file before exploring
 * it (ADR 0041), which adds a marker, the test's name and a saved session.
 */
import { describe, it, expect } from 'vitest'
import { generateDefaultSeed } from '@server/application/scriptProcessing/seedGenerator.js'

describe('generateDefaultSeed', () => {
  it('writes the plain seed exactly as before when given no options', () => {
    expect(generateDefaultSeed('https://app.example.test/')).toBe(
      "import { test } from '@playwright/test';\n\ntest('seed', async ({ page }) => {\n  await page.goto('https://app.example.test/');\n});\n",
    )
  })

  it('adds a marker first, a saved session, and the test name, with quotes kept safe', () => {
    const seed = generateDefaultSeed('/pim/viewEmployeeList', {
      marker: '// a marker',
      testName: 'Set up "O\'Brien\'s record"',
      storageState: '.auth/Clerk.json',
    })
    expect(seed.split('\n')[0]).toBe('// a marker')
    expect(seed).toContain("test.use({ storageState: '.auth/Clerk.json' });")
    expect(seed).toContain("test('Set up \"O\\'Brien\\'s record\"', async ({ page }) => {")
    expect(seed).toContain("await page.goto('/pim/viewEmployeeList');")
  })
})
