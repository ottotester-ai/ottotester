/**
 * useTitle — hover text for an element React Aria draws. React Aria's
 * components drop a `title` prop, so this sets the attribute on the
 * element itself, and removes it when the text goes away.
 *
 * Pass the returned ref as the component's `ref`.
 */
import { useLayoutEffect, useRef } from 'react'

export function useTitle<T extends HTMLElement>(title: string | undefined) {
  const ref = useRef<T>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    if (title) el.setAttribute('title', title)
    else el.removeAttribute('title')
  }, [title])
  return ref
}
