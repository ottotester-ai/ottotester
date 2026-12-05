/**
 * Candidate provenance — Jira source. The filter + the
 * per-row chip both derive from `linkedProvider` (the candidate's `source`
 * stays 'proposed'), so a Jira-imported candidate reads as its own source
 * without a backend enum change.
 */
import { describe, it, expect } from 'vitest'
import { candidateOrigin, candidateProvenance, distinctCandidateSources, searchableText } from '@/components/CandidatesSection'

describe('candidateProvenance — Jira', () => {
  it('renders Jira provenance with the issue display key when linkedProvider is set', () => {
    const prov = candidateProvenance(
      { source: 'proposed', linkedProvider: 'jira', linkedDisplayKey: 'PROJ-1' },
      new Map(),
    )
    expect(prov.sourceKey).toBe('jira')
    expect(prov.sourceLabel).toBe('Jira')
    expect(prov.identifier).toBe('PROJ-1')
  })

  it('still resolves reference-doc provenance for non-linked candidates', () => {
    const prov = candidateProvenance(
      { source: 'proposed', referenceDocId: 'd-1' },
      new Map([['d-1', 'spec.pdf']]),
    )
    expect(prov.sourceLabel).toBe('Reference docs')
    expect(prov.identifier).toBe('spec.pdf')
  })
})

describe('distinctCandidateSources — Jira splits from reference docs', () => {
  it('surfaces jira as its own filter source when a linked candidate is present', () => {
    const sources = distinctCandidateSources([
      { source: 'proposed', linkedProvider: 'jira' },
      { source: 'proposed' },
      { source: 'user-created' },
    ])
    expect(sources).toContain('jira')
    expect(sources).toContain('proposed')
    expect(sources).toContain('user-created')
  })
})

describe("candidateProvenance — the tracker's own description", () => {
  const trackers = [{
    provider: 'jira', displayName: 'Jira Cloud', logoKey: 'jira', projectNoun: 'project', issueTypeNoun: 'issue type',
    capabilities: { inboundIssues: true }, classificationScheme: 'issueType' as const, credentialSchema: [], pagination: 'cursor' as const,
  }]

  it('takes the name and tile from the description when given', () => {
    const prov = candidateProvenance({ source: 'proposed', linkedProvider: 'jira', linkedDisplayKey: 'PROJ-1' }, new Map(), trackers)
    expect(prov).toMatchObject({ sourceLabel: 'Jira Cloud', mark: 'J', markClass: 'bg-[#0052cc]', identifier: 'PROJ-1' })
  })

  it('a tracker with no logo entry gets the plain tile', () => {
    const other = [{ ...trackers[0]!, provider: 'other', displayName: 'Other', logoKey: 'other' }]
    const prov = candidateProvenance({ source: 'proposed', linkedProvider: 'other' }, new Map(), other)
    expect(prov).toMatchObject({ sourceLabel: 'Other', mark: 'O', markClass: 'bg-muted-foreground/70' })
  })
})

describe('candidateOrigin and searchableText: what the search looks in', () => {
  const trackers = [{
    provider: 'jira', displayName: 'Jira Cloud', logoKey: 'jira', projectNoun: 'project', issueTypeNoun: 'issue type',
    capabilities: { inboundIssues: true }, classificationScheme: 'issueType' as const, credentialSchema: [], pagination: 'cursor' as const,
  }]
  const docFilenameById = new Map([['d-1', ' Leave  policy.pdf'], ['d-zip', 'Archive.zip'], ['d-link', 'Help center: refunds']])
  const requirement = { documentId: 'd-1', documentFilename: 'Leave policy.pdf', partId: 'p', title: 'Apply\n for leave', testCount: 1 }
  const sourceTest = { file: 'tests/e2e/login/specs/login-redirect.spec.ts', title: 'redirects to the stored URL' }
  type Row = Parameters<typeof candidateOrigin>[0]
  const finds = (row: Row, opts: { requirement?: typeof requirement; trackers?: typeof trackers } = {}) =>
    searchableText({ name: 'A Name', description: 'What\n it does' }, candidateOrigin(row, { docFilenameById, ...opts })).split('\n')

  it.each<[string, Row, { requirement?: typeof requirement; trackers?: typeof trackers }, string[]]>([
    ['a document and its requirement', { source: 'proposed', referenceDocId: 'd-1' }, { requirement }, ['leave policy.pdf', 'apply for leave']],
    ['a link', { source: 'proposed', referenceDocId: 'd-link' }, {}, ['help center: refunds']],
    ['an imported issue', { source: 'proposed', linkedProvider: 'jira', linkedDisplayKey: 'SHOP-12' }, { trackers }, ['shop-12']],
    ["an imported issue with no key, by its tracker's name", { source: 'proposed', linkedProvider: 'jira' }, { trackers }, ['jira cloud']],
    ['a test added by hand', { source: 'user-created' }, {}, ['added manually']],
    ['a document that was deleted', { source: 'proposed', referenceDocId: null, wasOrphaned: true }, {}, ['deleted document']],
    ["a document that can't be found", { source: 'proposed', referenceDocId: 'gone' }, {}, ['reference docs']],
    ['existing tests', { source: 'proposed', referenceDocId: 'd-zip', sourceTest }, {}, ['archive.zip', sourceTest.file, 'redirects to the stored url']],
    ['existing tests, one for each file', { source: 'proposed', referenceDocId: 'd-zip', sourceTest: { file: 'a/b.spec.ts' } }, {}, ['archive.zip', 'a/b.spec.ts']],
    ['existing tests whose zip was deleted', { source: 'proposed', referenceDocId: null, wasOrphaned: true, sourceTest }, {}, ['deleted document']],
  ])('%s', (_, row, opts, words) => {
    expect(finds(row, opts).filter(Boolean)).toEqual(['a name', 'what it does', ...words])
  })

  it("names the document and the test on the Source line together, or neither", () => {
    const of = (row: Row) => candidateOrigin(row, { docFilenameById })
    expect(of({ source: 'proposed', referenceDocId: 'd-zip', sourceTest })).toMatchObject({ filename: 'Archive.zip', sourceTest })
    for (const row of [
      { source: 'proposed', referenceDocId: 'gone', sourceTest },
      { source: 'user-created', referenceDocId: 'd-zip', sourceTest },
      { source: 'proposed', referenceDocId: 'd-zip', linkedProvider: 'jira', sourceTest },
    ]) {
      const { filename, sourceTest: named } = of(row)
      expect([filename, named]).toEqual([undefined, undefined])
    }
  })
})
