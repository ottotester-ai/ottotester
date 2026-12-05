/**
 * resetPasswordLink — print a one-time password reset link for a user.
 *
 * For whoever runs the server. It works with email off, and it works
 * when nobody can sign in, including the only global admin, which no
 * screen can do. Whoever can run commands on the server already controls
 * the install, so this adds no new power.
 *
 * Usage:
 *   pnpm reset-password-link <email>
 *     from a checkout running `pnpm dev`; runs this file in the dev
 *     container, which has no built `dist/`.
 *   node dist/scripts/resetPasswordLink.js <email>
 *     in the backend container of the production image.
 *
 * The link opens the usual set-new-password screen, works once, and
 * expires on the same schedule as an emailed reset link. It prints a
 * link rather than setting a password so the new password is typed by
 * the person and never lands in the shell history.
 *
 * **Audit first, then the token.** The audit entry is written before the
 * token is made, and a failed write stops the command, so no link exists
 * without a record of it. It writes through `auditRepo` directly because
 * `auditedAction` swallows audit failures by design. The link is printed
 * to the terminal only: never to a log line, never to the audit entry.
 *
 * Runs outside the API on purpose. It is account recovery for when no
 * one can sign in, so there is no credential to call the API with (ADR
 * 0034 names it as an exception).
 */
import { config } from 'dotenv'
import { fileURLToPath } from 'node:url'
import { dirname, resolve as resolvePath } from 'node:path'
// The repo-root .env, found from this file rather than the working
// directory. Four levels up from both src/scripts and dist/scripts.
// dotenv never overrides a value already set, so a container's own
// environment wins.
config({
  path: resolvePath(dirname(fileURLToPath(import.meta.url)), '../../../../.env'),
  quiet: true,
})

// Unlike the host-side scripts, this one does not swap in
// MONGODB_HOST_URI. It runs inside the backend container, where that
// address (a port published to the host) does not reach Mongo, and the
// container's own MONGODB_URI is the right one.

import { connectDB, disconnectDB } from '@server/db/connection.js'
import { findUserByEmail } from '@server/infrastructure/auth/userRepository.js'
import {
  assertBetterAuthSecret,
  createBetterAuth,
  createPasswordResetLink,
} from '@server/infrastructure/auth/betterAuth.js'
import { auditRepo, AUDIT_ACTIONS, AUDIT_TARGET_TYPES } from '@server/infrastructure/audit/index.js'

/** Who the audit entry names as the actor. There is no signed-in person,
 * and the org audit view already reads this value as "System". */
const SYSTEM_ACTOR = 'system'

export type ResetLinkOutcome =
  | { ok: true; email: string; link: string }
  | { ok: false; message: string }

/**
 * The command's work, apart from connecting and printing, so a test can
 * run it against a real database.
 *
 * Never throws for an expected refusal: an unknown address or a failed
 * audit write comes back as `ok: false` with a plain message.
 */
export async function makeResetLink(
  email: string,
  auth: ReturnType<typeof createBetterAuth>,
): Promise<ResetLinkOutcome> {
  const user = await findUserByEmail(email)
  if (!user) {
    return { ok: false, message: `No account uses ${email.trim()}. Check the address and try again.` }
  }

  try {
    await auditRepo.record({
      actorUserId: SYSTEM_ACTOR,
      action: AUDIT_ACTIONS.auth.password_reset_link_created,
      targetType: AUDIT_TARGET_TYPES.user,
      targetId: user.id,
      meta: { via: 'server command' },
      result: 'success',
    })
  } catch {
    return {
      ok: false,
      message:
        'Could not record this in the audit log, so no link was made. Check that the database is running and try again.',
    }
  }

  return { ok: true, email: user.email, link: await createPasswordResetLink(auth, user.id) }
}

async function main(): Promise<number> {
  const email = process.argv[2]
  if (!email || process.argv.length > 3) {
    console.error('Usage: pnpm reset-password-link <email>, or node dist/scripts/resetPasswordLink.js <email> in the production image')
    return 2
  }

  assertBetterAuthSecret()
  await connectDB()
  try {
    const outcome = await makeResetLink(email, createBetterAuth())
    if (!outcome.ok) {
      console.error(outcome.message)
      return 1
    }
    console.log(`Reset link for ${outcome.email}`)
    console.log(outcome.link)
    console.log('It works once and expires in 1 hour. Send it to them any way you like.')
    console.log('This was recorded in the audit log.')
    return 0
  } finally {
    await disconnectDB()
  }
}

// Run only when executed directly, so a test can import `makeResetLink`.
const thisFile = fileURLToPath(import.meta.url)
if (process.argv[1] && resolvePath(process.argv[1]) === thisFile) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(err instanceof Error ? err.message : String(err))
      process.exit(1)
    },
  )
}
