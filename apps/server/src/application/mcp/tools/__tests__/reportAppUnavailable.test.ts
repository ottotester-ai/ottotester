/**
 * `report_app_unavailable`'s handler: what the run keeps of the page's
 * description, and that only the first report counts. The stop itself is
 * pinned in the planner's and the generator's own tests.
 */
import { describe, expect, it } from 'vitest'
import {
  APP_UNAVAILABLE_RULE, PAGE_SHOWS_MAX_CHARS, appUnavailableForRun,
  APP_UNAVAILABLE_REASONS, cleanPageShows, getReportAppUnavailableTool,
} from '../reportAppUnavailable.js'

const hideNothing = (text: string) => text

describe('cleanPageShows', () => {
  it('drops query values from any address, whole, relative or quoted, and keeps the address', () => {
    expect(cleanPageShows('Installer at https://app.test/setup?key=abc&x=1#top now', hideNothing))
      .toBe('Installer at https://app.test/setup now')
    expect(cleanPageShows('installer at /setup?token=abc, step 2', hideNothing)).toBe('installer at /setup, step 2')
    expect(cleanPageShows('The page "https://app.test/install?db=x&pw=y" asks for a database.', hideNothing))
      .toBe('The page "https://app.test/install" asks for a database.')
    expect(cleanPageShows('(see /setup?step=2).', hideNothing)).toBe('(see /setup).')
  })

  it('drops a fragment that holds a value, and keeps a plain question', () => {
    expect(cleanPageShows('Redirected to /done#access_token=abc', hideNothing)).toBe('Redirected to /done')
    expect(cleanPageShows('Is this the installer? It asks for a site name.', hideNothing))
      .toBe('Is this the installer? It asks for a site name.')
  })

  it('hides hidden values before cutting, so no part of one is left', () => {
    const secret = 'S3cretValue'
    const raw = `${'x'.repeat(PAGE_SHOWS_MAX_CHARS - 5)} ${secret}`
    const out = cleanPageShows(raw, (t) => t.split(secret).join('***'))
    expect(out).not.toContain('S3c')
    expect(out.length).toBeLessThanOrEqual(PAGE_SHOWS_MAX_CHARS)
  })

  it('collapses spaces, cuts long text, and treats a missing value as empty', () => {
    expect(cleanPageShows('  Setup\n\n  wizard  ', hideNothing)).toBe('Setup wizard')
    const long = cleanPageShows('a'.repeat(500), hideNothing)
    expect(long).toHaveLength(PAGE_SHOWS_MAX_CHARS)
    expect(long.endsWith('…')).toBe(true)
    expect(cleanPageShows(undefined, hideNothing)).toBe('')
  })
})

describe('appUnavailableForRun', () => {
  type Line = { level: string; message: string; words?: { stage: string; result: string } }
  const run = () => {
    const lines: Line[] = []
    const diagnosed: string[] = []
    const r = appUnavailableForRun({
      hide: (t) => t.split('Shelf-Key-2291').join('***'),
      stage: 'write',
      log: (level, message, _d, _a, _m, words) => { lines.push({ level, message, ...(words ? { words } : {}) }) },
      diagnose: (label, text) => { diagnosed.push(`${label}: ${text}`) },
    })
    return { r, lines, diagnosed }
  }

  it('keeps the first report and ignores later ones', () => {
    const { r } = run()
    expect(r.stopped()).toBe(false)
    expect(r.error()).toBeNull()
    r.handle({ seen: 'error-or-setup-page', pageShows: 'The installer.' })
    r.handle({ seen: 'unreachable', pageShows: 'Something else.' })
    expect(r.stopped()).toBe(true)
    expect(r.error()?.message).toBe(APP_UNAVAILABLE_REASONS['error-or-setup-page'])
  })

  it.each([
    ['unreachable', 'unreachable'],
    ['error-or-setup-page', 'error-or-setup-page'],
    ['sign-in-page', 'sign-in-page'],
    ['a page I made up', 'other'],
    [undefined, 'other'],
  ] as const)('gives the fixed reason for %s', (seen, kind) => {
    const { r, lines } = run()
    r.handle({ seen, pageShows: 'x' })
    expect(r.error()?.message).toBe(APP_UNAVAILABLE_REASONS[kind])
    expect(lines[0]).toEqual({
      level: 'error',
      message: `write · app-down · ${APP_UNAVAILABLE_REASONS[kind]}`,
      words: { stage: 'write', result: 'app-down' },
    })
  })

  it("keeps the agent's words out of the run log at every level, and out of the saved reason", () => {
    const pageShows = 'Nothing — http://library-app:3000 refuses the connection; typed Shelf-Key-2291'
    const { r, lines, diagnosed } = run()
    r.handle({ seen: 'unreachable', pageShows })
    const saved = lines.map((l) => l.message).join('\n') + r.error()!.message
    expect(saved).not.toContain('library-app')
    expect(saved).not.toContain('refuses')
    expect(lines.map((l) => l.level)).toEqual(['error'])
    // Only in the agent's server-only debug file, masked.
    expect(diagnosed).toEqual([
      'WHAT THE AGENT SAID THE PAGE SHOWED: Nothing — http://library-app:3000 refuses the connection; typed ***',
    ])
  })
})

describe('the tool description', () => {
  it('states the one rule the browser tools block states', () => {
    expect(getReportAppUnavailableTool().function.description).toContain(APP_UNAVAILABLE_RULE)
  })
})
