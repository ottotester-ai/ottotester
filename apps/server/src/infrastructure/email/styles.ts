/**
 * Shared style constants for every email template the server
 * sends (auth + notifications + ad-hoc per-report).
 *
 * Lives in `infrastructure/email/` so both layers can import:
 *   - `infrastructure/email/components/*.tsx` (header, footer)
 *   - `infrastructure/email/templates/*.tsx` (auth)
 *   - `application/notifications/events/email/_layout.tsx`
 *   - `application/pdfReports/email/ReportEmail.tsx`
 *
 * The layering rule (application can import infrastructure;
 * infrastructure can't import application) is preserved — this
 * module is infrastructure and is the lowest-common-denominator
 * for everyone's styles.
 *
 * Template-specific styles (e.g. `greetingStyle` in Welcome,
 * `listStyle` in Welcome, `fallbackStyle` in Invitation) stay
 * local to the template that owns them. The shared module
 * exists for the common visual language across the family —
 * not as a dumping ground for every CSSOM dict any template
 * happens to declare.
 *
 * Brand color reference (kept here so future tweaks land in
 * one place):
 *   - Background page:       #f5f5f5
 *   - Card surface:          #ffffff
 *   - Card border:           #e5e5e5
 *   - Primary action / link: #3b82f6   (blue-500)
 *   - Body text:             #1a1a1a
 *   - Muted text:            #555555  (body-level) / #888888 (footer)
 *   - Divider:               #e5e5e5
 *
 * Pixel sizes mostly mirror the existing template family
 * verbatim. Two small normalizations land with the extraction:
 *
 *   - `mutedTextStyle` margins. The auth templates previously
 *     used `margin: '0 0 16px 0'` (bottom) and the notification
 *     layout used `margin: '16px 0 0 0'` (top). The shared
 *     constant picks the TOP-margin version (the notification
 *     layout's choice) because it composes better with the
 *     EmailFooter that follows in every template — the footer
 *     has its own divider/spacing and doesn't need a leading
 *     gap. Auth templates now match the notification rhythm.
 *
 *   - `mutedTextStyle` color shifted from `#666666` (auth) to `#555555`
 *     (notifications). Difference is imperceptible without
 *     side-by-side comparison; picking one source of truth.
 *
 * Both are minor visual normalizations rather than the bigger
 * style drift the consolidation was actually motivated by.
 * Anything else is byte-for-byte the same as the prior
 * per-template constants.
 */

/** Page background — applied at <Body>. */
export const bodyStyle = {
  backgroundColor: '#f5f5f5',
  fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  margin: 0,
  padding: '24px 0',
} as const

/** White card the email content sits inside. */
export const containerStyle = {
  backgroundColor: '#ffffff',
  border: '1px solid #e5e5e5',
  borderRadius: '8px',
  margin: '0 auto',
  maxWidth: '480px',
  padding: '32px',
} as const

/** Body-level headline — the per-email "what is this" title
 * (e.g., "Your run summary", "Welcome.", "Verify email"). */
export const headingStyle = {
  fontSize: '20px',
  fontWeight: 600,
  margin: '0 0 24px 0',
  letterSpacing: '-0.01em',
} as const

/** Standard body text. */
export const textStyle = {
  color: '#1a1a1a',
  fontSize: '14px',
  lineHeight: 1.5,
  margin: '0 0 16px 0',
} as const

/** Muted secondary text (e.g., "Or paste this URL into your browser:"). */
export const mutedTextStyle = {
  color: '#555',
  fontSize: '13px',
  lineHeight: 1.5,
  margin: '16px 0 0 0',
} as const

/** Primary CTA button. */
export const buttonStyle = {
  backgroundColor: '#3b82f6',
  borderRadius: '6px',
  color: '#ffffff',
  display: 'inline-block',
  fontSize: '14px',
  fontWeight: 600,
  padding: '10px 20px',
  textDecoration: 'none',
} as const

/** Wrapper <Section> around the CTA button (gives consistent
 * vertical breathing room). */
export const buttonSectionStyle = {
  margin: '24px 0',
} as const

/** Inline link (e.g., "Manage notifications", "Powered by OttoTester"). */
export const linkStyle = {
  color: '#3b82f6',
  textDecoration: 'none',
} as const

/** Inline link that may need to wrap a long raw URL (e.g., the
 * "Or paste this URL into your browser" fallback at the end of
 * the auth templates). */
export const wrappingLinkStyle = {
  color: '#3b82f6',
  textDecoration: 'none',
  wordBreak: 'break-all' as const,
} as const

/** Horizontal divider between body and footer. */
export const hrStyle = {
  borderColor: '#e5e5e5',
  margin: '24px 0',
} as const

/** Footer-level contextual note above the divider (the
 * template-specific "you opted in / ignore if not yours / etc"
 * line). */
export const footerContextStyle = {
  color: '#555',
  fontSize: '13px',
  lineHeight: 1.5,
  margin: '24px 0 0 0',
} as const

/** Footer-level brand / preferences line below the divider
 * (the "OttoTester · Manage notifications" or "Powered by
 * OttoTester..." line). */
export const footerBrandLineStyle = {
  color: '#888',
  fontSize: '12px',
  lineHeight: 1.5,
  margin: 0,
} as const
