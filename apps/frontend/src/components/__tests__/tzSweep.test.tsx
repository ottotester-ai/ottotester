/**
 * tzSweep — acceptance tests.
 *
 * Pins the contract on representative surfaces: when the operator's
 * preferred IANA tz changes, every rendered timestamp changes with it.
 * That includes the forensic surfaces (the audit log et al.), which
 * were once pinned to UTC and now show the profile zone and
 * name it. Only a value that is a calendar day, not a moment, stays in
 * UTC on purpose.
 *
 * We don't enumerate every migrated surface — that would be churn
 * without coverage. Instead we pick:
 *
 *   1. `TestCaseListItem` — a leaf component that reads
 *      `useUserTimezone()` directly. Tightest surface to prove the
 *      tz parameter flows into `toLocaleDateString`.
 *   2. `ciIntegrationsUtils.fmtDate` — a pure helper threaded through
 *      `WebhookIntegrationBlock`. Confirms helpers that take a tz
 *      parameter render differently for different zones.
 *   3. `formatDateTime(d, 'absolute', tz)` — the forensic surfaces'
 *      formatter (audit, scheduled-run and run-report headers). They now follow
 *      the profile zone too and name it.
 *   4. A scan of the app's source for any date formatted without a
 *      zone, so a new surface can't quietly fall back to the browser's.
 *
 * Together they prove the profile zone holds end-to-end. A future
 * agent migrating a fourth conventionally-positioned surface should
 * add its test here rather than spawning a sibling test file.
 */
import { render, screen } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Mock useUserTimezone at file scope so each test can vary the
// returned zone before rendering.
const mockUserTimezone = vi.fn<() => string>(() => 'UTC')
vi.mock('@/hooks/useUserTimezone', () => ({
  useUserTimezone: () => mockUserTimezone(),
}))

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TestCaseListItem } from '../TestCaseListItem'
import { ScheduleFields } from '../ScheduleFields'
import { fmtDate } from '@/pages/WorkspaceSettings/ciIntegrationsUtils'
import { formatDateTime } from '@/lib/utils'

// An instant where the UTC and Asia/Tokyo (UTC+9) wall-clock dates
// differ: 14:00 UTC on Apr 30 = 23:00 the same day in Tokyo, but
// 23:30 UTC on Apr 30 = 08:30 the NEXT DAY (May 1) in Tokyo.
const ROLLOVER_INSTANT = '2026-04-30T23:30:00.000Z'

beforeEach(() => {
  mockUserTimezone.mockReset()
})

describe('tz sweep — user-tz target surfaces honor the preference', () => {
  it('TestCaseListItem renders the date stamp in the operator tz (UTC vs Tokyo)', () => {
    // UTC render: should land on Apr 30.
    mockUserTimezone.mockReturnValue('UTC')
    const { unmount } = render(
      <TestCaseListItem
        index={1}
        name="login flow"
        isActive={false}
        onPress={() => {}}
        date={ROLLOVER_INSTANT}
      />,
    )
    // `toLocaleDateString('en-US', { month: 'short', day: 'numeric' })`
    // → "Apr 30" / "May 1" — locale-pinned by the component's own
    // `'en-US'` arg, so the format is deterministic for this test.
    expect(screen.getByText('Apr 30')).toBeInTheDocument()
    unmount()

    // Tokyo render: the same instant lands on May 1.
    mockUserTimezone.mockReturnValue('Asia/Tokyo')
    render(
      <TestCaseListItem
        index={1}
        name="login flow"
        isActive={false}
        onPress={() => {}}
        date={ROLLOVER_INSTANT}
      />,
    )
    expect(screen.getByText('May 1')).toBeInTheDocument()
  })

  it('fmtDate (Integrations) renders different strings for UTC vs Asia/Tokyo', () => {
    // Pure helper — proves the tz parameter is honored end-to-end
    // (the helper composes `formatLocalDateTime` after its own
    // missing-value / unparseable guard).
    const utc = fmtDate(ROLLOVER_INSTANT, 'UTC')
    const tokyo = fmtDate(ROLLOVER_INSTANT, 'Asia/Tokyo')
    expect(utc).not.toBe(tokyo)
    // Both produce non-trivial strings (not the em-dash fallback).
    expect(utc).not.toBe('—')
    expect(tokyo).not.toBe('—')
  })
})

describe('forensic surfaces show the viewer\'s zone and name it', () => {
  it('formatDateTime(..., "absolute", tz) writes the wall clock in tz and names tz', () => {
    // The formatter behind the audit logs (organization and admin), the
    // run report and run detail headers, and Results' "Next" and chosen
    // run. These were pinned to UTC. They now follow the profile
    // zone, and the zone's name keeps the stamp unambiguous.
    expect(formatDateTime(ROLLOVER_INSTANT, 'absolute', 'UTC')).toBe('2026-04-30 23:30 UTC')
    expect(formatDateTime(ROLLOVER_INSTANT, 'absolute', 'America/Los_Angeles')).toBe('2026-04-30 16:30 PDT')
    expect(formatDateTime(ROLLOVER_INSTANT, 'absolute', 'Asia/Tokyo')).toBe('2026-05-01 08:30 GMT+9')
    // The audit log page itself is checked in OrgSettings/__tests__/Audit.
  })
})

describe('a schedule\'s start date', () => {
  it("defaults a new schedule to today in the profile zone, and keeps a saved one's day", () => {
    // 17:00 on Nov 11 in Los Angeles is already 01:00 on Nov 12 in UTC.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-12T01:00:00.000Z'))
    try {
      mockUserTimezone.mockReturnValue('America/Los_Angeles')
      const onNew = vi.fn()
      const { unmount } = render(<ScheduleFields onChange={onNew} />)
      expect(onNew).toHaveBeenLastCalledWith(expect.objectContaining({ startDate: '2026-11-11' }))
      expect(screen.getAllByRole('group', { name: 'Start date' })[0]).toHaveTextContent('11/11/2026')
      unmount()

      // A saved start date is UTC midnight of the day picked.
      const onSaved = vi.fn()
      render(<ScheduleFields onChange={onSaved} initial={{ startDate: '2026-12-01T00:00:00.000Z' }} />)
      expect(onSaved).toHaveBeenLastCalledWith(expect.objectContaining({ startDate: '2026-12-01' }))
      expect(screen.getAllByRole('group', { name: 'Start date' })[0]).toHaveTextContent('12/01/2026')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('every displayed date names a zone', () => {
  // A date formatted without a zone is drawn in the browser's zone, which
  // can differ from the profile zone every other screen uses. This scans
  // the app's source (tests excluded) and fails on a call that formats a
  // date without saying which zone:
  //   - `toLocaleDateString(…)` / `toLocaleTimeString(…)` whose arguments
  //     don't include `timeZone`;
  //   - `toDateString()`, which has no zone option at all;
  //   - `new Date(…).toLocaleString(…)` without `timeZone`. A bare
  //     `toLocaleString()` on anything else is left alone: numbers use it
  //     too (`count.toLocaleString()`), and source text can't tell them
  //     apart without types.
  // The fix is the shared helpers in `lib/utils` with
  // `useUserTimezone()`, or `timeZone: tz` on the call. A value that is a
  // calendar day, not a moment, passes `timeZone: 'UTC'` on purpose.
  const srcDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

  function sourceFiles(dir: string): string[] {
    const out: string[] = []
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      if (statSync(full).isDirectory()) {
        if (name === '__tests__' || name === 'node_modules') continue
        out.push(...sourceFiles(full))
      } else if (/\.(ts|tsx)$/.test(name) && !/\.(test|spec|stories)\.tsx?$/.test(name) && !name.endsWith('.d.ts')) {
        out.push(full)
      }
    }
    return out
  }

  /** The text between the `(` at `open` and its matching `)`. */
  function argsAt(src: string, open: number): string {
    let depth = 0
    for (let i = open; i < src.length; i++) {
      if (src[i] === '(') depth++
      else if (src[i] === ')' && --depth === 0) return src.slice(open + 1, i)
    }
    return src.slice(open + 1)
  }

  /** Comments blanked out (newlines kept, so line numbers still match),
   * so prose that names a call doesn't count as one. */
  function withoutComments(src: string): string {
    const blank = (s: string) => s.replace(/[^\n]/g, ' ')
    return src.replace(/\/\*[\s\S]*?\*\//g, blank).replace(/(^|[^:'"`])\/\/[^\n]*/g, (m, lead) => lead + blank(m.slice(lead.length)))
  }

  function zonelessCalls(code: string): string[] {
    const src = withoutComments(code)
    const found: string[] = []
    const lineOf = (i: number) => src.slice(0, i).split('\n').length
    for (const m of src.matchAll(/\.(toLocaleDateString|toLocaleTimeString|toDateString)\(/g)) {
      const open = m.index! + m[0].length - 1
      if (m[1] === 'toDateString' || !/\btimeZone\b/.test(argsAt(src, open))) found.push(`line ${lineOf(m.index!)}: ${m[1]}`)
    }
    for (const m of src.matchAll(/new Date\(/g)) {
      const open = m.index! + m[0].length - 1
      const after = open + argsAt(src, open).length + 2
      const rest = src.slice(after)
      const call = /^\s*\.toLocaleString\(/.exec(rest)
      if (call && !/\btimeZone\b/.test(argsAt(src, after + call[0].length - 1))) {
        found.push(`line ${lineOf(m.index!)}: new Date(…).toLocaleString`)
      }
    }
    return found
  }

  it('finds no date formatted without a zone', () => {
    const offenders = sourceFiles(srcDir).flatMap(file =>
      zonelessCalls(readFileSync(file, 'utf8')).map(where => `${relative(srcDir, file)} ${where}`),
    )
    expect(offenders).toEqual([])
  })

  it('catches the shapes it is meant to catch', () => {
    // Guards the guard: a scan that silently matches nothing passes too.
    expect(zonelessCalls('d.toLocaleDateString()')).toHaveLength(1)
    expect(zonelessCalls("d.toLocaleTimeString([], { hour: 'numeric' })")).toHaveLength(1)
    expect(zonelessCalls('a.toDateString() === b.toDateString()')).toHaveLength(2)
    expect(zonelessCalls('new Date(x.at).toLocaleString()')).toHaveLength(1)
    expect(zonelessCalls("d.toLocaleDateString(undefined, { month: 'short', timeZone: tz })")).toHaveLength(0)
    expect(zonelessCalls('new Date(x.at).toLocaleString(undefined, { timeZone: tz })')).toHaveLength(0)
    expect(zonelessCalls('count.toLocaleString()')).toHaveLength(0)
    expect(zonelessCalls('// a bare d.toLocaleDateString() in prose\n/* or new Date(x).toLocaleString() */')).toHaveLength(0)
  })
})
