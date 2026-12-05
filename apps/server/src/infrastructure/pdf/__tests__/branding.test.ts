/**
 * Branding helpers — header/footer template construction. The
 * Chromium-rendering side of `htmlToPdf` can't be unit-tested
 * without launching a browser; the pure helpers can and should be.
 * `branding.ts` explains why the header once went text-only and how the
 * wordmark came back.
 */
import { describe, expect, it } from 'vitest'
import { HEADER_TEMPLATE, WORDMARK_DATA_URL, buildFooterTemplate } from '../branding.js'

describe('WORDMARK_DATA_URL', () => {
  it('resolves to a base64 PNG data URL in the dev tree', () => {
    // `src/assets/wordmark-light.png` is checked in (the header
    // swapped from apple-touch-icon to the full wordmark per user
    // feedback), so the resolver should always find it under
    // vitest. A null here means the asset went missing or the
    // build mirror broke — catch that at PR time, not at
    // download time.
    expect(WORDMARK_DATA_URL).not.toBeNull()
    expect(WORDMARK_DATA_URL).toMatch(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/)
  })
})

describe('HEADER_TEMPLATE', () => {
  it('renders the OttoTester wordmark image (no separate text span)', () => {
    // The header switched from apple-touch-icon + adjacent text span to
    // the full wordmark-light.png image (which has the goggles +
    // "OttoTester" text built in). The template no longer carries
    // a separate `<span>OttoTester</span>` — the image IS the
    // wordmark.
    expect(HEADER_TEMPLATE).toContain('<img')
    expect(HEADER_TEMPLATE).toContain('data:image/png;base64,')
    // The brand text comes through the `alt` attribute (image
    // carries the wordmark visually).
    expect(HEADER_TEMPLATE).toContain('alt="OttoTester"')
    // No separate text span any more.
    expect(HEADER_TEMPLATE).not.toContain('<span')
  })

  it('uses the correct brand casing (PascalCase, not ALL CAPS or lowercase) in the alt text', () => {
    expect(HEADER_TEMPLATE).toContain('OttoTester')
    expect(HEADER_TEMPLATE).not.toContain('OTTOTESTER')
    expect(HEADER_TEMPLATE).not.toContain('ottotester')
  })

  it('left-aligns the logo and pins an explicit font-size', () => {
    // Left-align matches the visual intent (logo top-left, the
    // page-number footer carries the right-side info).
    expect(HEADER_TEMPLATE).toContain('justify-content:flex-start')
    // Chromium defaults to 0px font-size in this rendering context;
    // an explicit size is mandatory even when the template renders
    // no text. Locking it here so a refactor doesn't drop it.
    expect(HEADER_TEMPLATE).toMatch(/font-size:\s*\d/)
  })

  it('sizes the wordmark at 28px tall (matches the in-app Header h-7)', () => {
    // User specifically asked for visual parity with the live
    // app's wordmark size in light theme — `h-7` (Tailwind = 28px).
    // Width is `auto` so the wordmark keeps its ~3:1 native aspect
    // ratio (~1024×347 source).
    expect(HEADER_TEMPLATE).toContain('height:28px')
    expect(HEADER_TEMPLATE).toContain('width:auto')
  })
})

describe('buildFooterTemplate', () => {
  it('renders the literal "Page X of Y" structure with Chromium placeholders', () => {
    const html = buildFooterTemplate(new Date('2026-05-23T12:00:00Z'))
    // The user-visible string is "Page <X> of <Y>" — the literal
    // "Page" prefix is part of the contract. The class names that
    // follow are Chromium's substitution targets — any rename or
    // typo breaks pagination silently. Lock all three.
    expect(html).toContain('Page <span class="pageNumber"></span>')
    expect(html).toContain('class="totalPages"')
    expect(html).toContain(' of ')
  })

  it('embeds the provided date in YYYY-MM-DD format', () => {
    const html = buildFooterTemplate(new Date('2026-05-23T22:00:00Z'))
    expect(html).toContain('2026-05-23')
  })

  it('uses today by default when no date is passed', () => {
    // Soft check: parse out the date string and confirm it's a valid
    // ISO-prefix. Avoids a clock-flake near midnight UTC.
    const html = buildFooterTemplate()
    expect(html).toMatch(/<span>\d{4}-\d{2}-\d{2}<\/span>/)
  })

  it('pins an explicit font-size for the Chromium 0px default', () => {
    expect(buildFooterTemplate()).toMatch(/font-size:\s*\d/)
  })
})
