/**
 * Undo a copy of tests from another variant, or an import from an export,
 * and say what happened.
 *
 * Shared by the places Undo is offered: the message after a copy or an
 * import, and a copied or imported test's Version history. Each says the
 * same thing afterwards. An import's record is undone as a copy's, and
 * worded as an import.
 */
import { useCallback } from 'react'
import { useToast } from '@/hooks/useToast'
import { testCasesAPI } from '@/lib/api'

function tests(n: number): string {
  return `${n} test${n === 1 ? '' : 's'}`
}

/** "6 tests put back, 17 removed. Kept 1 test changed since the copy: …" */
export function undoSummary(r: { restored: number; removed: number; kept: string[] }): string {
  const done = `${tests(r.restored)} put back, ${r.removed} removed.`
  if (r.kept.length === 0) return done
  return `${done} Kept ${tests(r.kept.length)} changed since the copy: ${r.kept.join(', ')}.`
}

/** "Staging is back as it was." or, with tests kept, "…, except 1 test
 * changed since the import: …" */
export function importUndoSummary(targetName: string, r: { kept: string[] }): string {
  if (r.kept.length === 0) return `${targetName} is back as it was.`
  return `${targetName} is back as it was, except ${tests(r.kept.length)} changed since the import: ${r.kept.join(', ')}.`
}

/** Returns a function that undoes a copy or an import into `targetName`
 * and reports the outcome. Resolves true when it was undone. */
export function useUndoCopy(): (copyId: string, targetName: string, kind?: 'copy' | 'import') => Promise<boolean> {
  const toast = useToast()
  return useCallback(async (copyId: string, targetName: string, kind: 'copy' | 'import' = 'copy') => {
    try {
      const result = await testCasesAPI.undoCopy(copyId)
      toast(kind === 'import'
        ? { title: 'Import undone', description: importUndoSummary(targetName, result), variant: 'success' }
        : { title: `Undid the copy to ${targetName}`, description: undoSummary(result), variant: 'success' })
      return true
    } catch (e) {
      toast({
        title: kind === 'import' ? 'Could not undo the import' : 'Could not undo the copy',
        description: e instanceof Error ? e.message : 'Try again in a minute.',
        variant: 'error',
      })
      return false
    }
  }, [toast])
}
