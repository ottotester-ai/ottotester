/**
 * The words an import of Test Data ends with, shared by the two screens
 * that run one: the Test Data page's "Import from another variant" and
 * the Copy Tests dialog's "Import Test Data from ...". Kept in `lib/` so
 * both say the same thing about the same result.
 */
import type { ImportTestDataResult } from '@/lib/api'

/** "1 set", "3 sets". */
function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`
}

/** "admin", "admin and buyer", "a, b and c". */
function listed(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? ''
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

/**
 * The message an import ends with: what was copied from `from` into `to`,
 * then anything the person should know. It stays until closed when
 * something was skipped or went wrong.
 */
export function importMessage(
  r: ImportTestDataResult,
  from: string,
  to: string,
): { title: string; description: string; sticky: boolean } {
  const copiedSets = r.sets.filter((s) => s.kind === 'copied').length
  const grown = r.sets.filter((s) => s.kind === 'columnsAdded')
  const credentials = r.credentials.filter((c) => c.kind !== 'alreadyThere')
  const notes: string[] = []
  for (const c of credentials) {
    if (c.keptRoles.length > 0) {
      notes.push(
        `${to} already had a credential for ${listed(c.keptRoles)}, so only the ${listed(c.copiedRoles)} ` +
          `${c.copiedRoles.length === 1 ? 'role was' : 'roles were'} copied.`,
      )
    }
  }
  for (const s of grown) notes.push(`${s.name} now has ${listed(s.addedColumns)}.`)
  if (r.credentialsSkipped) notes.push("Credentials weren't copied, because you can't change credentials.")
  if (r.filesMissing > 0) {
    notes.push(
      `${count(r.filesMissing, 'uploaded file')} ${r.filesMissing === 1 ? "wasn't" : "weren't"} copied, ` +
        `because ${from} no longer has ${r.filesMissing === 1 ? 'it' : 'them'}.`,
    )
  }
  const sticky = r.credentialsSkipped || r.filesMissing > 0 || !!r.stoppedAt

  if (r.stoppedAt) {
    const title =
      r.stoppedDuring === 'linking'
        ? "Copied the credentials, but some tests weren't linked to them"
        : r.stoppedDuring === 'credentials'
          ? 'Copied the sets, but something went wrong with the credentials'
          : `Copied ${r.setsFinished} of ${count(r.setCount, 'set')} before something went wrong`
    return {
      title,
      description: ["Import again to finish. What was already copied won't be copied twice.", ...notes].join(' '),
      sticky,
    }
  }
  if (copiedSets === 0 && credentials.length === 0 && grown.length === 0) {
    // With credentials skipped, nothing was checked about them, so the
    // message speaks for the sets alone and the note says why.
    const has = r.credentialsSkipped ? 'every set and column' : 'every set, column and credential'
    return {
      title: `Nothing new to copy from ${from}`,
      description: [
        `${to} already has ${has} ${from} has. Values you changed on ${to} were left as they are.`,
        ...notes,
      ].join(' '),
      sticky,
    }
  }
  if (copiedSets === 0 && credentials.length === 0) {
    const columns = grown.reduce((n, s) => n + s.addedColumns.length, 0)
    return {
      title: `Added ${count(columns, 'new column')} from ${from}`,
      description: [...notes, `Values you changed on ${to} were kept.`].join(' '),
      sticky,
    }
  }
  const parts = [
    copiedSets > 0 ? count(copiedSets, 'set') : null,
    credentials.length > 0 ? count(credentials.length, 'credential') : null,
  ].filter(Boolean)
  return {
    title: `Copied ${parts.join(' and ')} from ${from}`,
    description: [...notes, `Change any that differ on ${to}.`].join(' '),
    sticky,
  }
}
