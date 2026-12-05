/**
 * ReferenceDocFile: one file of a reference document that holds a team's
 * existing Playwright tests (`IReferenceDoc.contents === 'existing-tests'`):
 * a test file, a helper it reaches, its config or a `.feature` scenario.
 * Saved when the document is added, so each read round can give the
 * proposer one test's code and the helpers it calls. The document itself
 * keeps only the list of tests, within the per-app text cap.
 *
 * A reference document belongs to its application, not a variant, and
 * these files live and die with the document.
 *
 * Deleted with its document and with its application; workspace-scoped,
 * so a workspace hard delete removes it too. `path` is from the suite's
 * root, with forward slashes; `content` is the file's text for `utf8`, or
 * its bytes in base64 for `base64`.
 */
import mongoose, { Schema, Document } from 'mongoose'
import { randomUUID } from 'crypto'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'

export type ReferenceDocFileEncoding = 'utf8' | 'base64'

/** Plain-data shape of a saved file. Use this for query return values. */
export interface ReferenceDocFileRow {
  _id: string
  workspaceId: string
  applicationId: string
  referenceDocId: string
  path: string
  content: string
  encoding: ReferenceDocFileEncoding
  createdAt: Date
  updatedAt: Date
}

export interface IReferenceDocFile extends Document<string>, Omit<ReferenceDocFileRow, '_id'> {
  _id: string
}

const ReferenceDocFileSchema = new Schema<IReferenceDocFile>({
  _id: { type: String, default: () => randomUUID() },
  workspaceId: WORKSPACE_ID_FIELD,
  applicationId: { type: String, required: true, index: true },
  referenceDocId: { type: String, required: true },
  path: { type: String, required: true },
  // Not required: an empty file is a real file, and Mongoose rejects ''
  // on a required string.
  content: { type: String, default: '' },
  encoding: { type: String, enum: ['utf8', 'base64'], required: true, default: 'utf8' },
}, { timestamps: true })

// One file per path in a document.
ReferenceDocFileSchema.index({ referenceDocId: 1, path: 1 }, { unique: true })

export const ReferenceDocFile = mongoose.model<IReferenceDocFile>('ReferenceDocFile', ReferenceDocFileSchema)
