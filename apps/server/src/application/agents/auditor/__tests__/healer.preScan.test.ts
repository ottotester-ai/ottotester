/**
 * Healer-stage delta pre-scan unit tests.
 *
 * `scanHealDelta` is pure + deterministic — the tests feed in pre-heal
 * and healed source strings and assert on the `RunHealScoreDeltaFlags`
 * shape. Coverage:
 *   - the four `introduced*` flags fire iff the pattern is in the
 *     healed source AND absent in the original (a pre-existing pattern
 *     the heal merely left alone does NOT fire)
 *   - `testRemovedOrSkipped` for deletion, `test.skip`, `test.fixme`
 *   - `assertionCountDelta` = healed `expect(...)` count minus original
 *   - `healedTestPassed` carried through verbatim
 *   - `scanOracleConformance`: each mappable kind
 *     detected/missed, `freeform` skipped, no-plan / empty case, and
 *     `scanHealDelta` attaching `oracleConformance` only when a check ran
 */
import { describe, it, expect } from 'vitest'
import {
  scanHealDelta,
  scanOracleConformance,
  computeUpstreamEdit,
} from '@server/application/agents/auditor/stages/healer.preScan.js'
import type { TypedAssertion } from '@server/db/models/mcpStep.js'

const clean = `import { test, expect } from '@playwright/test';
test('user can transfer funds', async ({ page }) => {
  await page.goto('/transfer');
  await expect(page.getByTestId('balance')).toHaveText('$900.00');
});
`

function scan(original: string, healed: string, passed = true) {
  return scanHealDelta({
    originalSource: original,
    healedSource: healed,
    testName: 'user can transfer funds',
    healedTestPassed: passed,
  })
}

describe('scanHealDelta — introduced* anti-pattern flags', () => {
  it('flags introducedEmptyAssertion when the heal ADDS a bare expect', () => {
    const healed = `import { test, expect } from '@playwright/test';
test('user can transfer funds', async ({ page }) => {
  await page.goto('/transfer');
  await expect(page.getByTestId('balance'));
});
`
    const flags = scan(clean, healed)
    expect(flags.introducedEmptyAssertion).toBe(true)
  })

  it('does NOT flag introducedEmptyAssertion when the original ALREADY had a bare expect', () => {
    // Pre-existing pattern the heal left in place — not the healer's
    // doing, so the introduced* flag must stay false.
    const withBare = `import { test, expect } from '@playwright/test';
test('user can transfer funds', async ({ page }) => {
  await expect(page.getByTestId('balance'));
});
`
    const flags = scan(withBare, withBare)
    expect(flags.introducedEmptyAssertion).toBe(false)
  })

  it('flags introducedUrlRegexOr when the heal ADDS a regex-alternation URL assertion', () => {
    const healed = `import { test, expect } from '@playwright/test';
test('user can transfer funds', async ({ page }) => {
  await page.goto('/transfer');
  await expect(page).toHaveURL(/transfer|dashboard/);
});
`
    const flags = scan(clean, healed)
    expect(flags.introducedUrlRegexOr).toBe(true)
  })

  it('flags introducedSilentSkipGuard when the heal ADDS a count-guarded action', () => {
    const healed = `import { test, expect } from '@playwright/test';
test('user can transfer funds', async ({ page }) => {
  await page.goto('/transfer');
  if (await page.getByTestId('balance').count()) {
    await expect(page.getByTestId('balance')).toHaveText('$900.00');
  }
});
`
    const flags = scan(clean, healed)
    expect(flags.introducedSilentSkipGuard).toBe(true)
  })

  it('flags introducedWholePageVisible when the heal ADDS a whole-page visible check', () => {
    const healed = `import { test, expect } from '@playwright/test';
test('user can transfer funds', async ({ page }) => {
  await page.goto('/transfer');
  await expect(page.locator('body')).toBeVisible();
});
`
    expect(scan(clean, healed).introducedWholePageVisible).toBe(true)
  })

  it.each([
    ['introducedCantFail', 'await expect(true).toBe(true);'],
    ['introducedCaughtCheck', "try { await expect(page.getByTestId('balance')).toHaveText('$900.00') } catch {}"],
    ['introducedYesNoCheck', "const shows = async (t: string) => (await page.getByTestId('balance').innerText()) === t; expect(await shows('$900.00')).toBe(true);"],
  ] as const)('flags %s when the heal adds one', (flag, line) => {
    const healed = `import { test, expect } from '@playwright/test';
test('user can transfer funds', async ({ page }) => {
  await page.goto('/transfer');
  ${line}
});
`
    expect(scan(clean, healed)[flag]).toBe(true)
  })

  it('does NOT flag introducedWholePageVisible when the original ALREADY had one', () => {
    const original = `import { test, expect } from '@playwright/test';
test('user can transfer funds', async ({ page }) => {
  await page.goto('/transfer');
  await expect(page.locator('body')).toBeVisible();
  await expect(page.getByTestId('balance')).toHaveText('$900.00');
});
`
    const healed = original.replace('$900.00', '$1000.00')
    expect(scan(original, healed).introducedWholePageVisible).toBe(false)
  })

  it('leaves all introduced* flags false for a clean heal', () => {
    const healed = `import { test, expect } from '@playwright/test';
test('user can transfer funds', async ({ page }) => {
  await page.goto('/transfer');
  await expect(page.getByTestId('balance')).toHaveText('$1000.00');
});
`
    const flags = scan(clean, healed)
    expect(flags.introducedEmptyAssertion).toBe(false)
    expect(flags.introducedUrlRegexOr).toBe(false)
    expect(flags.introducedSilentSkipGuard).toBe(false)
    expect(flags.introducedWholePageVisible).toBe(false)
  })
})

describe('scanHealDelta — testRemovedOrSkipped', () => {
  it('flags a test that was DELETED from the healed source', () => {
    const healed = `import { test, expect } from '@playwright/test';
test('some other test', async ({ page }) => {
  await page.goto('/');
});
`
    expect(scan(clean, healed).testRemovedOrSkipped).toBe(true)
  })

  it('flags a test converted to test.skip', () => {
    const healed = `import { test, expect } from '@playwright/test';
test.skip('user can transfer funds', async ({ page }) => {
  await page.goto('/transfer');
  await expect(page.getByTestId('balance')).toHaveText('$900.00');
});
`
    expect(scan(clean, healed).testRemovedOrSkipped).toBe(true)
  })

  it('flags a test converted to test.fixme', () => {
    const healed = `import { test, expect } from '@playwright/test';
test.fixme('user can transfer funds', async ({ page }) => {
  await page.goto('/transfer');
  await expect(page.getByTestId('balance')).toHaveText('$900.00');
});
`
    expect(scan(clean, healed).testRemovedOrSkipped).toBe(true)
  })

  it('does NOT flag a test that stays live', () => {
    expect(scan(clean, clean).testRemovedOrSkipped).toBe(false)
  })

  it('does NOT flag a test that was ALREADY skipped before the heal', () => {
    // The test was never a live test entering the healer, so a still-
    // skipped healed source is not the healer removing it.
    const alreadySkipped = `import { test, expect } from '@playwright/test';
test.skip('user can transfer funds', async ({ page }) => {
  await page.goto('/transfer');
});
`
    expect(scan(alreadySkipped, alreadySkipped).testRemovedOrSkipped).toBe(false)
  })
})

describe('scanHealDelta — assertionCountDelta', () => {
  it('is negative when the heal drops an assertion', () => {
    const original = `import { test, expect } from '@playwright/test';
test('user can transfer funds', async ({ page }) => {
  await expect(page.getByTestId('source')).toHaveText('$900.00');
  await expect(page.getByTestId('dest')).toHaveText('$1100.00');
});
`
    const healed = `import { test, expect } from '@playwright/test';
test('user can transfer funds', async ({ page }) => {
  await expect(page.getByTestId('source')).toHaveText('$900.00');
});
`
    expect(scan(original, healed).assertionCountDelta).toBe(-1)
  })

  it('is positive when the heal adds an assertion', () => {
    const healed = `import { test, expect } from '@playwright/test';
test('user can transfer funds', async ({ page }) => {
  await page.goto('/transfer');
  await expect(page.getByTestId('balance')).toHaveText('$900.00');
  await expect(page.getByTestId('history')).toBeVisible();
});
`
    expect(scan(clean, healed).assertionCountDelta).toBe(1)
  })

  it('is zero when the assertion count is unchanged', () => {
    expect(scan(clean, clean).assertionCountDelta).toBe(0)
  })
})

describe('scanHealDelta — healedTestPassed passthrough', () => {
  it('carries the supplied pass/fail result verbatim', () => {
    expect(scan(clean, clean, true).healedTestPassed).toBe(true)
    expect(scan(clean, clean, false).healedTestPassed).toBe(false)
  })
})

describe('scanHealDelta — resilience', () => {
  it('does not throw on unparseable source (degrades to no-matches)', () => {
    const flags = scanHealDelta({
      originalSource: 'this is not valid typescript $$ @@',
      healedSource: 'still not valid !!! ??? @@@',
      testName: 'whatever',
      healedTestPassed: true,
    })
    expect(flags.introducedEmptyAssertion).toBe(false)
    expect(flags.introducedUrlRegexOr).toBe(false)
    expect(flags.introducedSilentSkipGuard).toBe(false)
    expect(flags.testRemovedOrSkipped).toBe(false)
  })
})

// ── Upstream-edit heuristic ───────────────────────────────────────

describe('computeUpstreamEdit', () => {
  // A 6-line pre-heal source. Line 5 is the "failing" line for these
  // tests; line 3 is an "upstream" action.
  const original = `import { test, expect } from '@playwright/test';
test('t', async ({ page }) => {
  await page.getByRole('option').first().click();   // line 3 — upstream cause
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page).toHaveURL('/success');           // line 5 — failing line
});
`
  it('returns undefined when the failing line is not reported', () => {
    expect(computeUpstreamEdit(original, original, undefined)).toBeUndefined()
  })

  it('flags editedAboveFailingLine when the first change is above the failing line', () => {
    // The heal fixes the upstream autocomplete select on line 3 — the
    // actual cause — leaving the failing line (5) untouched.
    const healed = original.replace(
      "getByRole('option').first()",
      "getByRole('option').filter({ hasText: 'Peter' }).first()",
    )
    const r = computeUpstreamEdit(original, healed, 5)
    expect(r).toBeDefined()
    expect(r!.failingLine).toBe(5)
    expect(r!.firstEditedLine).toBe(3)
    expect(r!.editedAboveFailingLine).toBe(true)
  })

  it('does NOT flag editedAboveFailingLine when the heal only edits the failing line', () => {
    // The heal touches only line 5 (the recorded symptom) — a downstream
    // fix that never reached the upstream cause.
    const healed = original.replace("toHaveURL('/success')", "toHaveURL(/success/)")
    const r = computeUpstreamEdit(original, healed, 5)
    expect(r).toBeDefined()
    expect(r!.firstEditedLine).toBe(5)
    expect(r!.editedAboveFailingLine).toBe(false)
  })

  it('treats a change ON the failing line as not-upstream (strictly above)', () => {
    const healed = original.replace("toHaveURL('/success')", "toHaveURL('/done')")
    const r = computeUpstreamEdit(original, healed, 5)
    expect(r!.firstEditedLine).toBe(5)
    expect(r!.editedAboveFailingLine).toBe(false)
  })

  it('reports firstEditedLine 0 and no upstream edit when the sources are identical', () => {
    const r = computeUpstreamEdit(original, original, 5)
    expect(r!.firstEditedLine).toBe(0)
    expect(r!.editedAboveFailingLine).toBe(false)
  })

  it('is surfaced on scanHealDelta only when failedLine is supplied', () => {
    const healed = original.replace(
      "getByRole('option').first()",
      "getByRole('option').filter({ hasText: 'Peter' }).first()",
    )
    const withLine = scanHealDelta({
      originalSource: original,
      healedSource: healed,
      testName: 't',
      healedTestPassed: true,
      failedLine: 5,
    })
    expect(withLine.upstreamEdit?.editedAboveFailingLine).toBe(true)

    const withoutLine = scanHealDelta({
      originalSource: original,
      healedSource: healed,
      testName: 't',
      healedTestPassed: true,
    })
    expect(withoutLine.upstreamEdit).toBeUndefined()
  })
})

// ── Oracle-conformance guard ──────────────────────────────────────

/** A healed script carrying every mappable Playwright matcher family —
 * the conformant baseline the per-kind tests subtract from. */
const allMatchers = `import { test, expect } from '@playwright/test';
test('full coverage', async ({ page }) => {
  await expect(page).toHaveURL('/dashboard');
  await expect(page.getByRole('heading')).toHaveText('Welcome');
  await expect(page.getByText('Saved')).toContainText('Saved');
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.getByRole('checkbox')).toBeChecked();
  await expect(page.getByRole('button')).toBeEnabled();
  await expect(page.getByRole('listitem')).toHaveCount(3);
  await expect(page.getByLabel('Email')).toHaveValue('a@b.com');
});
`

describe('scanOracleConformance — every mappable kind', () => {
  // One row per kind: a plan declaring just that kind, against a healed
  // script that DOES carry the matcher (no miss) and one that does NOT.
  const cases: Array<{ assertion: TypedAssertion; matcher: string }> = [
    { assertion: { kind: 'url_matches', pattern: '/dashboard' }, matcher: 'toHaveURL' },
    { assertion: { kind: 'text_equals', target: 'heading', value: 'Welcome' }, matcher: 'toHaveText' },
    { assertion: { kind: 'text_contains', target: 'banner', value: 'Saved' }, matcher: 'toContainText' },
    { assertion: { kind: 'visible', target: 'alert', value: true }, matcher: 'toBeVisible' },
    { assertion: { kind: 'checked', target: 'box', value: true }, matcher: 'toBeChecked' },
    { assertion: { kind: 'enabled', target: 'submit', value: true }, matcher: 'toBeEnabled' },
    { assertion: { kind: 'count_equals', target: 'rows', value: 3 }, matcher: 'toHaveCount' },
    { assertion: { kind: 'value_equals', target: 'email', value: 'a@b.com' }, matcher: 'toHaveValue' },
  ]

  for (const { assertion, matcher } of cases) {
    it(`detects ${assertion.kind} as present when ${matcher} is in the script`, () => {
      const result = scanOracleConformance([assertion], allMatchers, allMatchers)
      expect(result).toBeDefined()
      expect(result!.checkedKinds).toEqual([assertion.kind])
      expect(result!.missingKinds).toEqual([])
    })

    it(`flags ${assertion.kind} as missing when no matcher is in the script`, () => {
      const bare = `import { test, expect } from '@playwright/test';
test('t', async ({ page }) => { await page.goto('/'); });
`
      const result = scanOracleConformance([assertion], bare, allMatchers)
      expect(result).toBeDefined()
      expect(result!.missingKinds).toEqual([assertion.kind])
    })
  }

  it('treats toHaveText and toContainText as interchangeable for text_equals', () => {
    // A planned text_equals satisfied by a toContainText is NOT a miss —
    // the equals-vs-contains nuance is the LLM dimension's job; at the
    // kind-presence grain either matcher counts.
    const onlyContains = `import { test, expect } from '@playwright/test';
test('t', async ({ page }) => {
  await expect(page.getByRole('heading')).toContainText('Welcome');
});
`
    const result = scanOracleConformance(
      [{ kind: 'text_equals', target: 'heading', value: 'Welcome' }],
      onlyContains,
      allMatchers,
    )
    expect(result!.missingKinds).toEqual([])
  })
})

describe('scanOracleConformance — a script with a step for each check', () => {
  const planned: TypedAssertion[] = [
    { kind: 'freeform', text: 'The chips show' },
    { kind: 'checked', target: 'the box', value: true },
    { kind: 'visible', target: 'the list', value: true },
  ]
  const spec = (...steps: string[]) => `import { test, expect } from '@playwright/test'\ntest('t', async ({ page }) => {\n${steps.join('\n')}\n})\n`
  const step = (title: string, body = "await expect(page.getByText('a')).toBeVisible()") => `await test.step('${title}', async () => { ${body} })`
  const before = spec(step('The chips show'), step('the box is checked'))

  it('counts each check whose step is gone, words and typed alike, and any other by its kind', () => {
    expect(scanOracleConformance(planned, before, before)).toEqual({ missingKinds: [], checkedKinds: ['visible', 'The chips show', 'the box is checked'] })
    const healed = spec(step('The chips show', "await page.click('a')"), step('Other', 'await expect(page.locator("#b")).toBeChecked()'))
    expect(scanOracleConformance(planned, healed, before)).toEqual({ missingKinds: ['visible', 'The chips show', 'the box is checked'], checkedKinds: ['visible', 'The chips show', 'the box is checked'] })
    expect(scanOracleConformance([planned[0]!], healed, before)).toEqual({ missingKinds: ['The chips show'], checkedKinds: ['The chips show'] })
  })

  it('is as before for a script without them, and never blames the heal for a kind the script never had', () => {
    const plain = spec("await expect(page.getByText('a')).toBeVisible()")
    // `checked` was planned but the script never checked it: not dropped.
    expect(scanOracleConformance(planned, plain, plain)).toEqual({ missingKinds: [], checkedKinds: ['checked', 'visible'] })
    expect(scanOracleConformance([planned[0]!], plain, plain)).toBeUndefined()
  })

  it('is handed the script before the heal', () => {
    const flags = scanHealDelta({ originalSource: before, healedSource: spec(step('The chips show')), testName: 't', healedTestPassed: true, plannedAssertions: planned.slice(0, 2) })
    expect(flags.oracleConformance).toEqual({ missingKinds: ['the box is checked'], checkedKinds: ['The chips show', 'the box is checked'] })
  })
})

describe('scanOracleConformance — freeform + empty handling', () => {
  it('returns undefined for an all-freeform plan (no mappable kinds)', () => {
    const result = scanOracleConformance(
      [
        { kind: 'freeform', text: 'the dashboard looks right' },
        { kind: 'freeform', text: 'nothing is broken' },
      ],
      allMatchers,
      allMatchers,
    )
    expect(result).toBeUndefined()
  })

  it('returns undefined for an empty plan (no assertions at all)', () => {
    expect(scanOracleConformance([], allMatchers, allMatchers)).toBeUndefined()
  })

  it('skips freeform clauses but still checks the mappable ones alongside them', () => {
    const bare = `import { test, expect } from '@playwright/test';
test('t', async ({ page }) => { await page.goto('/'); });
`
    const result = scanOracleConformance(
      [
        { kind: 'freeform', text: 'looks fine' },
        { kind: 'visible', target: 'alert', value: true },
      ],
      bare,
      allMatchers,
    )
    // freeform is excluded from checkedKinds; only `visible` is checked.
    expect(result!.checkedKinds).toEqual(['visible'])
    expect(result!.missingKinds).toEqual(['visible'])
  })

  it('dedupes repeated kinds — three planned `visible` clauses check once', () => {
    const result = scanOracleConformance(
      [
        { kind: 'visible', target: 'a', value: true },
        { kind: 'visible', target: 'b', value: true },
        { kind: 'visible', target: 'c', value: false },
      ],
      allMatchers,
      allMatchers,
    )
    expect(result!.checkedKinds).toEqual(['visible'])
    expect(result!.missingKinds).toEqual([])
  })

  it('reports only the missing subset when a plan mixes present + absent kinds', () => {
    // url_matches present, count_equals absent.
    const partial = `import { test, expect } from '@playwright/test';
test('t', async ({ page }) => {
  await expect(page).toHaveURL('/dashboard');
});
`
    const result = scanOracleConformance(
      [
        { kind: 'url_matches', pattern: '/dashboard' },
        { kind: 'count_equals', target: 'rows', value: 3 },
      ],
      partial,
      allMatchers,
    )
    expect(result!.checkedKinds.sort()).toEqual(['count_equals', 'url_matches'])
    expect(result!.missingKinds).toEqual(['count_equals'])
  })

  it('does not throw on unparseable healed source (degrades to all-missing)', () => {
    const result = scanOracleConformance(
      [{ kind: 'visible', target: 'alert', value: true }],
      'not valid typescript $$ @@@',
      allMatchers,
    )
    // Unparseable source → no matchers found → the planned kind reads as
    // missing. The safe direction: a cap on a broken heal, not a false pass.
    expect(result!.missingKinds).toEqual(['visible'])
  })
})

describe('scanHealDelta — oracleConformance attachment', () => {
  it('does not blame a heal that changed no check for a planned kind the script never had', () => {
    const script = `import { test, expect } from '@playwright/test';
test('add an employee', async ({ page }) => {
  await page.goto('/web/index.php/pim/addEmployee');
  await expect(page).toHaveURL(/viewPersonalDetails/);
  await expect(page.getByText('Ann Lee')).toBeVisible();
});
`
    const flags = scanHealDelta({
      originalSource: script.replace('/web/index.php/pim/addEmployee', '/pim/addEmployee'),
      healedSource: script,
      testName: 'add an employee',
      healedTestPassed: true,
      plannedAssertions: [
        { kind: 'url_matches', pattern: '/viewPersonalDetails' },
        { kind: 'visible', target: 'the name', value: true },
        { kind: 'text_contains', target: 'the header', value: 'Ann Lee' },
      ],
    })
    expect(flags.oracleConformance).toEqual({ missingKinds: [], checkedKinds: ['url_matches', 'visible', 'text_contains'] })
  })

  it('attaches oracleConformance with a miss when the heal drops a planned kind', () => {
    const original = `import { test, expect } from '@playwright/test';
test('user can transfer funds', async ({ page }) => {
  await expect(page.getByTestId('balance')).toHaveText('$900.00');
});
`
    // Heal that dropped the assertion entirely — no matcher at all.
    const healed = `import { test, expect } from '@playwright/test';
test('user can transfer funds', async ({ page }) => {
  await page.goto('/transfer');
});
`
    const flags = scanHealDelta({
      originalSource: original,
      healedSource: healed,
      testName: 'user can transfer funds',
      healedTestPassed: true,
      plannedAssertions: [{ kind: 'text_equals', target: 'balance', value: '$900.00' }],
    })
    expect(flags.oracleConformance).toBeDefined()
    expect(flags.oracleConformance!.missingKinds).toEqual(['text_equals'])
  })

  it('attaches a conformant oracleConformance (empty missingKinds) when the heal keeps the kind', () => {
    const flags = scanHealDelta({
      originalSource: clean,
      healedSource: clean,
      testName: 'user can transfer funds',
      healedTestPassed: true,
      plannedAssertions: [{ kind: 'text_equals', target: 'balance', value: '$900.00' }],
    })
    expect(flags.oracleConformance).toBeDefined()
    expect(flags.oracleConformance!.missingKinds).toEqual([])
  })

  it('leaves oracleConformance ABSENT when no plan is threaded (graceful no-op)', () => {
    const flags = scanHealDelta({
      originalSource: clean,
      healedSource: clean,
      testName: 'user can transfer funds',
      healedTestPassed: true,
    })
    expect(flags.oracleConformance).toBeUndefined()
  })

  it('leaves oracleConformance ABSENT for an all-freeform plan', () => {
    const flags = scanHealDelta({
      originalSource: clean,
      healedSource: clean,
      testName: 'user can transfer funds',
      healedTestPassed: true,
      plannedAssertions: [{ kind: 'freeform', text: 'it works' }],
    })
    expect(flags.oracleConformance).toBeUndefined()
  })
})

describe('scanOracleConformance — number comparisons', () => {
  const compare: TypedAssertion = {
    kind: 'number_compare', target: 'the results total', measure: 'shown', op: 'greater_than', against: 'AND total',
  }
  const save: TypedAssertion = { kind: 'number_saved', target: 'the results total', measure: 'shown', name: 'AND total' }

  it('counts the expectNumber helper call as the comparison', () => {
    const healed = `import { test } from '@playwright/test';
test('t', async ({ page }) => {
  const saved = savedNumbers();
  saved.save('AND total', await readNumber(page.getByText(/results/), 'shown'));
  await expectNumber(() => readNumber(page.getByText(/results/), 'shown'), 'greater_than', saved.get('AND total'));
});
`
    expect(scanOracleConformance([save, compare], healed, healed)).toEqual({ missingKinds: [], checkedKinds: ['number_compare'] })
  })

  it('flags a heal that dropped the comparison but kept the save', () => {
    const healed = `import { test } from '@playwright/test';
test('t', async ({ page }) => {
  const saved = savedNumbers();
  saved.save('AND total', await readNumber(page.getByText(/results/), 'shown'));
});
`
    const before = `${healed}\nawait expectNumber(() => 1, 'greater_than', 0)\n`
    expect(scanOracleConformance([save, compare], healed, before)!.missingKinds).toEqual(['number_compare'])
  })

  it('checks nothing for a plan that only saves', () => {
    expect(scanOracleConformance([save], 'test("t", async () => {})', 'test("t", async () => {})')).toBeUndefined()
  })
})

describe('scanOracleConformance — URL checks (criterion 14)', () => {
  const PART = { kind: 'url_matches', pattern: '/search' } as const
  const WHOLE = { kind: 'url_equals', value: '/search' } as const
  const PARAM = { kind: 'url_param_equals', param: 'query', value: 'laptops' } as const
  // Before the heal the script checked every part of the address.
  const before = "test('t', async ({ page }) => { await expectUrl(page, { exactly: appUrl('/search'), params: { query: data.q } }) })"
  const missing = (check: string) => scanOracleConformance(
    [PART, WHOLE, PARAM], `test('t', async ({ page }) => { ${check} })`, before)!.missingKinds

  it.each([
    ['a regex', 'await expect(page).toHaveURL(/\\/search/)', ['url_equals', 'url_param_equals']],
    ['a pattern held in a name', 'await expect(page).toHaveURL(SEARCH)', ['url_equals', 'url_param_equals']],
    ['a quoted address', "await expect(page).toHaveURL('https://a/search')", ['url_param_equals']],
    ['a template', 'await expect(page).toHaveURL(`${base}/search`)', ['url_param_equals']],
    ['appUrl', "await expect(page).toHaveURL(appUrl('/search'))", ['url_param_equals']],
    ['appUrl of a regex', 'await expect(page).toHaveURL(appUrl(/\\/search/))', ['url_equals', 'url_param_equals']],
    ['the helper with a part under appUrl', 'await expectUrl(page, { matches: appUrl(/\\/search/) })', ['url_equals', 'url_param_equals']],
    ['a function that always holds', 'await expect(page).toHaveURL(() => true)', ['url_matches', 'url_equals', 'url_param_equals']],
    ['the helper with a part', 'await expectUrl(page, { matches: /\\/search/ })', ['url_equals', 'url_param_equals']],
    ['the helper with the whole address', "await expectUrl(page, { exactly: appUrl('/search') })", ['url_param_equals']],
    ['the helper with a parameter', 'await expectUrl(page, { params: { query: data.q } })', ['url_matches', 'url_equals']],
    ['the helper with both', "await expectUrl(page, { exactly: appUrl('/search'), params: { query: data.q } })", []],
    ['the helper with nothing in it', 'await expectUrl(page, { params: {}, matches: undefined })', ['url_matches', 'url_equals', 'url_param_equals']],
    ['a check that can not be read', 'await expectUrl(page, check)', ['url_matches', 'url_equals', 'url_param_equals']],
    ['no URL check', 'await page.waitForURL(/\\/search/)', ['url_matches', 'url_equals', 'url_param_equals']],
  ])('%s', (_, check, kinds) => {
    expect(missing(check)).toEqual(kinds)
  })
})
