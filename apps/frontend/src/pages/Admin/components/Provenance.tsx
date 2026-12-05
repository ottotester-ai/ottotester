/**
 * Tiny inline line used on admin runtime-config surfaces to show the
 * value in effect next to a form field, and where it comes from, in
 * words: saved here, from the settings file, built in, or not set. Lets
 * an operator see at a glance what's currently in effect AND where it
 * came from BEFORE they edit — clearing a saved value should reveal what
 * the next tier falls through to.
 *
 * Originally a local helper in `pages/Admin/Config/index.tsx`;
 * lifted here when the Agents sub-nav split (`/admin/agents/models`,
 * `/admin/agents/budgets`) gave it three callers. The Observability
 * page's tracing cards use it too.
 *
 * It used to end in the tier's code (`[doc]`, `[env]`), which an
 * operator had to guess at. It now uses those words, on every screen at
 * once.
 */
import type { ReactNode } from 'react'

export type ProvenanceSource = 'doc' | 'env' | 'builtIn' | 'unset'

export interface ProvenanceProps {
  label: string
  source: ProvenanceSource
  /** The value in effect. Leave it out for a secret, or when nothing is
   * set: the line then says only where the value stands. */
  children?: ReactNode
  /** The value is a key or other secret, never shown: a value from the
   * settings file reads "Set in the settings file". */
  secret?: boolean
}

const WORDS: Record<ProvenanceSource, string> = {
  doc: 'Saved here',
  env: 'From the settings file',
  builtIn: 'Built in',
  unset: 'Not set',
}

export function provenanceWords(source: ProvenanceSource, secret = false): string {
  return secret && source === 'env' ? 'Set in the settings file' : WORDS[source]
}

export function Provenance({ label, source, children, secret = false }: ProvenanceProps) {
  const hasValue = children !== undefined && children !== null && children !== ''
  return (
    <p className="text-[11px] text-muted-foreground">
      <span className="font-medium">{label}:</span>{' '}
      {hasValue && (
        <>
          <code>{children}</code>{' · '}
        </>
      )}
      <span className="font-semibold text-foreground">{provenanceWords(source, secret)}</span>
    </p>
  )
}
