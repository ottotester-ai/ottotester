/**
 * The saved files of a reference document of existing tests: the suite's
 * test files, the helpers and data files they reach, its config and its
 * `.feature` scenarios. Each read round gives the proposer one test's
 * code and helpers from here. The model and why it isn't the run path's
 * shared-files store are in `db/models/ReferenceDocFile.ts`.
 *
 * Lives in the applications domain because a reference document belongs
 * to its application, and this module is the only one that touches the
 * model, and it owns the rule a saved file's path follows.
 */
import { ReferenceDocFile, type ReferenceDocFileEncoding, type ReferenceDocFileRow } from '@server/db/models/ReferenceDocFile.js'

const MAX_PATH_LENGTH = 500

/** Why a file's path in a suite can't be saved, or null when it can. A
 * path uses forward slashes and stays inside the zip's folder. */
export function filePathProblem(filePath: string): string | null {
  if (!filePath) return 'A file in the zip has no path.'
  if (filePath.length > MAX_PATH_LENGTH) return `A file's path in the zip can be at most ${MAX_PATH_LENGTH} characters.`
  // No control characters: a round names its files one per line, and a
  // line break in a path would split it.
  if (/[\x00-\x1f]/.test(filePath)) return `"${filePath}" can't be a file path.`
  if (filePath.includes('\\')) return `"${filePath}" uses backslashes. Use forward slashes.`
  if (filePath.startsWith('/') || /^[A-Za-z]:/.test(filePath)) return `"${filePath}" must be a path inside the zip's folder, not a full path.`
  const parts = filePath.split('/')
  if (parts.some(p => p === '' || p === '.' || p === '..')) return `"${filePath}" must be a plain path inside the zip's folder.`
  return null
}

export interface ReferenceDocFileInput {
  path: string
  content: string
  encoding?: ReferenceDocFileEncoding
}

/** A file that can't be saved. The message is plain. */
export class ReferenceDocFileRefused extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ReferenceDocFileRefused'
  }
}

/** Save a document's files as its whole set: each path written, and any
 * saved path not in `files` removed. Every path is checked first, so a
 * bad one saves nothing. Returns how many were saved. */
export async function saveReferenceDocFiles(input: {
  workspaceId: string
  applicationId: string
  referenceDocId: string
  files: readonly ReferenceDocFileInput[]
}): Promise<number> {
  const seen = new Set<string>()
  for (const f of input.files) {
    const problem = filePathProblem(f.path)
    if (problem) throw new ReferenceDocFileRefused(problem)
    if (seen.has(f.path)) throw new ReferenceDocFileRefused(`"${f.path}" is listed twice.`)
    seen.add(f.path)
  }
  if (input.files.length > 0) {
    await ReferenceDocFile.bulkWrite(input.files.map(f => ({
      updateOne: {
        filter: { referenceDocId: input.referenceDocId, path: f.path },
        update: {
          $set: { content: f.content, encoding: f.encoding ?? 'utf8' },
          $setOnInsert: { workspaceId: input.workspaceId, applicationId: input.applicationId },
        },
        upsert: true,
      },
    })), { ordered: false })
  }
  await ReferenceDocFile.deleteMany({ referenceDocId: input.referenceDocId, path: { $nin: [...seen] } })
  return seen.size
}

/** Every saved file of a document, by path. */
export async function listReferenceDocFiles(referenceDocId: string): Promise<ReferenceDocFileRow[]> {
  return ReferenceDocFile.find({ referenceDocId }).sort({ path: 1 }).lean<ReferenceDocFileRow[]>()
}

/** Remove a document's files, when the document is deleted. Returns how many. */
export async function deleteReferenceDocFiles(referenceDocId: string): Promise<number> {
  const r = await ReferenceDocFile.deleteMany({ referenceDocId })
  return r.deletedCount ?? 0
}

/** Remove every saved file of an application's documents, when the
 * application is deleted. Returns how many. */
export async function deleteReferenceDocFilesForApplication(applicationId: string): Promise<number> {
  const r = await ReferenceDocFile.deleteMany({ applicationId })
  return r.deletedCount ?? 0
}
