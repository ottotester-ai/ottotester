/**
 * Email module barrel.
 *
 * Public surface: three high-level helpers for the auth flows that
 * trigger outbound mail. Each one renders the appropriate React Email
 * template and hands the result to sendEmail(), which picks a transport.
 *
 * Better Auth's Phase 3a wiring lives in infrastructure/auth/betterAuth.ts —
 * this module is consumed there via the `sendVerificationEmail` and
 * `sendResetPassword` callbacks. The welcome trigger is invoked
 * separately in Phase 3b when the first /auth/login lands.
 */
import { renderEmail } from './render.js'
import { sendEmail } from './transport.js'
import { PasswordReset } from './templates/PasswordReset.js'
import { VerifyEmail } from './templates/VerifyEmail.js'
import { VerifyEmailChange } from './templates/VerifyEmailChange.js'
import { Welcome } from './templates/Welcome.js'
import { Invitation } from './templates/Invitation.js'

export { sendEmail } from './transport.js'

export async function sendVerificationEmail(params: {
  to: string
  verificationUrl: string
  recipientName?: string
}): Promise<void> {
  const { html, text } = await renderEmail(
    VerifyEmail({
      verificationUrl: params.verificationUrl,
      recipientName: params.recipientName,
    }),
  )
  await sendEmail({
    to: params.to,
    subject: 'Verify your OttoTester email',
    html,
    text,
    eventType: 'verification',
  })
}

export async function sendEmailChangeVerificationEmail(params: {
  to: string
  verificationUrl: string
  currentEmail: string
  recipientName?: string
}): Promise<void> {
  const { html, text } = await renderEmail(
    VerifyEmailChange({
      verificationUrl: params.verificationUrl,
      currentEmail: params.currentEmail,
      recipientName: params.recipientName,
    }),
  )
  await sendEmail({
    to: params.to,
    subject: 'Confirm your new OttoTester email',
    html,
    text,
    eventType: 'email-change',
  })
}

export async function sendPasswordResetEmail(params: {
  to: string
  resetUrl: string
  recipientName?: string
}): Promise<void> {
  const { html, text } = await renderEmail(
    PasswordReset({
      resetUrl: params.resetUrl,
      recipientName: params.recipientName,
    }),
  )
  await sendEmail({
    to: params.to,
    subject: 'Reset your OttoTester password',
    html,
    text,
    eventType: 'password-reset',
  })
}

export async function sendWelcomeEmail(params: {
  to: string
  appUrl: string
  recipientName?: string
}): Promise<void> {
  const { html, text } = await renderEmail(
    Welcome({
      appUrl: params.appUrl,
      recipientName: params.recipientName,
    }),
  )
  await sendEmail({
    to: params.to,
    subject: 'Welcome to OttoTester',
    html,
    text,
    eventType: 'welcome',
  })
}

export async function sendInvitationEmail(params: {
  to: string
  orgName: string
  inviterLabel: string
  role: string
  acceptUrl: string
}): Promise<void> {
  const { html, text } = await renderEmail(
    Invitation({
      orgName: params.orgName,
      inviterLabel: params.inviterLabel,
      role: params.role,
      acceptUrl: params.acceptUrl,
    }),
  )
  await sendEmail({
    to: params.to,
    subject: `${params.inviterLabel} invited you to ${params.orgName} on OttoTester`,
    html,
    text,
    eventType: 'invitation',
  })
}
