/**
 * Give documents read before parts existed their parts, at boot.
 *
 * ## Why
 *
 * Requirement and defect coverage counts each part of a document marked
 * Requirements or Defects. A read now saves the parts, but documents read
 * earlier have none, and re-reading every document would spend AI credits
 * and could change their test ideas. So this pass builds parts from what
 * the test ideas already carry: the section label each one was given.
 *
 * ## The rule, per document
 *
 *   - Each distinct label (compared by `normalizePartTitle`) becomes one
 *     part.
 *   - Ideas whose label is missing, empty or only spaces go into one
 *     catch-all part titled with the document's file name.
 *   - Every idea of the document is given its part (`sourcePartId`).
 *   - A document with no ideas gets an empty list, so it is not looked at
 *     again.
 *
 * No proposer job runs and no idea changes apart from its part.
 *
 * ## Safe to repeat, and resumes
 *
 * A document is handled when it has no parts, or when any of its ideas
 * has no part. The second case finishes a document whose parts were saved
 * by an earlier run that stopped before assigning every idea. Parts are
 * matched by title and only ever added (`'keep-all'`), so a repeat reuses
 * the saved ids. An idea is only written when it has no part, so a read
 * that ran in between is never undone. A document with parts and every
 * idea assigned is skipped, so a normal boot does no writes.
 *
 * Best-effort, like the other boot passes: a failure on one document is
 * logged and the pass moves on. Logs counts only, never titles.
 *
 * Goes through the application and suggestion repositories rather than
 * the raw collections, so the matching rule is the one reads use.
 */
import {
  iterateReferenceDocsForParts,
  saveReferenceDocParts,
  normalizePartTitle,
} from '@server/domain/applications/applicationRepository.js'
import {
  listIdeasWithoutPart,
  assignSourcePartIds,
} from '@server/domain/candidateTests/index.js'

export interface BackfillDocumentPartsResult {
  /** Documents given parts, or given missing assignments. */
  documentsUpdated: number
  /** Ideas given a part. */
  ideasAssigned: number
  /** Documents that failed and were skipped. */
  failed: number
}

/** The part title for one idea's label: the label itself, or the
 * document's name when the label is blank. */
export function partTitleForLabel(label: string | undefined, filename: string): string {
  const trimmed = label?.trim()
  return trimmed ? trimmed : (filename.trim() || 'Document')
}

export async function backfillDocumentParts(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<BackfillDocumentPartsResult> {
  const result: BackfillDocumentPartsResult = { documentsUpdated: 0, ideasAssigned: 0, failed: 0 }
  try {
    await walkDocuments(result, log)
  } catch (err) {
    // The listing itself failed. Nothing is half-written that a later boot
    // cannot finish, so log and let the server start.
    log('warn', `stopped early: ${err instanceof Error ? err.message : String(err)}`)
  }
  log('info', `${result.documentsUpdated} document(s) updated, ${result.ideasAssigned} idea(s) given a part, ${result.failed} failed`)
  return result
}

async function walkDocuments(
  result: BackfillDocumentPartsResult,
  log: (level: 'info' | 'warn', msg: string) => void,
): Promise<void> {
  for await (const d of iterateReferenceDocsForParts()) {
    try {
      const ideas = await listIdeasWithoutPart(d.applicationId, d.referenceDocId)
      if (d.hasParts && ideas.length === 0) continue

      const titleById = new Map(ideas.map(i => [i._id, partTitleForLabel(i.sourceSectionTitle, d.filename)]))
      // Section labels the model wrote, so the parts are the model's.
      const saved = await saveReferenceDocParts(
        d.applicationId, d.referenceDocId,
        [...new Set(titleById.values())].map(title => ({ title, origin: 'model' as const })),
        'keep-all',
      )
      if (saved.kind !== 'saved') continue // the document was deleted mid-pass
      const parts = saved.parts

      const partIdByKey = new Map(parts.map(p => [normalizePartTitle(p.title), p.id]))
      const idsByPart = new Map<string, string[]>()
      for (const [ideaId, title] of titleById) {
        const partId = partIdByKey.get(normalizePartTitle(title))
        if (!partId) continue
        const list = idsByPart.get(partId)
        if (list) list.push(ideaId)
        else idsByPart.set(partId, [ideaId])
      }
      result.ideasAssigned += await assignSourcePartIds(
        [...idsByPart].map(([partId, candidateIds]) => ({ partId, candidateIds })),
      )
      result.documentsUpdated++
    } catch (err) {
      result.failed++
      log('warn', `could not build parts for one document: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}
