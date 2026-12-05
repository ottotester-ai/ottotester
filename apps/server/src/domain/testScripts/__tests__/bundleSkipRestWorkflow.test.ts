/**
 * Unit tests for `bundleSkipRestWorkflow` — the text-
 * bundler that combines skip-rest workflow members into a single
 * Playwright spec file wrapped in `test.describe.serial(...)`.
 *
 * Covers:
 *   - Imports are deduplicated across members
 *   - First-seen import order is preserved
 *   - Member bodies are indented inside the describe.serial block
 *   - Member order matches input `scripts` order (the caller's
 *     responsibility — bundle doesn't reorder)
 *   - Step labels render as inline markers above each member's body
 *   - Provenance header includes the suite id + skip-rest flag
 *   - Filename derived from suite name (slug + .workflow.spec.ts)
 *
 * Pure function — no Mongo, no filesystem, no async.
 */
import { describe, it, expect } from 'vitest'
import { bundleSkipRestWorkflow } from '../scriptWriter.js'

function memberScript(overrides: {
  _id: string
  testCaseId: string
  name: string
  scriptCode: string
}) {
  return overrides
}

const SEARCH_SCRIPT = `import { test, expect } from '@playwright/test'

test('customer.search', async ({ page }) => {
  await page.goto('/customers')
  await expect(page.getByRole('heading', { name: 'Customers' })).toBeVisible()
})
`

const CREATE_SCRIPT = `import { test, expect } from '@playwright/test'

test('customer.create', async ({ page }) => {
  await page.goto('/customers/new')
  await page.getByLabel('Name').fill('Test')
  await page.getByRole('button', { name: 'Save' }).click()
})
`

describe('bundleSkipRestWorkflow', () => {
  it('produces a filename slugged from the suite name', () => {
    const result = bundleSkipRestWorkflow({
      suite: {
        _id: 's-1',
        name: 'Customer Workflow',
        testCaseIds: ['tc-1'],
      },
      scripts: [memberScript({
        _id: 'script-1',
        testCaseId: 'tc-1',
        name: 'customer.search',
        scriptCode: SEARCH_SCRIPT,
      })],
    })
    expect(result.filename).toBe('tests/customer-workflow.workflow.spec.ts')
  })

  it('falls back to "workflow" when the suite name has no alphanumerics', () => {
    const result = bundleSkipRestWorkflow({
      suite: { _id: 's-1', name: '???', testCaseIds: [] },
      scripts: [],
    })
    expect(result.filename).toBe('tests/workflow.workflow.spec.ts')
  })

  it('emits a single deduplicated set of imports at the top', () => {
    const result = bundleSkipRestWorkflow({
      suite: { _id: 's-1', name: 'wf', testCaseIds: ['tc-1', 'tc-2'] },
      scripts: [
        memberScript({ _id: 'script-1', testCaseId: 'tc-1', name: 'a', scriptCode: SEARCH_SCRIPT }),
        memberScript({ _id: 'script-2', testCaseId: 'tc-2', name: 'b', scriptCode: CREATE_SCRIPT }),
      ],
    })
    // Both scripts have the same import — should appear ONCE.
    const importLines = result.code.split('\n').filter(l => l.startsWith('import '))
    expect(importLines).toHaveLength(1)
    expect(importLines[0]).toBe(`import { test, expect } from '@playwright/test'`)
  })

  it('preserves first-seen import order across members', () => {
    const scriptWithLodash = `import { test } from '@playwright/test'
import { sortBy } from 'lodash'

test('a', async () => { sortBy([]) })
`
    const scriptWithDayjs = `import { test } from '@playwright/test'
import dayjs from 'dayjs'

test('b', async () => { dayjs() })
`
    const result = bundleSkipRestWorkflow({
      suite: { _id: 's-1', name: 'wf', testCaseIds: ['tc-1', 'tc-2'] },
      scripts: [
        memberScript({ _id: 's1', testCaseId: 'tc-1', name: 'a', scriptCode: scriptWithLodash }),
        memberScript({ _id: 's2', testCaseId: 'tc-2', name: 'b', scriptCode: scriptWithDayjs }),
      ],
    })
    const importLines = result.code.split('\n').filter(l => l.startsWith('import '))
    // First-seen order: @playwright/test, then lodash, then dayjs.
    expect(importLines).toEqual([
      `import { test } from '@playwright/test'`,
      `import { sortBy } from 'lodash'`,
      `import dayjs from 'dayjs'`,
    ])
  })

  it('wraps member bodies in test.describe.serial with the suite name escaped', () => {
    const result = bundleSkipRestWorkflow({
      suite: { _id: 's-1', name: "It's a Workflow", testCaseIds: ['tc-1'] },
      scripts: [
        memberScript({ _id: 'script-1', testCaseId: 'tc-1', name: 'a', scriptCode: SEARCH_SCRIPT }),
      ],
    })
    expect(result.code).toContain(`test.describe.serial('It\\'s a Workflow', () => {`)
    expect(result.code).toContain(`})`) // closing
  })

  it('indents member bodies inside the describe.serial block', () => {
    const result = bundleSkipRestWorkflow({
      suite: { _id: 's-1', name: 'wf', testCaseIds: ['tc-1'] },
      scripts: [
        memberScript({ _id: 'script-1', testCaseId: 'tc-1', name: 'a', scriptCode: SEARCH_SCRIPT }),
      ],
    })
    // Body lines (non-empty, non-import) should be indented by 2 spaces.
    expect(result.code).toContain(`  test('customer.search'`)
    expect(result.code).toContain(`    await page.goto('/customers')`)
  })

  it('includes a step-label marker above each member body when workflowMetadata has one', () => {
    const result = bundleSkipRestWorkflow({
      suite: {
        _id: 's-1',
        name: 'wf',
        testCaseIds: ['tc-search', 'tc-create'],
        workflowMetadata: {
          'tc-search': { stepLabel: 'search' },
          'tc-create': { stepLabel: 'create' },
        },
      },
      scripts: [
        memberScript({ _id: 's1', testCaseId: 'tc-search', name: 'customer.search', scriptCode: SEARCH_SCRIPT }),
        memberScript({ _id: 's2', testCaseId: 'tc-create', name: 'customer.create', scriptCode: CREATE_SCRIPT }),
      ],
    })
    expect(result.code).toContain(`// ── Step: search (customer.search, testCaseId: tc-search) ──`)
    expect(result.code).toContain(`// ── Step: create (customer.create, testCaseId: tc-create) ──`)
  })

  it('falls back to a name-only marker when no step label is set', () => {
    const result = bundleSkipRestWorkflow({
      suite: { _id: 's-1', name: 'wf', testCaseIds: ['tc-1'] },
      scripts: [
        memberScript({ _id: 's1', testCaseId: 'tc-1', name: 'customer.search', scriptCode: SEARCH_SCRIPT }),
      ],
    })
    // No workflowMetadata for tc-1 → marker has no "Step:" prefix.
    expect(result.code).toContain(`// ── customer.search (testCaseId: tc-1) ──`)
  })

  it('emits a workflow-level provenance header naming the suite id and skip-rest flag', () => {
    const result = bundleSkipRestWorkflow({
      suite: { _id: 's-42', name: 'wf', testCaseIds: ['tc-1'] },
      scripts: [
        memberScript({ _id: 's1', testCaseId: 'tc-1', name: 'a', scriptCode: SEARCH_SCRIPT }),
      ],
    })
    expect(result.code.startsWith('// @ottotester:workflow-bundle')).toBe(true)
    expect(result.code).toContain('// suiteId: s-42')
    expect(result.code).toContain('// skip-rest: true')
  })

  it('preserves member order matching the input scripts array', () => {
    const result = bundleSkipRestWorkflow({
      suite: { _id: 's-1', name: 'wf', testCaseIds: ['tc-create', 'tc-search'] },
      scripts: [
        // Input order is search, create — bundle preserves THAT order
        // regardless of testCaseIds order. The caller (writeScriptsToDisk)
        // is responsible for pre-sorting scripts to match testCaseIds.
        memberScript({ _id: 's1', testCaseId: 'tc-search', name: 'a-first', scriptCode: SEARCH_SCRIPT }),
        memberScript({ _id: 's2', testCaseId: 'tc-create', name: 'b-second', scriptCode: CREATE_SCRIPT }),
      ],
    })
    const firstMarker = result.code.indexOf('tc-search')
    const secondMarker = result.code.indexOf('tc-create')
    expect(firstMarker).toBeGreaterThan(-1)
    expect(secondMarker).toBeGreaterThan(firstMarker)
  })

  it('accepts a Map shape for workflowMetadata (Mongoose lean variations)', () => {
    const map = new Map<string, { stepLabel: string }>()
    map.set('tc-1', { stepLabel: 'lookup' })
    const result = bundleSkipRestWorkflow({
      suite: { _id: 's-1', name: 'wf', testCaseIds: ['tc-1'], workflowMetadata: map },
      scripts: [
        memberScript({ _id: 's1', testCaseId: 'tc-1', name: 'customer.search', scriptCode: SEARCH_SCRIPT }),
      ],
    })
    expect(result.code).toContain('Step: lookup')
  })

  it('handles an empty scripts list (degenerate but defensive)', () => {
    const result = bundleSkipRestWorkflow({
      suite: { _id: 's-1', name: 'wf', testCaseIds: [] },
      scripts: [],
    })
    // Still emits a describe.serial block (just empty).
    expect(result.code).toContain(`test.describe.serial('wf'`)
  })
})
