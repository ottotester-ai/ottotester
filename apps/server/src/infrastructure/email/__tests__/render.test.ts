/**
 * Tests for the email templates. Each one renders to both HTML and
 * plain-text forms; we assert the substantive content (subject-line
 * semantics, the action URL, expected greeting variants) lands in
 * both. Pure-function tests — no SES, no Mongo.
 */
import { describe, expect, it } from 'vitest'

import { renderEmail } from '@server/infrastructure/email/render.js'
import { PasswordReset } from '@server/infrastructure/email/templates/PasswordReset.js'
import { VerifyEmail } from '@server/infrastructure/email/templates/VerifyEmail.js'
import { Welcome } from '@server/infrastructure/email/templates/Welcome.js'
import { Invitation } from '@server/infrastructure/email/templates/Invitation.js'
import { VerifyEmailChange } from '@server/infrastructure/email/templates/VerifyEmailChange.js'

// ── Shared EmailHeader (wordmark logo) ───────────────────────────
//
// EmailHeader is a partial (renders a single <Img>), so we
// exercise it via consuming templates. The contract: every email
// template has the same wordmark image at the same URL + size.

describe('Shared EmailHeader (wordmark via consuming templates)', () => {
  it('VerifyEmail embeds the wordmark image with the expected src + alt + height', async () => {
    const { html } = await renderEmail(
      VerifyEmail({ verificationUrl: 'https://app.example.test/v?t=x' }),
    )
    // The wordmark img tag — src ends in /brand/wordmark-light.png,
    // alt is "OttoTester" so screen readers + image-blocked clients
    // see the brand name. React Email serializes attrs in
    // alphabetical order (alt, height, src), so we don't constrain
    // attr ordering — assert each fragment independently.
    expect(html).toMatch(/<img[^>]*\/brand\/wordmark-light\.png[^>]*\/?>/)
    expect(html).toMatch(/<img[^>]*alt="OttoTester"[^>]*\/?>/)
    // Height pinned at 28px to match the in-app Header `h-7`
    // convention + the PDF header — same brand mark at the
    // same size on every OttoTester surface.
    expect(html).toMatch(/<img[^>]*height="28"[^>]*\/?>/)
  })

  it('Welcome threads its caller `appUrl` into the wordmark src', async () => {
    // Welcome is the one template whose caller provides its own
    // base URL (Better Auth passes the deploy's frontend URL).
    // The wordmark MUST resolve against that same URL so the logo
    // and the body links agree on origin.
    const appUrl = 'https://welcome-test.example.test'
    const { html } = await renderEmail(
      Welcome({ appUrl, recipientName: 'Jordan' }),
    )
    expect(html).toContain(`${appUrl}/brand/wordmark-light.png`)
  })

  it('Invitation (growth variant) renders the same wordmark', async () => {
    const { html } = await renderEmail(
      Invitation({
        orgName: 'Acme',
        inviterLabel: 'alice@acme.test',
        role: 'admin',
        acceptUrl: 'https://app.example.test/accept-invitation/i',
      }),
    )
    expect(html).toMatch(/<img[^>]*\/brand\/wordmark-light\.png[^>]*\/?>/)
  })
})

describe('VerifyEmail template', () => {
  it('embeds the verification URL in both the HTML button and the fallback link', async () => {
    const url = 'https://example.test/verify?token=abc123'
    const { html, text } = await renderEmail(VerifyEmail({ verificationUrl: url, recipientName: 'Casey' }))

    // HTML body has the URL twice — the button href and the visible link.
    const hrefCount = (html.match(new RegExp(url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) ?? []).length
    expect(hrefCount).toBeGreaterThanOrEqual(2)
    expect(html).toContain('Verify email')
    expect(html).toContain('Hi Casey,')
    expect(html).toContain('OttoTester')

    // Plain-text fallback retains the URL too.
    expect(text).toContain(url)
    expect(text).toContain('Hi Casey,')
  })

  it('falls back to "Hi there" when no recipient name is provided', async () => {
    const { html, text } = await renderEmail(VerifyEmail({ verificationUrl: 'https://example.test/v?t=x' }))
    expect(html).toContain('Hi there,')
    expect(text).toContain('Hi there,')
  })
})

describe('PasswordReset template', () => {
  it('embeds the reset URL and uses the recipient name when present', async () => {
    const url = 'https://example.test/reset?token=xyz789'
    const { html, text } = await renderEmail(PasswordReset({ resetUrl: url, recipientName: 'Sam' }))

    expect(html).toContain(url)
    expect(html).toContain('Reset password')
    expect(html).toContain('Hi Sam,')
    expect(text).toContain(url)
  })

  it('warns the recipient if they did NOT request a reset', async () => {
    // React Email escapes apostrophes to &#x27; in the HTML render — so
    // assert on the plain-text fallback (or a substring without the
    // apostrophe) for a stable match.
    const { text } = await renderEmail(PasswordReset({ resetUrl: 'https://example.test/reset?t=x' }))
    expect(text).toContain("didn't request a password reset")
  })
})

describe('Welcome template', () => {
  it('links to /applications and /runner under the provided appUrl', async () => {
    const appUrl = 'https://app.example.test'
    const { html } = await renderEmail(Welcome({ appUrl, recipientName: 'Jordan' }))

    expect(html).toContain(`${appUrl}/applications`)
    expect(html).toContain(`${appUrl}/runner`)
    expect(html).toContain('Welcome, Jordan.')
  })

  it('uses generic greeting when no recipient name is provided', async () => {
    const { html, text } = await renderEmail(Welcome({ appUrl: 'https://app.example.test' }))
    expect(html).toContain('Welcome.')
    expect(text).toContain('Welcome.')
  })
})

describe('Invitation template', () => {
  it('embeds accept URL + org name + inviter label + role in both HTML and text', async () => {
    const acceptUrl = 'https://app.example.test/accept-invitation/inv-abc-123'
    const { html, text } = await renderEmail(
      Invitation({
        orgName: 'Acme Corp',
        inviterLabel: 'alice@acme.test',
        role: 'admin',
        acceptUrl,
      }),
    )

    // URL appears at the button href AND the visible fallback link
    const hrefCount = (html.match(new RegExp(acceptUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) ?? []).length
    expect(hrefCount).toBeGreaterThanOrEqual(2)

    // Org and inviter context render in HTML
    expect(html).toContain('Acme Corp')
    expect(html).toContain('alice@acme.test')
    expect(html).toContain('admin')
    expect(html).toContain('Accept invitation')

    // Plain-text fallback retains URL + key labels
    expect(text).toContain(acceptUrl)
    expect(text).toContain('Acme Corp')
    expect(text).toContain('alice@acme.test')
  })

  it('uses the GROWTH footer variant — invitations reach non-user inboxes', async () => {
    const { html } = await renderEmail(
      Invitation({
        orgName: 'Acme Corp',
        inviterLabel: 'alice@acme.test',
        role: 'admin',
        acceptUrl: 'https://app.example.test/accept-invitation/inv-1',
      }),
    )
    // "Powered by OttoTester" + marketing landing — only the
    // growth variant renders these.
    expect(html).toContain('Powered by')
    expect(html).toContain('https://docs.ottotester.ai/what-is-ottotester/')
    // The in-tribe "Manage notifications" link must NOT appear
    // on the invitation footer — the recipient may not have an
    // account yet, so the link would 404 or send to a login wall.
    expect(html).not.toContain('Manage notifications')
  })
})

// ── Shared in-tribe footer (via consuming templates) ─────────────
//
// EmailFooter is a partial (returns the divider + brand line,
// not a full Html shell), so React Email's `render` won't accept
// it standalone — we exercise it via the templates that mount it.

describe('VerifyEmailChange template', () => {
  it('emphasizes the current email address (currentEmail rendered as <strong>)', async () => {
    // Regression guard for the EmailFooter `contextNote` props
    // widening: when the prop was typed as `string`, this email
    // address lost its `<strong>` emphasis. Now that the prop
    // accepts ReactNode, we pass the JSX through. Asserts the
    // bold tag is actually present in the rendered HTML.
    const { html } = await renderEmail(
      VerifyEmailChange({
        verificationUrl: 'https://app.example.test/v?t=x',
        currentEmail: 'old@example.test',
      }),
    )
    // Match the <strong> wrapping the email — confirms the
    // template's footer ContextNote is treating it as rich JSX,
    // not flattening it to plain text.
    expect(html).toMatch(/<strong[^>]*>old@example\.test<\/strong>/)
  })
})

describe('Shared in-tribe footer (via VerifyEmail + PasswordReset)', () => {
  it('VerifyEmail uses the in-tribe footer WITHOUT a manage-notifications link', async () => {
    // VerifyEmail is a transactional / security email — there's
    // nothing for the recipient to "manage" about a security
    // email, so the helper link slot is left empty intentionally.
    const { html } = await renderEmail(
      VerifyEmail({ verificationUrl: 'https://app.example.test/v?t=x' }),
    )
    expect(html).toContain('OttoTester')
    // No manage-notifications link on a verification email.
    expect(html).not.toContain('Manage notifications')
    // And not the growth framing either — this is in-tribe.
    expect(html).not.toContain('Powered by')
  })

  it('PasswordReset uses the in-tribe footer WITHOUT a manage-notifications link', async () => {
    const { html } = await renderEmail(
      PasswordReset({ resetUrl: 'https://app.example.test/reset?t=x' }),
    )
    expect(html).toContain('OttoTester')
    expect(html).not.toContain('Manage notifications')
    expect(html).not.toContain('Powered by')
  })
})
