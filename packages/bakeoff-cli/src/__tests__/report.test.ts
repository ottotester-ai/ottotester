import { describe, it, expect } from 'vitest'
import { aggregate, buildReportHtml, reportFileName, uniqueReportFileName } from '../report.js'

type Row = Record<string, string>
const mk = (over: Partial<Row>): Row => ({
  task: 'Login', agent: 'planner', templateId: 'tA', model: 'm1', repeat: '1',
  outcome: 'pass', testsPassed: '11', testsFailed: '1', testsSkipped: '0', passRate: '0.9',
  tqi: '85', pqi: '88', hqi: '80', costCents: '42', totalTokens: '1000', durationMs: '31000',
  runId: 'r1', startedAt: '2026-06-20T14:00:00Z', ...over,
})

// planner (judged by PQI) + generator (by TQI); no auditor rows.
const rows: Row[] = [
  mk({ agent: 'planner', model: 'opus', pqi: '88', costCents: '42' }),
  mk({ agent: 'planner', model: 'opus', pqi: '90', costCents: '42', repeat: '2' }),
  mk({ agent: 'planner', model: 'gemini', pqi: '62', costCents: '5' }),
  mk({ agent: 'planner', model: 'gemini', pqi: '60', costCents: '5', repeat: '2' }),
  mk({ agent: 'generator', model: 'opus', tqi: '85', costCents: '71' }),
  mk({ agent: 'generator', model: 'gemini', tqi: '70', costCents: '7' }),
]

describe('aggregate', () => {
  it('groups per agent and uses each agent\'s own metric', () => {
    const data = aggregate(rows)
    const planner = data.agents.find((a) => a.key === 'planner')!
    const generator = data.agents.find((a) => a.key === 'generator')!
    expect(planner.metric).toBe('PQI')
    expect(generator.metric).toBe('TQI')
    // planner models sorted by mean PQI desc: opus (89) then gemini (61)
    expect(planner.models[0]?.name).toBe('opus')
    expect(planner.models[0]?.q).toBe(89)
    expect(planner.models[1]?.q).toBe(61)
    // mean cost in dollars (42¢ → 0.42)
    expect(planner.models[0]?.cost).toBe(0.42)
    expect(planner.models[0]?.runs).toBe(2)
  })

  it('never includes the auditor and ignores rows with no metric value', () => {
    const withAuditor = [...rows, mk({ agent: 'auditor', model: 'opus', tqi: '99' }), mk({ agent: 'planner', model: 'opus', pqi: '', repeat: '3' })]
    const data = aggregate(withAuditor)
    expect(data.agents.map((a) => a.key as string)).not.toContain('auditor')
    // the empty-pqi planner row is skipped → opus still has 2 scored runs
    expect(data.agents.find((a) => a.key === 'planner')!.models.find((m) => m.name === 'opus')!.runs).toBe(2)
  })

  it('flags inconclusive when quality spreads overlap', () => {
    const overlap = [
      mk({ agent: 'planner', model: 'a', pqi: '80' }),
      mk({ agent: 'planner', model: 'a', pqi: '70', repeat: '2' }),
      mk({ agent: 'planner', model: 'b', pqi: '75' }),
      mk({ agent: 'planner', model: 'b', pqi: '72', repeat: '2' }),
    ]
    expect(aggregate(overlap).agents[0]?.inconclusive).toBe(true)
  })
})

describe('reportFileName', () => {
  it('stamps the date and time so builds never clobber each other', () => {
    // local-time components: 2026-10-13 14:23:05
    const name = reportFileName(new Date(2026, 9, 13, 14, 23, 5))
    expect(name).toBe('report-2026-10-13-142305.html')
  })

  it('zero-pads every component', () => {
    const name = reportFileName(new Date(2026, 0, 2, 3, 4, 5))
    expect(name).toBe('report-2026-01-02-030405.html')
  })

  it('two builds at different times produce different names', () => {
    const a = reportFileName(new Date(2026, 9, 13, 14, 23, 5))
    const b = reportFileName(new Date(2026, 9, 13, 14, 23, 6))
    expect(a).not.toBe(b)
  })
})

describe('uniqueReportFileName', () => {
  const now = new Date(2026, 9, 13, 14, 23, 5)

  it('uses the plain stamped name when nothing is taken', () => {
    expect(uniqueReportFileName(now, () => false)).toBe('report-2026-10-13-142305.html')
  })

  it('adds a -2 suffix when the stamped name is already taken (same-second build)', () => {
    const taken = new Set(['report-2026-10-13-142305.html'])
    expect(uniqueReportFileName(now, (n) => taken.has(n))).toBe('report-2026-10-13-142305-2.html')
  })

  it('keeps bumping the suffix until it finds a free name', () => {
    const taken = new Set([
      'report-2026-10-13-142305.html',
      'report-2026-10-13-142305-2.html',
      'report-2026-10-13-142305-3.html',
    ])
    expect(uniqueReportFileName(now, (n) => taken.has(n))).toBe('report-2026-10-13-142305-4.html')
  })
})

describe('buildReportHtml', () => {
  it('emits a self-contained HTML report with the per-agent config', () => {
    const html = buildReportHtml(aggregate(rows))
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true)
    expect(html).toContain('Planner')
    expect(html).toContain('Generator')
    expect(html).toContain('agentModels') // the copy-paste config snippet
    expect(html).toContain('"planner"')
    // self-contained: inline CSS/JS, no external resources
    expect(html).not.toMatch(/<script[^>]+src=/)
    expect(html).not.toMatch(/<link[^>]+href=/)
  })
})
