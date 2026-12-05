/**
 * The boot re-sweep writes each test's file with its data link, and finds
 * the link by its `testCaseId`. Older links get that id from the re-key
 * (`backfillDataBindingTestCaseId`), so the re-key must finish first, or
 * the first boot writes every file without its link.
 *
 * `index.ts` runs its startup steps one after another in one block, so the
 * order in its source is the order they run. Read from the source, because
 * booting the server in a test would run every startup step.
 */
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { describe, expect, it } from 'vitest'

const source = readFileSync(fileURLToPath(new URL('../../../index.ts', import.meta.url)), 'utf8')

describe('startup order', () => {
  it('re-keys data links before the re-sweep writes test files with them', () => {
    const rekey = source.indexOf('await backfillDataBindingTestCaseId(')
    const resweep = source.indexOf('await resweepCanonicalYaml(')
    expect(rekey).toBeGreaterThan(-1)
    expect(resweep).toBeGreaterThan(rekey)
  })

  it('goes on when the re-key throws', () => {
    // A throw from it once kept the server from starting, at every start.
    const at = source.indexOf('await backfillDataBindingTestCaseId(')
    expect(source.slice(source.lastIndexOf('try {', at), at)).not.toContain('catch (')
    expect(source.slice(at)).toMatch(/^[^}]*\([\s\S]{0,700}?\} catch \(err\) \{\s*console\.error\('\[backfillDataBindingTestCaseId\] failed/)
  })
})
