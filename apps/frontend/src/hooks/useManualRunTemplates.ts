/**
 * A variant's run settings for runs a person starts and watches — one per
 * kind.
 *
 * **Why a hook.** Four screens need the same answer: the Tests page for
 * Run Tests, Resume Tests and New Test, the Proposed tab for "Create tests",
 * a single test for "Run this test", and a suite for "Run Suite". Each had
 * been resolving it
 * the same way, and the third would have been the copy that made it a
 * pattern. The variation between them was never in the resolving, only in
 * which kind they wanted.
 *
 * **Why the manual pool specifically.** Every caller here is a person
 * pressing a button and waiting. Asking for the unfiltered list would hand
 * back settings a schedule or a CI rule owns, and using those for a manual
 * run is the collision that was removed. The pool argument is required by the
 * API for that reason; this hook is where the callers stop repeating it.
 *
 * **Which one per kind.** The kind's default if it has one, otherwise its
 * first. A variant gets exactly one default per kind when it is created, so
 * the fallback only matters for a variant whose settings were changed by
 * hand.
 *
 * **Only the selected variant's settings.** The answer is kept with the
 * variant it was read for, and handed out only while that variant is still
 * the one selected. Right after a switch, every kind reads as absent until
 * the new variant's settings arrive, and an answer that comes back after
 * the variant changed again is dropped. Without that, a button pressed in
 * that moment would start a run with the previous variant's settings.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { runTemplatesAPI } from '@/lib/api'
import type { RunTemplateKind, UnifiedRunTemplate } from '@/types'

const KINDS: RunTemplateKind[] = ['generation', 'resume', 'replay']

export interface ManualRunTemplates {
  /** The chosen settings per kind. A kind is absent when the variant has
   * none, which callers surface as an unavailable control rather than a
   * control that fails when pressed. */
  byKind: Partial<Record<RunTemplateKind, UnifiedRunTemplate>>
  /** True once the selected variant's settings have been read, failed
   * reads included. Until then an absent kind means "not known yet", so a
   * caller that says "isn't set up" waits for this. */
  loaded: boolean
  /** Re-read after something is saved, so a caller showing values does not
   * hold a stale copy. */
  reload: () => Promise<void>
}

type ByKind = Partial<Record<RunTemplateKind, UnifiedRunTemplate>>

export function useManualRunTemplates(variantId: string | null | undefined): ManualRunTemplates {
  const [loaded, setLoaded] = useState<{ variantId: string | null; byKind: ByKind }>({ variantId: null, byKind: {} })
  /** The variant selected now, so an answer for an earlier one is dropped. */
  const current = useRef(variantId ?? null)
  current.current = variantId ?? null

  const reload = useCallback(async () => {
    const forVariant = variantId ?? null
    if (!forVariant) { setLoaded({ variantId: null, byKind: {} }); return }
    let out: ByKind = {}
    try {
      const rows = await runTemplatesAPI.listForVariant(forVariant, 'manual') as UnifiedRunTemplate[]
      for (const kind of KINDS) {
        const of = rows.filter(r => r.kind === kind)
        const chosen = of.find(r => r.isDefault) ?? of[0]
        if (chosen) out[kind] = chosen
      }
    } catch {
      // A failed read leaves every kind absent, which reads on screen as
      // "nothing to run with" rather than a control that fails on press.
      out = {}
    }
    if (current.current !== forVariant) return
    setLoaded({ variantId: forVariant, byKind: out })
  }, [variantId])

  useEffect(() => { void reload() }, [reload])

  const forSelected = !!variantId && loaded.variantId === variantId
  const byKind = forSelected ? loaded.byKind : {}
  return { byKind, loaded: forSelected, reload }
}
