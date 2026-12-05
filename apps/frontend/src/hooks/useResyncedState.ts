/**
 * Local state seeded from a value that can change underneath it — without
 * clobbering what the operator is doing right now.
 *
 * The shape this replaces appears whenever a form field is seeded from props
 * and has to catch up after a save reloads them:
 *
 *   const [draft, setDraft] = useState(current)
 *   useEffect(() => { setDraft(current) }, [current])
 *
 * That looks like it only re-seeds when `current` changes, and it does — except
 * on mount, where React runs the effect regardless. React flushes passive
 * effects AFTER the commit, so anything the operator did in the window between
 * the field painting and the effect firing is overwritten by the seed value.
 * Typing straight into a freshly-loaded field lost the keystroke; the field
 * snapped back to what it started as.
 *
 * The window is small in a browser and wide open under a loaded test runner,
 * which is where it kept surfacing — as unrelated-looking failures in whichever
 * test happened to be unlucky that run.
 *
 * Remembering the value we last seeded from is what makes the mount run a
 * no-op, since `useState` has already applied it. Comparing with `Object.is`
 * matches React's own bail-out semantics, so a caller passing a fresh object
 * each render re-seeds every time — pass a primitive (or a memoized value) if
 * that is not what you want.
 *
 * For the single-value case this hook IS the fix. A component that resets
 * several pieces of state together on one identity (see `PricingRow` in the
 * model catalog, which also leaves edit mode) keeps its own guard, because the
 * thing being tracked there is a composite row key rather than the state value.
 */
import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'

export function useResyncedState<T>(external: T): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(external)
  const seeded = useRef<T>(external)

  useEffect(() => {
    if (Object.is(seeded.current, external)) return
    seeded.current = external
    setValue(external)
  }, [external])

  return [value, setValue]
}
