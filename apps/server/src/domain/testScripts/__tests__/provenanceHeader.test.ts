/**
 * provenanceHeader — banner that glues a generated spec file on disk back
 * to its TestScript record. Moved from `application/scriptProcessing/provenance.ts`
 * to `domain/testScripts/provenanceHeader.ts` (it's a script-persistence
 * concern, not a script-quality one).
 */
import { describe, it, expect } from 'vitest'
import {
  ensureProvenanceHeader,
  extractTestCaseIdFromHeader,
  PROVENANCE_PREFIX,
  PROVENANCE_GUARD_LINE,
  LEGACY_PROVENANCE_PREFIX,
  retargetScript,
} from '@server/domain/testScripts/provenanceHeader.js'

describe('ensureProvenanceHeader', () => {
  it('prepends a header when the code has none', () => {
    const out = ensureProvenanceHeader("import { test } from '@playwright/test'\n", 'tc-1')
    expect(out.startsWith(`${PROVENANCE_PREFIX}tc-1\n${PROVENANCE_GUARD_LINE}\n\n`)).toBe(true)
    expect(out).toContain("import { test } from '@playwright/test'")
  })

  it('replaces an existing header rather than stacking', () => {
    const seeded = `${PROVENANCE_PREFIX}old-id\n${PROVENANCE_GUARD_LINE}\n\nbody\n`
    const out = ensureProvenanceHeader(seeded, 'new-id')
    expect(out.startsWith(`${PROVENANCE_PREFIX}new-id\n`)).toBe(true)
    expect(out).not.toContain('old-id')
    expect((out.match(new RegExp(PROVENANCE_PREFIX, 'g')) ?? []).length).toBe(1)
  })

  it('is idempotent for the same (code, testCaseId) pair', () => {
    const once = ensureProvenanceHeader("body\n", 'tc-1')
    const twice = ensureProvenanceHeader(once, 'tc-1')
    expect(twice).toBe(once)
  })

  it('is a no-op when testCaseId is empty', () => {
    expect(ensureProvenanceHeader('body', '')).toBe('body')
  })
})

describe('extractTestCaseIdFromHeader', () => {
  it('parses the testCaseId from a well-formed header', () => {
    const code = `${PROVENANCE_PREFIX}tc-abc\n${PROVENANCE_GUARD_LINE}\n\nbody`
    expect(extractTestCaseIdFromHeader(code)).toBe('tc-abc')
  })

  it('returns null when the prefix is missing', () => {
    expect(extractTestCaseIdFromHeader('// just a comment\nbody')).toBe(null)
  })

  it('returns null when the id is empty after the prefix', () => {
    expect(extractTestCaseIdFromHeader(`${PROVENANCE_PREFIX}\n${PROVENANCE_GUARD_LINE}`)).toBe(null)
  })

  // Back-compat: legacy `// asta-gen: testCaseId=` headers from
  // older generator runs are still on disk in customer repos and
  // committed test fixtures. The parser keeps reading them; the
  // writer rewrites them to the current format on first touch.
  it('parses a legacy `// asta-gen: testCaseId=` header (back-compat)', () => {
    const legacy = `${LEGACY_PROVENANCE_PREFIX}legacy-tc-id\n// DO NOT EDIT ABOVE THIS LINE — asta-gen writes provenance here for heal/lint persistence.\n\nbody`
    expect(extractTestCaseIdFromHeader(legacy)).toBe('legacy-tc-id')
  })
})

describe('ensureProvenanceHeader — legacy back-compat', () => {
  it('rewrites a legacy header to the current format on first touch', () => {
    const legacy = `${LEGACY_PROVENANCE_PREFIX}tc-1\n// DO NOT EDIT ABOVE THIS LINE — asta-gen writes provenance here for heal/lint persistence.\n\nbody\n`
    const out = ensureProvenanceHeader(legacy, 'tc-1')
    expect(out.startsWith(`${PROVENANCE_PREFIX}tc-1\n${PROVENANCE_GUARD_LINE}\n\n`)).toBe(true)
    // Legacy prefix is gone after rewrite.
    expect(out).not.toContain(LEGACY_PROVENANCE_PREFIX)
    // Body preserved unchanged.
    expect(out).toContain('body')
  })
})

describe('retargetScript', () => {
  const source = [
    `${PROVENANCE_PREFIX}tc-source`,
    PROVENANCE_GUARD_LINE,
    '',
    "test('pay', async ({ page }) => {",
    "  const data = await readData('tc-source')",
    '  const more = await readData("tc-source")',
    '  const dynamic = await readData(someId)',
    "  await page.fill('#card', 'tc-source')",
    '})',
    '',
  ].join('\n')
  const out = retargetScript(source, 'tc-target')

  it('sets the first-line test id to the new test', () => {
    expect(extractTestCaseIdFromHeader(out)).toBe('tc-target')
    expect(out.match(new RegExp(PROVENANCE_PREFIX, 'g'))).toHaveLength(1)
  })

  it('points every string readData call at the new test, keeping its quotes', () => {
    expect(out).toContain("readData('tc-target')")
    expect(out).toContain('readData("tc-target")')
    expect(out).not.toContain("readData('tc-source')")
  })

  it('leaves everything else alone', () => {
    expect(out).toContain('readData(someId)')
    expect(out).toContain("page.fill('#card', 'tc-source')")
  })

  it('adds a header to a script that had none', () => {
    expect(extractTestCaseIdFromHeader(retargetScript("await readData('x')\n", 'tc-new'))).toBe('tc-new')
  })
})
