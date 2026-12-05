/**
 * Renderer for the `release.available` event. Fires once per global admin
 * when the daily release check finds a published OttoTester release newer
 * than the one running.
 *
 * Deliberately says nothing about what the release contains. The release
 * notes live in one place, the Release notes page in the OttoTester docs,
 * and the Global Admin page links to them. Copying them into the notice
 * would make a second copy that can drift. Platform-tier
 * (superadmin-scoped): only a global admin can update an install, and the
 * deep link lands on the Global Admin page.
 */
import type { EventRenderer } from './types.js'

export interface ReleaseAvailablePayload {
  /** The newer release, e.g. "v1.1.11". */
  version?: string
  /** The release this install is running, e.g. "v1.1.10". */
  running?: string
}

/** The title and body, shared by the in-app and email renderers. */
export function releaseAvailableText(p: ReleaseAvailablePayload): { title: string; body: string } {
  const title = p.version ? `OttoTester ${p.version} is available` : 'A new OttoTester release is available'
  const on = p.running ? `You're on ${p.running}. ` : ''
  return { title, body: `${on}Open Global Admin to see what's new and how to update.` }
}

export const renderReleaseAvailable: EventRenderer = (row) => {
  const { title, body } = releaseAvailableText((row.payload ?? {}) as ReleaseAvailablePayload)
  return { title, body, deepLinkPath: '/admin' }
}
