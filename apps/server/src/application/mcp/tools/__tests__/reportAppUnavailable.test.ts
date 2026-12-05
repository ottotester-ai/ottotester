/**
 * `report_app_unavailable`'s handler: what the run keeps of the page's
 * description, and that only the first report counts. The stop itself is
 * pinned in the planner's and the generator's own tests.
 */
import { describe, expect, it } from 'vitest'
import {
  APP_UNAVAILABLE_RULE, PAGE_SHOWS_MAX_CHARS, appUnavailableForRun, cleanPageShows, getReportAppUnavailableTool,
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
  it('keeps the first report and ignores later ones', () => {
    const r = appUnavailableForRun({ hide: hideNothing })
    expect(r.stopped()).toBe(false)
    expect(r.error()).toBeNull()
    r.handle({ pageShows: 'The installer.' })
    r.handle({ pageShows: 'Something else.' })
    expect(r.stopped()).toBe(true)
    expect(r.error()?.message).toContain('The page showed: "The installer"')
  })
})

describe('the tool description', () => {
  it('states the one rule the browser tools block states', () => {
    expect(getReportAppUnavailableTool().function.description).toContain(APP_UNAVAILABLE_RULE)
  })
})
