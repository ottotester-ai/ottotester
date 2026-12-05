/**
 * Shared email header — renders the OttoTester wordmark logo at
 * the top of every email template. Replaces the text-only
 * `<Heading>OttoTester</Heading>` lock-up the templates carried
 * before this lived.
 *
 * Visual contract:
 *   - Wordmark image at 28px height (matches the in-app Header
 *     `h-7` convention used on every page top-left + the PDF
 *     header — same image, same size, one consistent brand
 *     mark across all OttoTester surfaces).
 *   - Light-variant wordmark (`wordmark-light.png` — the
 *     dark-on-light file, sized for the white email card).
 *     Email card background is `#ffffff`, so light is correct.
 *   - Sourced via an absolute URL (`frontendBaseUrl() +
 *     /brand/wordmark-light.png`), NOT inlined as base64. The
 *     frontend serves the asset publicly; URL-referenced images
 *     keep email payload tiny and respect email-client image
 *     caching. Recipients with images-blocked-by-default
 *     (Outlook on first-load) see the `alt="OttoTester"` text
 *     until they enable images.
 *   - Bottom margin matches the previous `brandStyle` heading's
 *     8px margin so existing templates' visual rhythm doesn't
 *     shift.
 *
 * Why infrastructure: same reasoning as `EmailFooter` — a
 * horizontal primitive every email surface needs, replicable
 * in a different system under a different name.
 */
import * as React from 'react'
import { Img } from '@react-email/components'
import { frontendBaseUrl } from '@server/infrastructure/web/frontendUrl.js'

export interface EmailHeaderProps {
  /** Optional override for the base URL the wordmark image is
   * served from. Defaults to `frontendBaseUrl()`. Pass when the
   * email's body links use a non-default base URL (e.g., Welcome
   * threads its own `appUrl` so the logo and body links resolve
   * against the same origin). */
  linkBaseUrl?: string
}

/** Public path the frontend serves the wordmark image at. Single
 * source of truth — kept here so a future asset rename only
 * touches one file. */
const WORDMARK_PATH = '/brand/wordmark-light.png'

/** Pixel height of the wordmark. Mirrors the in-app `Header`
 * component (`h-7` = 28px) so the same brand mark appears at
 * the same size everywhere. */
const WORDMARK_HEIGHT_PX = 28

export function EmailHeader({ linkBaseUrl }: EmailHeaderProps = {}) {
  const base = (linkBaseUrl ?? frontendBaseUrl()).replace(/\/+$/, '')
  return (
    <Img
      src={`${base}${WORDMARK_PATH}`}
      alt="OttoTester"
      height={WORDMARK_HEIGHT_PX}
      style={wordmarkStyle}
    />
  )
}

const wordmarkStyle = {
  // Explicit `auto` width so the image scales by aspect ratio
  // when the `height` attr is honored. (Most email clients
  // honor `height` + `width:auto`; a few force native dims if
  // both are absent.)
  width: 'auto' as const,
  // 8px bottom margin matches the prior `brandStyle` heading's
  // `margin: '0 0 8px 0'` so existing templates don't visually
  // shift vertically.
  margin: '0 0 8px 0',
  display: 'block' as const,
}
