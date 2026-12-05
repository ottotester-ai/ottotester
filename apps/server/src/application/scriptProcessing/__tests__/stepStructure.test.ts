/**
 * Unit tests for `analyzeStepStructure` and `resolveAssertionRatioMax`.
 * Locks the contract that drives the
 * `generator_write_test` tool-level precondition: a spec must contain
 * at least one `await test.step(...)` block, and the file-wide
 * `await expect(` / `await test.step(` ratio must not exceed the cap
 * (default 2.5, overridable via `MAX_GENERATOR_ASSERTION_RATIO`).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  analyzeStepStructure,
  DEFAULT_ASSERTION_RATIO_MAX,
  resolveAssertionRatioMax,
} from '@server/application/scriptProcessing/stepStructure.js'

describe('analyzeStepStructure — basic counting', () => {
  it('counts 5 steps + 4 expects (ratio 0.8) — accept territory', () => {
    const code = `
      import { test, expect } from '@playwright/test';
      test('happy path', async ({ page }) => {
        await test.step('navigate', async () => { await page.goto('/'); });
        await test.step('open', async () => {
          await page.click('button');
          await expect(page).toHaveURL(/\\/dashboard/);
        });
        await test.step('search', async () => {
          await page.fill('#q', 'x');
          await expect(page.locator('.results')).toBeVisible();
        });
        await test.step('detail', async () => {
          await page.click('.results a');
          await expect(page.getByRole('heading')).toBeVisible();
        });
        await test.step('close', async () => {
          await page.goBack();
          await expect(page).toHaveURL(/\\/$/);
        });
      });
    `
    const { totalSteps, totalExpects, ratio, missingTestStep } = analyzeStepStructure(code)
    expect(totalSteps).toBe(5)
    expect(totalExpects).toBe(4)
    expect(ratio).toBeCloseTo(0.8, 5)
    expect(missingTestStep).toBe(false)
  })

  it('counts 5 steps + 7 expects (ratio 1.4 — under the 2.5 default)', () => {
    const stepBlock = (i: number) => `
        await test.step('step ${i}', async () => {
          await page.click('#a${i}');
          ${i % 2 === 0 ? 'await expect(page).toHaveURL(/x/);' : ''}
          ${i < 3 ? 'await expect(page.locator(\'.r\')).toBeVisible();' : ''}
        });`
    const code = `test('t', async ({ page }) => {${[1, 2, 3, 4, 5].map(stepBlock).join('')}});`
    // Hand-count: i=1: 0+1=1, i=2: 1+1=2, i=3: 0+1=1, i=4: 1+0=1, i=5: 0+0=0 → 5 expects;
    // adjust the fixture to land exactly on 7 expects with 5 steps below.
    const handTuned = `
      test('t', async ({ page }) => {
        await test.step('s1', async () => {
          await page.click('#a');
          await expect(page).toHaveURL(/a/);
        });
        await test.step('s2', async () => {
          await page.click('#b');
          await expect(page.locator('.x')).toBeVisible();
        });
        await test.step('s3', async () => {
          await page.fill('#c', 'v');
          await expect(page.locator('.y')).toHaveText('v');
        });
        await test.step('s4', async () => {
          await page.click('#d');
          await expect(page).toHaveURL(/done/);
          await expect(page.locator('.z')).toBeVisible();
        });
        await test.step('s5', async () => {
          await expect(page.locator('.q')).toBeVisible();
          await expect(page.locator('.r')).toBeVisible();
        });
      });
    `
    expect(code).toBeTruthy() // sanity guard against accidental dead var removal
    const { totalSteps, totalExpects, ratio, missingTestStep } = analyzeStepStructure(handTuned)
    expect(totalSteps).toBe(5)
    expect(totalExpects).toBe(7)
    expect(ratio).toBeCloseTo(1.4, 5)
    expect(ratio).toBeLessThan(DEFAULT_ASSERTION_RATIO_MAX)
    expect(missingTestStep).toBe(false)
  })

  it('counts 4 steps + 12 expects (ratio 3.0 — over the 2.5 default)', () => {
    const code = `
      test('t', async ({ page }) => {
        await test.step('s1', async () => {
          await page.click('#a');
          await expect(page).toHaveURL(/a/);
          await expect(page.locator('.x1')).toBeVisible();
          await expect(page.locator('.x2')).toBeVisible();
        });
        await test.step('s2', async () => {
          await page.click('#b');
          await expect(page.locator('.y1')).toBeVisible();
          await expect(page.locator('.y2')).toBeVisible();
          await expect(page.locator('.y3')).toBeVisible();
        });
        await test.step('s3', async () => {
          await expect(page.locator('.z1')).toBeVisible();
          await expect(page.locator('.z2')).toBeVisible();
        });
        await test.step('s4', async () => {
          await expect(page.locator('.q1')).toBeVisible();
          await expect(page.locator('.q2')).toBeVisible();
          await expect(page.locator('.q3')).toBeVisible();
          await expect(page.locator('.q4')).toBeVisible();
        });
      });
    `
    const { totalSteps, totalExpects, ratio, missingTestStep } = analyzeStepStructure(code)
    expect(totalSteps).toBe(4)
    expect(totalExpects).toBe(12)
    expect(ratio).toBeCloseTo(3.0, 5)
    expect(ratio).toBeGreaterThan(DEFAULT_ASSERTION_RATIO_MAX)
    expect(missingTestStep).toBe(false)
  })
})

describe('analyzeStepStructure — missing-step variants', () => {
  it('flags missingTestStep when a spec has expects but no test.step', () => {
    const code = `
      test('plain', async ({ page }) => {
        await page.goto('/');
        await expect(page).toHaveURL(/\\/$/);
        await expect(page.locator('.x')).toBeVisible();
      });
    `
    const { totalSteps, totalExpects, ratio, missingTestStep } = analyzeStepStructure(code)
    expect(totalSteps).toBe(0)
    expect(totalExpects).toBe(2)
    expect(missingTestStep).toBe(true)
    expect(ratio).toBe(Number.POSITIVE_INFINITY)
  })

  it('flags missingTestStep on a fully empty source', () => {
    const { totalSteps, totalExpects, ratio, missingTestStep } = analyzeStepStructure('')
    expect(totalSteps).toBe(0)
    expect(totalExpects).toBe(0)
    expect(missingTestStep).toBe(true)
    expect(ratio).toBe(Number.POSITIVE_INFINITY)
  })

  it('flags missingTestStep on a spec with no test() blocks at all', () => {
    const code = `
      // just a comment block, nothing else
      const helper = () => 1;
    `
    const { totalSteps, missingTestStep } = analyzeStepStructure(code)
    expect(totalSteps).toBe(0)
    expect(missingTestStep).toBe(true)
  })
})

describe('analyzeStepStructure — describe + multiple test() blocks', () => {
  it('sums steps and expects across multiple test() blocks inside a describe', () => {
    const code = `
      test.describe('group', () => {
        test('first', async ({ page }) => {
          await test.step('a', async () => {
            await expect(page).toHaveURL(/a/);
          });
          await test.step('b', async () => {
            await expect(page.locator('.b')).toBeVisible();
          });
        });
        test('second', async ({ page }) => {
          await test.step('c', async () => {
            await expect(page.locator('.c')).toBeVisible();
            await expect(page.locator('.c2')).toBeVisible();
          });
        });
      });
    `
    const { totalSteps, totalExpects, missingTestStep } = analyzeStepStructure(code)
    expect(totalSteps).toBe(3)
    expect(totalExpects).toBe(4)
    expect(missingTestStep).toBe(false)
  })

  it('counts nested test.step() — both outer and inner', () => {
    const code = `
      test('nested', async ({ page }) => {
        await test.step('outer', async () => {
          await page.click('a');
          await test.step('inner', async () => {
            await page.click('b');
            await expect(page.locator('.x')).toBeVisible();
          });
        });
      });
    `
    const { totalSteps, totalExpects } = analyzeStepStructure(code)
    expect(totalSteps).toBe(2)
    expect(totalExpects).toBe(1)
  })
})

describe('analyzeStepStructure — exclusion rules', () => {
  it('excludes await expect.poll(...) from the expects total', () => {
    const code = `
      test('t', async ({ page }) => {
        await test.step('s1', async () => {
          await page.click('a');
          await expect(page.locator('.x')).toBeVisible();
          await expect.poll(async () => (await page.locator('.y').count()), { timeout: 5000 }).toBeGreaterThan(0);
        });
      });
    `
    const { totalSteps, totalExpects } = analyzeStepStructure(code)
    expect(totalSteps).toBe(1)
    // Only the bare `await expect(...)` counts; `await expect.poll(...)` is excluded.
    expect(totalExpects).toBe(1)
  })

  it('excludes await expect.soft(...) from the expects total', () => {
    const code = `
      test('t', async ({ page }) => {
        await test.step('s1', async () => {
          await expect(page.locator('.a')).toBeVisible();
          await expect.soft(page.locator('.b')).toBeVisible();
        });
      });
    `
    const { totalSteps, totalExpects } = analyzeStepStructure(code)
    expect(totalSteps).toBe(1)
    expect(totalExpects).toBe(1)
  })

  it('excludes sync expect(...) (no leading await) from the expects total', () => {
    const code = `
      test('t', async ({ page }) => {
        await test.step('s1', async () => {
          const value = 5;
          expect(value).toBe(5);
          await expect(page.locator('.a')).toBeVisible();
        });
      });
    `
    const { totalSteps, totalExpects } = analyzeStepStructure(code)
    expect(totalSteps).toBe(1)
    expect(totalExpects).toBe(1)
  })

  it('does not match identifiers with trailing chars (myExpect, awaitExpect)', () => {
    const code = `
      test('t', async ({ page }) => {
        await test.step('s1', async () => {
          const myExpect = (x) => x;
          myExpect(page);
          // Ensure the regex requires word boundaries.
          await expect(page.locator('.a')).toBeVisible();
        });
      });
    `
    const { totalSteps, totalExpects } = analyzeStepStructure(code)
    expect(totalSteps).toBe(1)
    expect(totalExpects).toBe(1)
  })
})

describe('resolveAssertionRatioMax', () => {
  const ENV_KEY = 'MAX_GENERATOR_ASSERTION_RATIO'
  const original = process.env[ENV_KEY]

  beforeEach(() => {
    delete process.env[ENV_KEY]
  })
  afterEach(() => {
    if (original === undefined) delete process.env[ENV_KEY]
    else process.env[ENV_KEY] = original
  })

  it('returns 2.5 by default when env var is unset', () => {
    expect(resolveAssertionRatioMax()).toBe(DEFAULT_ASSERTION_RATIO_MAX)
    expect(resolveAssertionRatioMax()).toBe(2.5)
  })

  it('returns 2.5 when env var is empty or whitespace-only', () => {
    process.env[ENV_KEY] = ''
    expect(resolveAssertionRatioMax()).toBe(2.5)
    process.env[ENV_KEY] = '   '
    expect(resolveAssertionRatioMax()).toBe(2.5)
  })

  it('honors a valid positive override (changes the threshold)', () => {
    process.env[ENV_KEY] = '2.5'
    expect(resolveAssertionRatioMax()).toBe(2.5)
    process.env[ENV_KEY] = '0.75'
    expect(resolveAssertionRatioMax()).toBe(0.75)
  })

  it('falls back to default for non-finite or non-positive values', () => {
    for (const bad of ['NaN', 'abc', '-1', '0', 'Infinity', '-Infinity']) {
      process.env[ENV_KEY] = bad
      expect(resolveAssertionRatioMax()).toBe(2.5)
    }
  })

  it('overriding the cap downward flips a previously-passing spec into rejection territory', () => {
    // 5 steps + 7 expects → ratio 1.4. Default cap 2.5 → accepted.
    // Override to 1.0 → would now be rejected.
    const code = `
      test('t', async ({ page }) => {
        await test.step('s1', async () => { await expect(page).toHaveURL(/a/); });
        await test.step('s2', async () => { await expect(page).toHaveURL(/b/); });
        await test.step('s3', async () => {
          await expect(page).toHaveURL(/c/);
          await expect(page).toHaveURL(/c2/);
        });
        await test.step('s4', async () => {
          await expect(page).toHaveURL(/d/);
          await expect(page).toHaveURL(/d2/);
        });
        await test.step('s5', async () => { await expect(page).toHaveURL(/e/); });
      });
    `
    const { ratio } = analyzeStepStructure(code)
    expect(ratio).toBeCloseTo(1.4, 5)
    expect(ratio).toBeLessThan(resolveAssertionRatioMax())
    process.env[ENV_KEY] = '1.0'
    expect(ratio).toBeGreaterThan(resolveAssertionRatioMax())
  })
})
