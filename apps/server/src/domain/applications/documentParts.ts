/**
 * Where a read takes a reference document's parts from.
 *
 * A part is one requirement of a Requirements document, or one defect of
 * a Defects document, and coverage counts them. Parts are found by one
 * model call that reads the whole document and returns each part with
 * the passage it rests on (`proposeDocumentParts`). No layout is assumed:
 * requirement IDs, headings and Gherkin scenarios are clues that call
 * reads, never rules. Rules were tried and miscounted real documents
 * badly: on two government requirements templates the heading rule
 * counted 58 and 37 "requirements", including Purpose, Glossary and
 * Revision History.
 *
 * The parts a read finds are saved, tied to the text they came from, and
 * reused while that text is unchanged, so a count is decided once and
 * then stays fixed. A person confirms the list before it counts.
 *
 * Lives in the applications domain because a reference document's parts
 * belong to its application. Pure: no database, no model.
 */
import { createHash } from 'node:crypto'
import type { IReferenceDoc, IReferenceDocPart } from '@server/db/models/Application.js'

/** What a signed-out half's key adds to its test's (`addSplitPart`). */
export const SIGNED_OUT_KEY = '#signed-out'

/** The id of the part a split adds for a test's signed-out half, made from
 * the document and the half's key. So a signed-out proposed test saved
 * before its part names the part it will have, and every try makes the
 * same one. Shaped as the ids parts get. */
export function signedOutPartId(referenceDocId: string, sourceKey: string): string {
  const h = createHash('sha256').update(`${referenceDocId}\n${sourceKey}${SIGNED_OUT_KEY}`).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}

/** Where a read takes the document's parts from:
 *
 *   - `saved`: the parts saved by an earlier read of this same text, the
 *     ones still in the document. Reused only when every one of them has
 *     its quoted passage; a part with none cannot be confirmed, so a
 *     document saved before quotes existed has its parts found again.
 *   - `find`: the parts are found by the model, once.
 *
 * A document saved before parts were tied to their text has no
 * `partsContentHash`, so its next read finds its parts again. */
export type DocumentPartSource =
  | { kind: 'saved'; parts: IReferenceDocPart[] }
  | { kind: 'find' }
  | { kind: 'tests'; parts: IReferenceDocPart[] }

/**
 * A document of existing tests (`contents === 'existing-tests'`) gives
 * `tests`: its parts are the tests the suite reader found when it was
 * added, used as they are with no model call. The ones whose file can't
 * be read are left out, since they get no proposed test.
 */
export function resolveDocumentParts(
  doc: Pick<IReferenceDoc, 'contentHash' | 'partsContentHash' | 'parts' | 'contents'>,
): DocumentPartSource {
  if (doc.contents === 'existing-tests') {
    // A test whose file can't be read is never tried; one the proposer
    // couldn't turn into a proposed test is tried again.
    return { kind: 'tests', parts: (doc.parts ?? []).filter(p => !p.missingFromSourceAt && !(p.unreadReason && p.unreadBy !== 'proposer')) }
  }
  if (doc.partsContentHash && doc.partsContentHash === doc.contentHash) {
    const inDocument = (doc.parts ?? []).filter(p => !p.missingFromSourceAt)
    if (inDocument.length > 0 && inDocument.every(p => p.quote)) return { kind: 'saved', parts: inDocument }
  }
  return { kind: 'find' }
}
