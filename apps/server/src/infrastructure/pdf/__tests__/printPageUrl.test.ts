/**
 * The print page's address: the setting when it has one, a refusal in
 * production without it, and the public address otherwise.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PRINT_ADDRESS_MISSING_MESSAGE, printSnapshotUrl } from '../printPageUrl.js'

afterEach(() => {
  vi.unstubAllEnvs()
})

function given(env: { print?: string; nodeEnv?: string; frontend?: string }) {
  vi.stubEnv('PDF_PRINT_BASE_URL', env.print)
  vi.stubEnv('NODE_ENV', env.nodeEnv ?? 'development')
  vi.stubEnv('FRONTEND_URL', env.frontend ?? 'https://app.example.test')
  vi.stubEnv('CORS_ORIGINS', undefined)
}

describe('printSnapshotUrl', () => {
  it.each([
    ['as set', 'http://print.internal:8090', 'http://print.internal:8090'],
    ['with trailing slashes dropped', 'http://print.internal:8090//', 'http://print.internal:8090'],
    ['with surrounding spaces dropped', '  http://print.internal:8090/ ', 'http://print.internal:8090'],
  ])('uses PDF_PRINT_BASE_URL %s, in production too', (_label, value, base) => {
    for (const nodeEnv of ['development', 'production']) {
      given({ print: value, nodeEnv })
      expect(printSnapshotUrl('snap-1')).toBe(`${base}/print/snapshot/snap-1`)
    }
  })

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['only spaces', '   '],
  ])('refuses in production when the setting is %s', (_label, value) => {
    given({ print: value, nodeEnv: 'production' })
    expect(() => printSnapshotUrl('snap-1')).toThrow(PRINT_ADDRESS_MISSING_MESSAGE)
  })

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['only spaces', '   '],
  ])('falls back to FRONTEND_URL outside production when the setting is %s', (_label, value) => {
    given({ print: value, frontend: 'https://dev.example.test/' })
    expect(printSnapshotUrl('snap-1')).toBe('https://dev.example.test/print/snapshot/snap-1')
  })

  it('falls back to localhost:8090 on a developer\'s machine with nothing set', () => {
    given({})
    vi.stubEnv('FRONTEND_URL', undefined)
    expect(printSnapshotUrl('snap-1')).toBe('http://localhost:8090/print/snapshot/snap-1')
  })

  it('names the setting in a fixed message with no address in it', () => {
    expect(PRINT_ADDRESS_MISSING_MESSAGE).toBe('PDF reports are not set up. Ask your administrator to set PDF_PRINT_BASE_URL.')
  })
})
