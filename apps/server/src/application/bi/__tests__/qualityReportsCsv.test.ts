import { describe, it, expect } from 'vitest'
import {
  testQualityReportToCsv,
  planQualityReportToCsv,
  healQualityReportToCsv,
  testCostReportToCsv,
  candidateQualityReportToCsv,
  parseCsvMode,
} from '../qualityReportsCsv.js'
import type {
  TestQualityReportRow,
  PlanQualityReportRow,
  HealQualityReportRow,
  TestCostRow,
  CandidateQualityReportRow,
  CandidatePassBlock,
} from '../qualityReports.js'

function testRow(over: Partial<TestQualityReportRow> = {}): TestQualityReportRow {
  return {
    runId: 'run-1',
    testName: 'Checkout',
    auditedAt: '2026-05-19T12:00:00.000Z',
    scope: {
      orgId: 'org-1',
      orgName: 'Acme Corp',
      workspaceId: 'ws-1',
      workspaceName: 'Web App',
      applicationId: 'app-1',
      applicationName: 'Storefront',
      variantId: 'var-1',
      variantName: 'Production',
    },
    model: 'openrouter:test-model',
    tokens: { promptTokens: 1000, completionTokens: 400, totalTokens: 1400 },
    durationMs: 4200,
    tqi: 88,
    band: 'excellent',
    behaviorCorrectness: 4,
    assertionQuality: 3,
    flakeResistance: 4,
    locatorStrategy: 3,
    maintainability: 4,
    antiPatterns: { emptyAssertion: false, urlRegexOr: true, silentSkipGuard: false, wholePageVisible: false, cantFail: false, caughtCheck: false, signInPageCheck: false, yesNoCheck: false },
    evidence: {
      actionPerformed: 'clicks add to cart',
      strongestAssertion: "expect(x).toHaveText('1')",
      behaviorEvidence: 'validates the count',
      flakeEvidence: 'web-first assertion',
      locatorEvidence: 'role-based',
      maintainabilityEvidence: 'atomic',
    },
    efficiency: { costCents: 200, qiPerDollar: 44, qiPer1MTokens: 62.86 },
    ...over,
  }
}

function planRow(over: Partial<PlanQualityReportRow> = {}): PlanQualityReportRow {
  return {
    runId: 'run-1',
    auditedAt: '2026-05-19T12:00:00.000Z',
    scope: {
      orgId: 'org-1',
      orgName: 'Acme Corp',
      workspaceId: 'ws-1',
      workspaceName: 'Web App',
      applicationId: 'app-1',
      applicationName: 'Storefront',
      variantId: 'var-1',
      variantName: 'Production',
    },
    model: 'openrouter:test-model',
    tokens: { promptTokens: 2000, completionTokens: 800, totalTokens: 2800 },
    durationMs: 4200,
    pqi: 72,
    band: 'good',
    objectiveCompletion: 4,
    objectiveEvidence: 'Targets the checkout flow the request names.',
    objectivePlanWide: false,
    testName: 't1',
    oracleQuality: 4,
    stepExecutability: 3,
    flags: {
      testWithNoExpects: 0,
      outcomeStepMissingExpect: 0,
      weakExpect: 1,
      duplicateTestNames: 0,
      missingFixtureForRole: 0,
    },
    planEvidence: { requestSummary: 'cover the funnel' },
    testEvidence: { representativeStep: 'click', strongestExpect: 'expect visible' },
    efficiency: { costCents: 300, qiPerDollar: 24, qiPer1MTokens: 25.71 },
    ...over,
  }
}

function healRow(over: Partial<HealQualityReportRow> = {}): HealQualityReportRow {
  return {
    runId: 'run-1',
    testName: 'Checkout',
    auditedAt: '2026-05-19T12:00:00.000Z',
    scope: {
      orgId: 'org-1',
      orgName: 'Acme Corp',
      workspaceId: 'ws-1',
      workspaceName: 'Web App',
      applicationId: 'app-1',
      applicationName: 'Storefront',
      variantId: 'var-1',
      variantName: 'Production',
    },
    model: 'openrouter:test-model',
    tokens: { promptTokens: 1000, completionTokens: 400, totalTokens: 1400 },
    durationMs: 4200,
    hqi: 78,
    band: 'good',
    intentPreservation: 4,
    repairCorrectness: 3,
    oraclePreservation: 4,
    patchMinimality: 3,
    deltaFlags: {
      introducedEmptyAssertion: false,
      introducedUrlRegexOr: true,
      introducedSilentSkipGuard: false,
      introducedWholePageVisible: false,
      introducedCantFail: false,
      introducedCaughtCheck: false,
      introducedSignInPageCheck: false, introducedYesNoCheck: false,
      testRemovedOrSkipped: false,
      assertionCountDelta: -1,
      healedTestPassed: true,
    },
    evidence: {
      failureContext: 'locator timed out',
      repairEvidence: 'root cause fixed',
      intentEvidence: 'intent preserved',
      oracleEvidence: 'oracle kept',
      patchEvidence: 'minimal patch',
    },
    efficiency: { costCents: 200, qiPerDollar: 39, qiPer1MTokens: 55.71 },
    ...over,
  }
}

describe('testQualityReportToCsv', () => {
  it('scores mode emits a header and one line per row, no evidence columns', () => {
    const csv = testQualityReportToCsv([testRow()], 'scores')
    const lines = csv.trimEnd().split('\r\n')
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain('TQI')
    expect(lines[0]).toContain('Band')
    expect(lines[0]).toContain('TQI per $')
    expect(lines[0]).not.toContain('Evidence')
    expect(lines[1]).toContain('Acme Corp')
    expect(lines[1]).toContain('88')
    expect(lines[1]).toContain('Excellent')
  })

  it('puts the whole-page flag right after the other flags, with its value', () => {
    const row = testRow({ antiPatterns: { emptyAssertion: false, urlRegexOr: false, silentSkipGuard: false, wholePageVisible: true, cantFail: false, caughtCheck: false, signInPageCheck: false, yesNoCheck: false } })
    const [header, line] = testQualityReportToCsv([row], 'scores').trimEnd().split('\r\n').map(l => l.split(','))
    const at = header.indexOf('Flag: whole page visible')
    expect(header[at - 1]).toBe('Flag: silent skip guard')
    expect(line[at]).toBe('true')
    expect(line[at - 1]).toBe('false')
  })

  it('puts the three newer flags after the whole-page flag, with their values', () => {
    const row = testRow({ antiPatterns: { emptyAssertion: false, urlRegexOr: false, silentSkipGuard: false, wholePageVisible: false, cantFail: true, caughtCheck: false, signInPageCheck: true, yesNoCheck: false } })
    const [header, line] = testQualityReportToCsv([row], 'scores').trimEnd().split('\r\n').map(l => l.split(','))
    const at = header.indexOf('Flag: whole page visible')
    expect(header.slice(at + 1, at + 4)).toEqual(["Flag: check that can't fail", 'Flag: failure caught', 'Flag: sign-in page check'])
    expect(line.slice(at + 1, at + 4)).toEqual(['true', 'false', 'true'])
  })

  it('full mode adds the evidence + token-breakdown columns', () => {
    const csv = testQualityReportToCsv([testRow()], 'full')
    const header = csv.split('\r\n')[0]
    expect(header).toContain('Evidence: action performed')
    expect(header).toContain('Prompt tokens')
    expect(header).toContain('Completion tokens')
  })

  it('escapes fields containing commas, quotes and newlines (RFC 4180)', () => {
    const csv = testQualityReportToCsv(
      [
        testRow({
          testName: 'Checkout, with comma',
          evidence: {
            actionPerformed: 'has "quotes" inside',
            strongestAssertion: 'line one\nline two',
            behaviorEvidence: 'plain',
            flakeEvidence: 'plain',
            locatorEvidence: 'plain',
            maintainabilityEvidence: 'plain',
          },
        }),
      ],
      'full',
    )
    expect(csv).toContain('"Checkout, with comma"')
    expect(csv).toContain('"has ""quotes"" inside"')
    expect(csv).toContain('"line one\nline two"')
  })

  it('neutralizes formula-injection in string cells with a leading apostrophe', () => {
    const csv = testQualityReportToCsv(
      [
        testRow({
          evidence: {
            actionPerformed: '=HYPERLINK("http://evil","click")',
            strongestAssertion: '+1+1',
            behaviorEvidence: '-2+3',
            flakeEvidence: '@SUM(A1)',
            locatorEvidence: '\tleading tab',
            maintainabilityEvidence: 'plain text is untouched',
          },
        }),
      ],
      'full',
    )
    // Dangerous leading chars get an apostrophe; the cell is then
    // also RFC-quoted because the apostrophe doesn't change the
    // comma/quote/newline test, but the HYPERLINK value has a comma.
    expect(csv).toContain(`"'=HYPERLINK`)
    expect(csv).toContain(`'+1+1`)
    expect(csv).toContain(`'-2+3`)
    expect(csv).toContain(`'@SUM(A1)`)
    expect(csv).toContain(`'\tleading tab`)
    // A benign string is left exactly as-is.
    expect(csv).toContain('plain text is untouched')
  })

  it('does not prefix legitimate negative numbers (numbers are not guarded)', () => {
    const csv = testQualityReportToCsv(
      [testRow({ efficiency: { costCents: -5, qiPerDollar: -1, qiPer1MTokens: 0 } })],
      'scores',
    )
    expect(csv).toContain('-5')
    expect(csv).not.toContain("'-5")
  })

  it('renders missing tokens / efficiency as empty fields', () => {
    const csv = testQualityReportToCsv(
      [testRow({ tokens: null, efficiency: { costCents: null, qiPerDollar: null, qiPer1MTokens: null } })],
      'scores',
    )
    const cells = csv.split('\r\n')[1].split(',')
    // Total tokens column is empty, not "null" or "0".
    expect(cells).toContain('')
    expect(csv).not.toContain('null')
  })
})

describe('planQualityReportToCsv', () => {
  it('scores mode includes plan + per-test score columns', () => {
    const csv = planQualityReportToCsv([planRow()], 'scores')
    const [header, row] = csv.trimEnd().split('\r\n')
    expect(header).toContain('PQI')
    expect(header).toContain('Strong checks')
    expect(header).toContain('PQI per $')
    expect(row).toContain('72')
    expect(row).toContain('Good')
  })

  it('full mode includes the row\'s own objective evidence cell', () => {
    const csv = planQualityReportToCsv([planRow()], 'full')
    expect(csv).toContain('Targets the checkout flow the request names.')
  })

  it('leaves the objective score and words empty for a plan with no tests that has none', () => {
    const csv = planQualityReportToCsv([planRow({ testName: null, objectiveCompletion: null, objectiveEvidence: null, testEvidence: null })], 'full')
    const [header, row] = csv.trimEnd().split('\r\n')
    const cells = row!.split(',')
    const headers = header!.split(',')
    expect(cells[headers.indexOf('Covers test objective')]).toBe('')
    expect(cells[headers.indexOf('Evidence: objective')]).toBe('')
  })
})

describe('healQualityReportToCsv', () => {
  it('scores mode emits a header and one line per row, no evidence columns', () => {
    const csv = healQualityReportToCsv([healRow()], 'scores')
    const lines = csv.trimEnd().split('\r\n')
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain('HQI')
    expect(lines[0]).toContain('Band')
    expect(lines[0]).toContain('HQI per $')
    expect(lines[0]).toContain('Fixes the real cause')
    // The removed dimension's column must not reappear.
    expect(lines[0]).not.toContain('Robustness improvement')
    expect(lines[0]).not.toContain('Evidence')
    expect(lines[1]).toContain('Acme Corp')
    expect(lines[1]).toContain('78')
    expect(lines[1]).toContain('Good')
  })

  it('puts the three newer introduced flags after the introduced whole-page flag, with their values', () => {
    const row = healRow()
    row.deltaFlags.introducedCantFail = true
    row.deltaFlags.introducedSignInPageCheck = true
    const [header, line] = healQualityReportToCsv([row], 'scores').trimEnd().split('\r\n').map(l => l.split(','))
    const at = header.indexOf('Flag: introduced whole page visible')
    expect(header.slice(at + 1, at + 4)).toEqual(["Flag: introduced check that can't fail", 'Flag: introduced failure caught', 'Flag: introduced sign-in page check'])
    expect(line.slice(at + 1, at + 4)).toEqual(['true', 'false', 'true'])
  })

  it('puts the introduced whole-page flag right after the introduced silent skip guard', () => {
    const row = healRow()
    row.deltaFlags.introducedWholePageVisible = true
    const [header, line] = healQualityReportToCsv([row], 'scores').trimEnd().split('\r\n').map(l => l.split(','))
    const at = header.indexOf('Flag: introduced whole page visible')
    expect(header[at - 1]).toBe('Flag: introduced silent skip guard')
    expect(line[at]).toBe('true')
  })

  it('full mode adds the evidence + token-breakdown columns', () => {
    const csv = healQualityReportToCsv([healRow()], 'full')
    const header = csv.split('\r\n')[0]
    expect(header).toContain('Evidence: failure context')
    expect(header).toContain('Evidence: fixes the real cause')
    // The removed evidence column must not reappear.
    expect(header).not.toContain('Evidence: robustness')
    expect(header).toContain('Prompt tokens')
    expect(header).toContain('Completion tokens')
  })

  it('neutralizes formula-injection in evidence prose', () => {
    const csv = healQualityReportToCsv(
      [
        healRow({
          evidence: {
            failureContext: '=cmd()',
            repairEvidence: 'plain',
            intentEvidence: 'plain',
            oracleEvidence: 'plain',
            patchEvidence: 'plain',
          },
        }),
      ],
      'full',
    )
    expect(csv).toContain(`'=cmd()`)
  })
})

describe('the score names in the CSV headings', () => {
  it('match the names the screens show, with the evidence headings alike', () => {
    const tqi = testQualityReportToCsv([testRow()], 'full').split('\r\n')[0]!
    expect(tqi).toContain('Strong checks')
    expect(tqi).toContain('Easy to maintain')
    const hqi = healQualityReportToCsv([healRow()], 'full').split('\r\n')[0]!
    expect(hqi).toContain('Makes the smallest needed change')
    expect(hqi).toContain('Evidence: fixes the real cause')
    expect(hqi).toContain('Evidence: makes the smallest needed change')
    for (const old of ['Assertion quality', 'Maintainability', 'Fixed the real cause', 'Smallest needed change', 'fixed the real cause']) {
      expect(`${tqi}\n${hqi}`).not.toMatch(new RegExp(`(^|,|: )${old}`))
    }
  })
})

describe('parseCsvMode', () => {
  it('returns full only for the literal "full"', () => {
    expect(parseCsvMode('full')).toBe('full')
    expect(parseCsvMode('scores')).toBe('scores')
    expect(parseCsvMode(undefined)).toBe('scores')
    expect(parseCsvMode('anything')).toBe('scores')
  })
})

describe('testCostReportToCsv', () => {
  function costRow(over: Partial<TestCostRow> = {}): TestCostRow {
    return {
      testCaseId: 'tc-1',
      testName: 'Checkout adds item',
      scope: {
        orgId: 'org-1',
        orgName: 'Acme Corp',
        workspaceId: 'ws-1',
        workspaceName: 'Web App',
        applicationId: 'app-1',
        applicationName: 'Storefront',
        variantId: 'var-1',
        variantName: 'Production',
      },
      proposalCents: 0.31,
      planCents: 0.52,
      generationCents: 1.21,
      healCents: null,
      totalCents: 2.04,
      proposalCandidateCount: 5,
      planTestCount: 6,
      healCount: 0,
      ...over,
    }
  }

  it('emits the stage + total columns and identity, header first', () => {
    const csv = testCostReportToCsv([costRow()], 'scores')
    const [header, row] = csv.trimEnd().split('\r\n')
    expect(header).toContain('Proposal cents')
    expect(header).toContain('Total cents')
    expect(row).toContain('Checkout adds item')
    expect(row).toContain('2.04')
  })

  it('renders a null stage as an empty field, not zero', () => {
    // healCents is null (no priced heal) — the cell must be blank, since a
    // spreadsheet 0 would read as "healed for free".
    const csv = testCostReportToCsv([costRow({ healCents: null })], 'full')
    const row = csv.trimEnd().split('\r\n')[1]
    // Proposal, Plan, Generation present; Heal blank between two commas.
    expect(row).toContain('1.21,,')
  })
})

describe('candidateQualityReportToCsv — a pass whose scores could not be read', () => {
  const evidence = { requestSummary: 'rs', fidelityEvidence: 'fe', testabilityEvidence: 'te' }
  const graded: CandidatePassBlock = {
    notGraded: false, cqi: 75, band: 'good', requirementsFidelity: 3, testability: 3,
    producedByModel: 'm', sameGrade: false, candidateTestId: 'c', evidence,
  }
  const notGraded: CandidatePassBlock = {
    notGraded: true, cqi: null, band: null, requirementsFidelity: null, testability: null,
    producedByModel: 'm', sameGrade: false, candidateTestId: 'c', evidence,
  }
  const row: CandidateQualityReportRow = {
    proposalId: 'p', candidateOrdinal: 3, candidateName: 'Search Titles for Radar', intent: 'happy-path',
    auditedAt: '2026-11-03T17:13:31.000Z',
    scope: { orgId: 'o', orgName: 'Acme Corp', workspaceId: 'w', workspaceName: 'W', applicationId: null, applicationName: null, variantId: null, variantName: null } as unknown as CandidateQualityReportRow['scope'],
    model: 'm', band: null, proposer: graded, refiner: notGraded, saved: true, notSaved: null, sourceTooLong: false,
  }

  it('leaves the CQI, band and two score cells empty, not 0, and keeps the notes in full mode', () => {
    const [header, line] = candidateQualityReportToCsv([row], 'full').trimEnd().split('\r\n')
    const cells = line!.split(',')
    const at = (name: string) => cells[header!.split(',').indexOf(name)]
    expect(at('Proposer CQI')).toBe('75')
    expect(at('Proposer band')).toBe('Good')
    expect(at('After-refiner CQI')).toBe('')
    expect(at('After-refiner band')).toBe('')
    expect(at('After-refiner requirement fidelity')).toBe('')
    expect(at('After-refiner testability')).toBe('')
    expect(at('After-refiner evidence: request summary')).toBe('rs')
  })

  it('says whether a test was graded after the refiner, right after its scores, in both exports', () => {
    const NO = 'No, same as Proposer'
    const cells = (refiner: CandidatePassBlock | null, mode: 'scores' | 'full') => {
      // The label holds a comma, so it is quoted. Swapped out to split the line.
      const [header, line] = candidateQualityReportToCsv([{ ...row, refiner }], mode).trimEnd().split('\r\n')
      const names = header!.split(','), values = line!.replace('"' + NO + '"', 'SHARED').split(',')
      const at = names.indexOf('Graded after the refiner')
      expect(names[at - 1]).toBe('After-refiner testability')
      expect(values).toHaveLength(names.length)
      return [values[at]!.replace('SHARED', NO), values[names.indexOf('After-refiner model')]]
    }
    for (const mode of ['scores', 'full'] as const) {
      expect(cells(graded, mode)).toEqual(['Yes', 'm'])
      expect(cells({ ...graded, sameGrade: true }, mode)).toEqual([NO, 'm'])
      expect(cells({ ...graded, sameGrade: true, producedByModel: null }, mode)).toEqual([NO, ''])
      expect(cells({ ...notGraded, sameGrade: true }, mode)[0]).toBe(NO)
      expect(cells(notGraded, mode)[0]).toBe('')
      expect(cells(null, mode)[0]).toBe('')
    }
  })

  it('says which tests had a source too long, in both exports', () => {
    for (const mode of ['scores', 'full'] as const) {
      const cell = (sourceTooLong: boolean) => {
        const [header, line] = candidateQualityReportToCsv([{ ...row, sourceTooLong }], mode).trimEnd().split('\r\n')
        const at = header!.split(',').indexOf('Source too long')
        expect(header!.split(',')[at - 1]).toBe('Graded after the refiner')
        return line!.split(',')[at]
      }
      expect([cell(true), cell(false)]).toEqual(['Yes', ''])
    }
  })

  describe('whether each test was saved', () => {
    const cellsOf = (r: CandidateQualityReportRow, mode: 'scores' | 'full') => {
      const [header, line] = candidateQualityReportToCsv([r], mode).trimEnd().split('\r\n')
      const cells = line!.split(',')
      return (name: string) => cells[header!.split(',').indexOf(name)]
    }
    const unsaved = (notSaved: CandidateQualityReportRow['notSaved']): CandidateQualityReportRow => ({
      ...row, refiner: null, model: null, saved: false, notSaved,
    })

    it('says Yes and leaves the reason empty for a saved test', () => {
      const at = cellsOf(row, 'full')
      expect(at('Saved')).toBe('Yes')
      expect(at('Why not saved')).toBe('')
      expect(at("Refiner's reason")).toBe('')
    })

    it.each([
      ['refiner', 'Removed by the refiner'],
      ['oneStep', 'Only one step'],
      ['duplicate', 'Same as an existing test'],
      ['partExcluded', "Cleared in the document's list"],
      [null, 'Reason not recorded'],
    ] as const)('names the step for %s in both exports', (by, label) => {
      for (const mode of ['scores', 'full'] as const) {
        const at = cellsOf(unsaved({ by, reason: null }), mode)
        expect(at('Saved')).toBe('No')
        expect(at('Why not saved')).toBe(label)
      }
    })

    it("adds the refiner's reason to the full export only", () => {
      const r = unsaved({ by: 'refiner', reason: 'needs the file system' })
      expect(cellsOf(r, 'full')("Refiner's reason")).toBe('needs the file system')
      expect(candidateQualityReportToCsv([r], 'scores')).not.toContain("Refiner's reason")
    })
  })
})

describe('the yes-or-no check flag in the CSV exports', () => {
  it('puts the yes-or-no check flag after the sign-in page flag, with its value', () => {
    const row = testRow({ antiPatterns: { emptyAssertion: false, urlRegexOr: false, silentSkipGuard: false, wholePageVisible: false, cantFail: false, caughtCheck: false, signInPageCheck: false, yesNoCheck: true } })
    const [header, line] = testQualityReportToCsv([row], 'scores').trimEnd().split('\r\n').map(l => l.split(','))
    const at = header.indexOf('Flag: sign-in page check')
    expect(header[at + 1]).toBe('Flag: yes-or-no check')
    expect(line[at + 1]).toBe('true')
  })

  it('puts the introduced yes-or-no check flag after the introduced sign-in page flag, with its value', () => {
    const row = healRow()
    row.deltaFlags.introducedYesNoCheck = true
    const [header, line] = healQualityReportToCsv([row], 'scores').trimEnd().split('\r\n').map(l => l.split(','))
    const at = header.indexOf('Flag: introduced sign-in page check')
    expect(header[at + 1]).toBe('Flag: introduced yes-or-no check')
    expect(line[at + 1]).toBe('true')
  })
})
