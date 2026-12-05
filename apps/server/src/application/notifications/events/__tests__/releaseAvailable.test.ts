/**
 * The words of the `release.available` notice. It names the release and
 * points at Global Admin, and carries none of the release notes' text:
 * those live only on the docs site.
 */
import { describe, it, expect } from 'vitest'
import { releaseAvailableText } from '../release.available.js'
import { getRenderer } from '../index.js'
import { getEmailRenderer } from '../email/index.js'
import { EVENT_METADATA } from '../metadata.js'
import { DEFAULT_PREFERENCES } from '@server/db/models/NotificationPreference.js'

const row = {
  _id: 'outbox-1',
  userId: 'sa-1',
  eventType: 'release.available' as const,
  transport: 'inApp' as const,
  severity: 'info' as const,
  payload: { version: 'v1.1.11', running: 'v1.1.10' },
  status: 'inFlight' as const,
  attempts: 0,
  createdAt: new Date(),
  updatedAt: new Date(),
}

describe('the new release notice', () => {
  it('names the new release and the running one, and opens Global Admin', () => {
    const out = getRenderer('release.available')(row as never)
    expect(out.title).toBe('OttoTester v1.1.11 is available')
    expect(out.body).toBe("You're on v1.1.10. Open Global Admin to see what's new and how to update.")
    expect(out.deepLinkPath).toBe('/admin')
  })

  it('still reads plainly with nothing in the payload', () => {
    expect(releaseAvailableText({})).toEqual({
      title: 'A new OttoTester release is available',
      body: "Open Global Admin to see what's new and how to update.",
    })
  })

  it('the email says the same and links to Global Admin', async () => {
    const out = await getEmailRenderer('release.available')(
      { ...row, transport: 'email' } as never,
      { appUrl: 'https://app.example.com' },
    )
    expect(out.subject).toBe('OttoTester v1.1.11 is available')
    expect(out.html).toContain('https://app.example.com/admin')
    expect(out.text).toContain("You're on v1.1.10.")
  })

  it('goes to global admins only, in the bell, with email off unless turned on', () => {
    expect(EVENT_METADATA['release.available']).toMatchObject({
      label: 'New OttoTester release',
      description: 'A newer release of OttoTester is out. This install checks once a day.',
      group: 'Platform',
      scope: { kind: 'superadmin' },
    })
    expect(DEFAULT_PREFERENCES['release.available']).toEqual({ inApp: true, email: false })
  })
})
