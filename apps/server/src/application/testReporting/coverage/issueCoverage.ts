/**
 * Requirement and defect coverage: one rollup for both, and for every
 * source a requirement or defect can come from.
 *
 * Answers, per (app, variant, dimension): "of the requirements (or
 * defects), how many have a passing test?" A unit is either:
 *
 *   - an imported issue that the binding sorts into this dimension, by
 *     type or by label (`classifyIssue`), or
 *   - a part of a reference document whose kind matches this dimension
 *     (`requirements` or `defects`, resolved by `effectiveDocumentKind`)
 *
 * Built in two layers. The bottom one, `getCoverageUnitStates`, reads
 * EVERY unit unfiltered (each part of every document whatever its kind,
 * each imported issue whatever its type) with its state. The rollup sits
 * on top of it and keeps the units that `coverageMembership` says count
 * toward a dimension today. The run capture saves the bottom layer, and
 * the recounted trend applies the same membership rule to the saved
 * units, so the live numbers and the trend can never use two rules.
 *
 * It **composes** `getCandidateCoverage`'s per-idea state (it does NOT
 * re-derive "scripted" or "passing"), grouped by the unit each idea
 * belongs to: its linked issue, or its document part.
 *
 * Denominator = the units, not the ideas: an imported story or a document
 * part with no idea still counts, shown as `no-test`. Ideas decide STATE,
 * never membership. Never queries live Jira. The document kind is read at
 * request time, so reclassifying a document changes the numbers on the
 * next load with no re-read. A part kept as "no longer in the document"
 * (a surviving idea still points at it) still counts.
 */
import * as applicationRepo from '@server/domain/applications/applicationRepository.js'
import {
  listIssueLinkedCandidates,
  listPartLinkedCandidates,
} from '@server/domain/candidateTests/index.js'
import { listAllImportedIssues } from '@server/domain/candidateTests/externalIssueProposalOutboxRepository.js'
import { classifyIssue } from '@server/application/issueTracking/binding.js'
import {
  getCandidateCoverage,
  type CandidateCoverageState,
} from './candidateCoverage.js'

export type IssueCoverageDimension = 'requirement' | 'defect'

/** The four states a requirement or defect can be in for one variant.
 * Covered = ANY linked test passes (not ALL). */
export type IssueCoverageState =
  | 'no-test'
  | 'has-candidate'
  | 'failing'
  | 'covered'

/** What every row carries, whatever its source. */
interface CoverageRowCommon {
  /** The issue key (`PROJ-12`), or the document's file name. */
  displayKey: string
  /** The issue's title, or the part's title. */
  summary: string
  state: IssueCoverageState
  /** Active test ideas under this unit. */
  ideaCount: number
  /** Of those, the ones with a script in this variant (scripted or
   * ready). The row's "N of M test ideas scripted". */
  scriptedCount: number
  /** At least one linked script is failing. Tells "Failing" apart from
   * "No passing test" within the `failing` state. */
  hasFailingTest: boolean
}

/** A row for an imported issue. `connectionId` + `externalId` identify
 * the issue's test ideas (`linkedConnectionId` / `linkedExternalId`). */
export interface IssueCoverageIssueRow extends CoverageRowCommon {
  source: 'issue'
  externalId: string
  connectionId: string
  /** The tracker's provider slug (`jira`, ...), so the screen can name
   * the source without knowing any provider. */
  provider: string
}

/** A row for one part of a reference document. */
export interface IssueCoverageDocumentRow extends CoverageRowCommon {
  source: 'document'
  documentId: string
  documentFilename: string
  partId: string
  partTitle: string
  /** Set when a re-read no longer found this part but kept it because its
   * test ideas still point at it. */
  missingFromSourceAt?: Date
}

export type IssueCoverageRow = IssueCoverageIssueRow | IssueCoverageDocumentRow

export interface IssueCoverageResult {
  applicationId: string
  variantId: string
  dimension: IssueCoverageDimension
  /** Units of this dimension from every source — the denominator. */
  total: number
  coveredCount: number
  /** Integer 0-100, rounded; 0 when total is 0 (never NaN). */
  coveredPct: number
  byIssue: IssueCoverageRow[]
  /** Documents of this dimension's kind whose requirements (or defects)
   * were found but not yet confirmed by a person. They count nowhere until
   * confirmed; the screen says how many are waiting. 0 on a recount of a
   * past point, which has no review state. */
  documentsAwaitingReview: number
}

/** Roll one unit's linked-idea coverage states up into the unit's state:
 *   - no linked idea                  → 'no-test'
 *   - ≥1 linked idea passing          → 'covered' (ANY passes)
 *   - ≥1 authored, none passing       → 'failing'
 *   - ideas exist, none authored      → 'has-candidate' */
export function issueStateFrom(
  candidateStates: CandidateCoverageState[],
): IssueCoverageState {
  if (candidateStates.length === 0) return 'no-test'
  if (candidateStates.some((s) => s === 'passing')) return 'covered'
  if (candidateStates.some((s) => s === 'authored' || s === 'failing'))
    return 'failing'
  return 'has-candidate'
}

// ── Units: every part and every imported issue, unfiltered ─────────────

/** What a saved unit carries so today's settings can decide, later,
 * whether it is a requirement, a defect, or neither. A part is named by
 * its document; an issue by its tracker connection, its type and its
 * labels (as its latest import read them). */
export type CoverageUnitRef =
  | { unitKind: 'part'; unitId: string; documentId: string }
  | {
      unitKind: 'issue'
      unitId: string
      connectionId: string
      issueTypeId: string
      issueLabelIds: string[]
      /** Closed as not to be built when read (GitHub "not planned"): never
       * counted. Saved with a run, so a recount uses the status it had then. */
      notPlanned?: boolean
    }

type UnitFigures = Pick<CoverageRowCommon, 'state' | 'ideaCount' | 'scriptedCount' | 'hasFailingTest'>

/** One unit with its state in a variant. `unitId` is the part id or the
 * issue's external id. */
export type CoverageUnitState =
  | (Extract<CoverageUnitRef, { unitKind: 'part' }> & UnitFigures & {
      documentFilename: string
      partTitle: string
      missingFromSourceAt?: Date
    })
  | (Extract<CoverageUnitRef, { unitKind: 'issue' }> & UnitFigures & {
      provider: string
      displayKey: string
      summary: string
    })

/** Decides, from one app's settings, whether a unit counts toward a
 * dimension. */
export type CoverageMembership = (unit: CoverageUnitRef, dimension: IssueCoverageDimension) => boolean

/** Every unit of an app in one variant, whatever its document kind or
 * issue type, plus today's rule for which of them count where. */
export interface CoverageUnitStates {
  units: CoverageUnitState[]
  membership: CoverageMembership
}

/** The document kind that feeds each dimension. */
const DOCUMENT_KIND_FOR: Record<IssueCoverageDimension, 'requirements' | 'defects'> = {
  requirement: 'requirements',
  defect: 'defects',
}

type App = NonNullable<Awaited<ReturnType<typeof applicationRepo.findOneByIdInWorkspace>>>

/** The one rule for which units count toward a dimension, built from an
 * app's settings as they are now. The live numbers and every recounted
 * trend point both go through it, so they can never disagree.
 *
 * A part counts when its document still exists, is of the matching kind
 * (`effectiveDocumentKind`), and a person confirmed the document's parts,
 * and the part is still in the document and was not unticked. A part kept
 * only as "no longer in the document" never counts. An issue counts when it came
 * through the app's current tracker connection and the binding sorts it
 * into the dimension with `classifyIssue`, the same rule the import used. A
 * deleted document, a removed part, an issue with both a requirement and a
 * defect label, or an issue from a connection the app no longer uses counts
 * nowhere. */
export function coverageMembership(app: Pick<App, 'referenceDocs' | 'issueSource'>): CoverageMembership {
  const docs = new Map(
    (app.referenceDocs ?? []).map(d => [
      d.id,
      {
        kind: applicationRepo.effectiveDocumentKind(d).kind,
        partIds: new Set(confirmedForCurrentText(d)
          ? (d.parts ?? []).filter(p => !p.excluded && !p.missingFromSourceAt).map(p => p.id)
          : []),
      },
    ]),
  )
  const binding = app.issueSource
  return (unit, dimension) => {
    if (unit.unitKind === 'part') {
      const doc = docs.get(unit.documentId)
      return !!doc && doc.kind === DOCUMENT_KIND_FOR[dimension] && doc.partIds.has(unit.unitId)
    }
    return !!binding
      && unit.connectionId === binding.connectionId
      && unit.notPlanned !== true
      && classifyIssue({ typeId: unit.issueTypeId, labelIds: unit.issueLabelIds }, binding) === dimension
  }
}

/** How many documents of a dimension's kind have parts a person has not
 * confirmed yet. A document never read, or whose read found nothing, has
 * nothing to review. */
/** A person confirmed this document's list, and the list was found from
 * the text the document holds now. The refresh that changes the text also
 * clears the confirmation; this is the second check, so a stale stamp
 * never counts. */
function confirmedForCurrentText(d: Pick<NonNullable<App['referenceDocs']>[number], 'partsConfirmedAt' | 'partsContentHash' | 'contentHash'>): boolean {
  return Boolean(d.partsConfirmedAt) && d.partsContentHash === d.contentHash
}

export function documentsAwaitingReview(
  app: Pick<App, 'referenceDocs'>,
  dimension: IssueCoverageDimension,
): number {
  return (app.referenceDocs ?? []).filter(d =>
    applicationRepo.effectiveDocumentKind(d).kind === DOCUMENT_KIND_FOR[dimension]
    && !confirmedForCurrentText(d)
    && (d.parts ?? []).some(p => !p.missingFromSourceAt),
  ).length
}

type CandidateCoverage = Awaited<ReturnType<typeof getCandidateCoverage>>
type CoverageByCandidate = Map<string, CandidateCoverage['byCandidate'][number]>

/** The counts and state for one unit, from its ideas' coverage rows.
 * Ideas outside the active coverage set are skipped. */
function unitFigures(
  ideaIds: readonly string[],
  byCandidate: CoverageByCandidate,
): UnitFigures {
  const rows = ideaIds.map(id => byCandidate.get(id)).filter((r): r is NonNullable<typeof r> => !!r)
  return {
    state: issueStateFrom(rows.map(r => r.state)),
    ideaCount: rows.length,
    scriptedCount: rows.filter(r => r.status === 'scripted' || r.status === 'ready').length,
    hasFailingTest: rows.some(r => r.state === 'failing'),
  }
}

/** Where units come from: the app's documents and its current tracker's
 * imported issues, all of them. */
interface CoverageSources {
  app: App
  imported: Awaited<ReturnType<typeof listAllImportedIssues>>
}

async function readSources(workspaceId: string, applicationId: string): Promise<CoverageSources | null> {
  const app = await applicationRepo.findOneByIdInWorkspace(applicationId, workspaceId)
  if (!app) return null
  const imported = app.issueSource
    ? await listAllImportedIssues(applicationId, app.issueSource.connectionId)
    : []
  return { app, imported }
}

/** Every unit in `sources`, identity only, before any state is read. */
function unitRefs(sources: CoverageSources): CoverageUnitRef[] {
  const refs: CoverageUnitRef[] = []
  const connectionId = sources.app.issueSource?.connectionId
  if (connectionId) {
    for (const iss of sources.imported) {
      refs.push({
        unitKind: 'issue', unitId: iss.externalId, connectionId, issueTypeId: iss.issueType,
        issueLabelIds: iss.issueLabelIds, ...(iss.notPlanned ? { notPlanned: true } : {}),
      })
    }
  }
  for (const doc of sources.app.referenceDocs ?? []) {
    for (const part of doc.parts ?? []) refs.push({ unitKind: 'part', unitId: part.id, documentId: doc.id })
  }
  return refs
}

/** Every unit in `sources` with its state in the variant. The one place a
 * unit's state is worked out. */
async function unitStates(
  input: { workspaceId: string; applicationId: string; variantId: string },
  sources: CoverageSources,
  candidateCoverage?: CandidateCoverage,
): Promise<CoverageUnitState[]> {
  const { workspaceId, applicationId, variantId } = input
  const refs = unitRefs(sources)
  if (refs.length === 0) return []
  const connectionId = sources.app.issueSource?.connectionId
  const anyIssues = refs.some(r => r.unitKind === 'issue')
  const anyParts = refs.some(r => r.unitKind === 'part')

  const [cov, linked, partLinked] = await Promise.all([
    candidateCoverage ?? getCandidateCoverage({ workspaceId, applicationId, variantId }),
    connectionId && anyIssues
      ? listIssueLinkedCandidates(workspaceId, applicationId, connectionId)
      : Promise.resolve([]),
    anyParts ? listPartLinkedCandidates(workspaceId, applicationId) : Promise.resolve([]),
  ])
  const byCandidate: CoverageByCandidate = new Map(cov.byCandidate.map(r => [r.candidateTestId, r]))

  // Issue ideas, grouped by external id, plus a candidate's summary
  // snapshot (the outbox summary is preferred below).
  const byExternalId = new Map<string, { ids: string[]; summary?: string }>()
  for (const lc of linked) {
    const g = byExternalId.get(lc.linkedExternalId) ?? { ids: [], summary: undefined }
    g.ids.push(lc.candidateTestId)
    if (!g.summary && lc.linkedIssueSummary && byCandidate.has(lc.candidateTestId)) {
      g.summary = lc.linkedIssueSummary
    }
    byExternalId.set(lc.linkedExternalId, g)
  }

  // Document ideas, grouped by part. Keyed by document too, so an id
  // could never match a part of another document.
  const byPart = new Map<string, string[]>()
  for (const pl of partLinked) {
    const key = `${pl.referenceDocId}\u0000${pl.sourcePartId}`
    const list = byPart.get(key)
    if (list) list.push(pl.candidateTestId)
    else byPart.set(key, [pl.candidateTestId])
  }

  const units: CoverageUnitState[] = []
  if (connectionId) {
    for (const iss of sources.imported) {
      const g = byExternalId.get(iss.externalId)
      units.push({
        unitKind: 'issue',
        unitId: iss.externalId,
        connectionId,
        issueTypeId: iss.issueType,
        issueLabelIds: iss.issueLabelIds,
        ...(iss.notPlanned ? { notPlanned: true } : {}),
        provider: iss.provider,
        displayKey: iss.displayKey,
        // Prefer the outbox snapshot; fall back to a candidate's snapshot,
        // then the display key.
        summary: iss.summary ?? g?.summary ?? iss.displayKey,
        ...unitFigures(g?.ids ?? [], byCandidate),
        // Its mapped sections are gone: tests kept from an earlier revision
        // stay, but nothing in the issue is tested any more.
        ...(iss.emptySection ? { state: 'no-test' as const } : {}),
      })
    }
  }
  for (const doc of sources.app.referenceDocs ?? []) {
    for (const part of doc.parts ?? []) {
      units.push({
        unitKind: 'part',
        unitId: part.id,
        documentId: doc.id,
        documentFilename: doc.filename,
        partTitle: part.title,
        ...(part.missingFromSourceAt ? { missingFromSourceAt: part.missingFromSourceAt } : {}),
        ...unitFigures(byPart.get(`${doc.id}\u0000${part.id}`) ?? [], byCandidate),
      })
    }
  }
  return units
}

const NO_UNITS: CoverageUnitStates = { units: [], membership: () => false }

/** Every unit of an app in one variant, unfiltered: each part of every
 * document whatever its kind, Reference included, and each imported issue
 * whatever its type, unmapped included. The run capture saves all of
 * them, so a later relabel always has the data to recount. The live
 * rollup below sits on the same read. */
export async function getCoverageUnitStates(input: {
  workspaceId: string
  applicationId: string
  variantId: string
}): Promise<CoverageUnitStates> {
  const sources = await readSources(input.workspaceId, input.applicationId)
  if (!sources) return NO_UNITS
  return { units: await unitStates(input, sources), membership: coverageMembership(sources.app) }
}

/** Today's membership rule for one app, for recounting saved units. An
 * app that no longer exists counts nothing. */
export async function getCoverageMembership(
  workspaceId: string,
  applicationId: string,
): Promise<CoverageMembership> {
  const app = await applicationRepo.findOneByIdInWorkspace(applicationId, workspaceId)
  return app ? coverageMembership(app) : NO_UNITS.membership
}

// ── The rollup: one dimension's units, counted ─────────────────────────

const STATE_ORDER: Record<IssueCoverageState, number> = {
  'no-test': 0,
  failing: 1,
  'has-candidate': 2,
  covered: 3,
}

function rowFor(unit: CoverageUnitState): IssueCoverageRow {
  const figures = {
    state: unit.state,
    ideaCount: unit.ideaCount,
    scriptedCount: unit.scriptedCount,
    hasFailingTest: unit.hasFailingTest,
  }
  if (unit.unitKind === 'issue') {
    return {
      source: 'issue',
      externalId: unit.unitId,
      connectionId: unit.connectionId,
      provider: unit.provider,
      displayKey: unit.displayKey,
      summary: unit.summary,
      ...figures,
    }
  }
  return {
    source: 'document',
    documentId: unit.documentId,
    documentFilename: unit.documentFilename,
    partId: unit.unitId,
    partTitle: unit.partTitle,
    displayKey: unit.documentFilename,
    summary: unit.partTitle,
    ...(unit.missingFromSourceAt ? { missingFromSourceAt: unit.missingFromSourceAt } : {}),
    ...figures,
  }
}

/** Roll one dimension's units up into rows and totals. Pure. */
function rollup(
  applicationId: string,
  variantId: string,
  dimension: IssueCoverageDimension,
  read: CoverageUnitStates,
): IssueCoverageResult {
  const rows = read.units.filter(u => read.membership(u, dimension)).map(rowFor)

  // Worst gaps first so the reader's attention rides up; covered last.
  rows.sort((a, b) => {
    const so = STATE_ORDER[a.state] - STATE_ORDER[b.state]
    if (so !== 0) return so
    const dk = a.displayKey.localeCompare(b.displayKey)
    return dk !== 0 ? dk : a.summary.localeCompare(b.summary)
  })

  const total = rows.length
  const coveredCount = rows.filter((r) => r.state === 'covered').length
  const coveredPct = total === 0 ? 0 : Math.round((coveredCount / total) * 100)

  return { applicationId, variantId, dimension, total, coveredCount, coveredPct, byIssue: rows, documentsAwaitingReview: 0 }
}

/** Requirement and defect results from an already-made unit-state read,
 * so the run capture saves the units and the totals from one read. */
export function issueCoverageFromUnitStates(
  applicationId: string,
  variantId: string,
  read: CoverageUnitStates,
  dimensions: readonly IssueCoverageDimension[],
): Record<IssueCoverageDimension, IssueCoverageResult> {
  const out = {} as Record<IssueCoverageDimension, IssueCoverageResult>
  for (const d of dimensions) out[d] = rollup(applicationId, variantId, d, read)
  return out
}

export async function getIssueCoverage(input: {
  workspaceId: string
  applicationId: string
  variantId: string
  dimension: IssueCoverageDimension
}): Promise<IssueCoverageResult> {
  const out = await getIssueCoverageForDimensions({ ...input, dimensions: [input.dimension] })
  return out[input.dimension]
}

/** Compute several dimensions at once over one unit-state read. The
 * state work (candidate coverage and the idea links) runs only when some
 * unit counts toward a requested dimension, so an app with only
 * Reference documents and unmapped issues costs no more than before.
 *
 * A caller that already holds the proposed-test coverage for this variant
 * passes it as `candidateCoverage`, so every number it returns comes from
 * one read. */
export async function getIssueCoverageForDimensions(input: {
  workspaceId: string
  applicationId: string
  variantId: string
  dimensions: readonly IssueCoverageDimension[]
  candidateCoverage?: CandidateCoverage
}): Promise<Record<IssueCoverageDimension, IssueCoverageResult>> {
  const { workspaceId, applicationId, variantId, dimensions, candidateCoverage } = input
  const sources = await readSources(workspaceId, applicationId)
  if (!sources) return issueCoverageFromUnitStates(applicationId, variantId, NO_UNITS, dimensions)
  const membership = coverageMembership(sources.app)
  const anyCounts = unitRefs(sources).some(r => dimensions.some(d => membership(r, d)))
  const out = anyCounts
    ? issueCoverageFromUnitStates(
      applicationId, variantId,
      { units: await unitStates({ workspaceId, applicationId, variantId }, sources, candidateCoverage), membership },
      dimensions,
    )
    : issueCoverageFromUnitStates(applicationId, variantId, NO_UNITS, dimensions)
  for (const d of dimensions) out[d].documentsAwaitingReview = documentsAwaitingReview(sources.app, d)
  return out
}
